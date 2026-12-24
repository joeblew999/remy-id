// POST /api/auth/apple/notifications: where Apple sends its server-to-server notifications about
// people who use Sign in with Apple with Remy ID (email forwarding off/on, consent revoked, Apple
// Account deleted). Registered with the org team's primary App ID (plans/mobile-sign-in.md, the
// day-7 checklist). A Better Auth plugin endpoint, so it stays a protocol endpoint under /api/auth
// like the OAuth callbacks (AGENTS.md), not an oRPC procedure: Apple, not a Remy ID caller, posts
// it, and the only proof it is Apple is the JWT's signature.
//
// `handleAppleNotification` does the work (verify, decide with planAppleNotice, apply, audit) and
// is tested on its own; the plugin only adapts it to Better Auth. Answers: 200 for every genuine
// notification, including a replay or a type Remy ID doesn't handle (Apple needn't retry those);
// 400 with the reason when it doesn't verify; 404 when Sign in with Apple isn't set up.
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { isAdminEmail, isAdminError } from "./admin";
import type { D1DatabaseLike, RemyIdEnv } from "./admin";
import {
  APPLE_PROVIDER_ID,
  d1AppleReplayStore,
  planAppleNotice,
  verifyAppleNotification,
} from "./apple";
import type {
  AppleJwks,
  AppleNoticePlan,
  AppleNoticeSubject,
  AppleNotificationFailure,
  AppleNotificationType,
  AppleReplayStore,
} from "./apple";
import { recordRelayForwarding } from "./apple-relay";
import { extractRequestMeta, logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import { disableUser } from "./identity-lifecycle";
import type { LifecycleDeps } from "./identity-lifecycle";
import { setSignerFromContext } from "./security-events";
import type { SignerAuthContext } from "./security-events";

/** Better Auth path (served at /api/auth/apple/notifications). */
export const APPLE_NOTIFICATIONS_PATH = "/apple/notifications";
export const APPLE_NOTICE_AUDIT_ACTION = "auth.apple_notice";

export interface AppleNoticeDeps {
  db: D1DatabaseLike;
  env: RemyIdEnv | undefined;
  /** The Services ID and every app's bundle ID (appleAudiences). */
  audiences: ReadonlyArray<string>;
  /** Apple's key set (default: the isolate's, over the real fetch). */
  jwks?: AppleJwks;
  /** Default: D1 (`apple_notice`). */
  replay?: AppleReplayStore;
  now?: number;
  meta: RequestMeta;
  /** identity-lifecycle's deps, for disabling; built only when needed (it signs app notices). */
  lifecycle: () => LifecycleDeps;
}

export type AppleNoticeOutcome =
  | {
      status: 200;
      handled: true;
      type: AppleNotificationType;
      plan: AppleNoticePlan;
      /** Set when the plan said disable but identity-lifecycle refused (already disabled…). */
      disableRefused: string | null;
    }
  | { status: 200; handled: false; reason: "replayed" | "unsupported_event"; detail: string }
  | { status: 400; handled: false; reason: AppleNotificationFailure; detail: string };

async function findSubject(
  db: D1DatabaseLike,
  env: RemyIdEnv | undefined,
  appleSub: string,
): Promise<AppleNoticeSubject | null> {
  const row = await db
    .prepare(
      `SELECT u.id AS userId, u.email AS email FROM account a JOIN user u ON u.id = a.userId
       WHERE a.providerId = ? AND a.accountId = ?`,
    )
    .bind(APPLE_PROVIDER_ID, appleSub)
    .first<{ userId: string; email: string }>();
  if (!row) {
    return null;
  }
  // Email codes create no account row, so these are other sign-in providers (Google…).
  const others = await db
    .prepare("SELECT COUNT(*) AS n FROM account WHERE userId = ? AND providerId != ?")
    .bind(row.userId, APPLE_PROVIDER_ID)
    .first<{ n: number }>();
  return {
    userId: row.userId,
    email: row.email,
    isAdmin: await isAdminEmail(row.email, env),
    otherProviders: Number(others?.n ?? 0),
  };
}

/** Verifies one notification, decides what it means (planAppleNotice), applies it and audits. */
export async function handleAppleNotification(
  body: unknown,
  deps: AppleNoticeDeps,
): Promise<AppleNoticeOutcome> {
  const verified = await verifyAppleNotification(body, {
    audiences: deps.audiences,
    jwks: deps.jwks,
    replay: deps.replay ?? d1AppleReplayStore(deps.db),
    now: deps.now,
  });
  if (!verified.ok) {
    if (verified.reason === "replayed" || verified.reason === "unsupported_event") {
      return { status: 200, handled: false, reason: verified.reason, detail: verified.detail };
    }
    return { status: 400, handled: false, reason: verified.reason, detail: verified.detail };
  }
  const { event } = verified;
  const subject = await findSubject(deps.db, deps.env, event.sub);
  const plan = planAppleNotice(event.type, subject);
  let disableRefused: string | null = null;
  if (subject && (event.type === "email-disabled" || event.type === "email-enabled")) {
    // While forwarding is off, email codes to the relay address are no way in (/account says so,
    // and disconnecting the last other method is refused; src/lib/account-methods.ts).
    try {
      await recordRelayForwarding(
        deps.db,
        {
          appleSub: event.sub,
          userId: subject.userId,
          email: event.email ?? subject.email,
          forwarding: event.type === "email-enabled",
        },
        deps.now,
      );
    } catch (error) {
      // oxlint-disable-next-line no-console -- the audit entry below still records the notice
      console.error("remy-id: could not record Apple relay forwarding", error);
    }
  }
  if (subject && plan.unlink) {
    await deps.db
      .prepare("DELETE FROM account WHERE providerId = ? AND accountId = ? AND userId = ?")
      .bind(APPLE_PROVIDER_ID, event.sub, subject.userId)
      .run();
  }
  if (subject && plan.disableIdentity) {
    // Disabling also signs the person out everywhere and tells their apps (account-disabled).
    try {
      await disableUser(deps.lifecycle(), {
        userId: subject.userId,
        actorEmail: null,
        reason: "Apple Account deleted, and Apple was the only way in (Apple notification)",
      });
    } catch (error) {
      if (!isAdminError(error)) {
        throw error;
      }
      disableRefused = error.message;
    }
  }
  if (subject && plan.signOut && (!plan.disableIdentity || disableRefused)) {
    await deps.db.prepare("DELETE FROM session WHERE userId = ?").bind(subject.userId).run();
  }
  await logAudit(deps.db, {
    action: APPLE_NOTICE_AUDIT_ACTION,
    actorEmail: null,
    target: subject?.email ?? `apple:${event.sub}`,
    detail: `${plan.detail} (Apple ${event.type} for ${event.audience}, notification ${event.jti})${disableRefused ? `; not disabled: ${disableRefused}` : ""}`,
    meta: deps.meta,
  });
  return { status: 200, handled: true, type: event.type, plan, disableRefused };
}

export interface AppleNotificationsOptions {
  /** The Worker's D1 (src/auth.ts's `db`, or the one in the endpoint's env). */
  db: () => D1DatabaseLike | undefined;
  env: RemyIdEnv | undefined;
  /**
   * Services ID + the bundle IDs of the "add app" registry (src/lib/app-registry.ts), or null when
   * Sign in with Apple isn't set up (the route then 404s).
   */
  audiences: () => ReadonlyArray<string> | null | Promise<ReadonlyArray<string> | null>;
  /** waitUntil: runs the first delivery of app notices after the response. */
  defer: (work: Promise<unknown>) => void;
  jwks?: AppleJwks;
}

/** The Better Auth plugin that serves POST /api/auth/apple/notifications. */
export function appleNotifications(options: AppleNotificationsOptions) {
  return {
    id: "remy-apple-notifications",
    endpoints: {
      appleNotifications: createAuthEndpoint(
        APPLE_NOTIFICATIONS_PATH,
        { method: "POST", metadata: { noStore: true } },
        async (ctx) => {
          const db = options.db();
          const audiences = await options.audiences();
          if (!db || !audiences) {
            throw new APIError("NOT_FOUND", {
              message: "Sign in with Apple is not set up on this Remy ID.",
            });
          }
          const meta = extractRequestMeta(ctx.request ?? ctx.headers ?? null);
          const context: SignerAuthContext = ctx.context;
          const outcome = await handleAppleNotification(ctx.body, {
            db,
            env: options.env,
            audiences,
            jwks: options.jwks,
            meta,
            lifecycle: () => ({
              db,
              env: options.env,
              signer: () => setSignerFromContext(context),
              defer: options.defer,
              meta,
            }),
          });
          if (outcome.status === 400) {
            // oxlint-disable-next-line no-console -- forged or broken posts: logged, not audited (no audit-log flooding)
            console.warn("remy-id: refused an Apple notification", outcome.reason, outcome.detail);
            throw new APIError("BAD_REQUEST", { message: outcome.detail, code: outcome.reason });
          }
          return ctx.json(
            outcome.handled
              ? { ok: true, type: outcome.type }
              : { ok: true, ignored: outcome.reason },
          );
        },
      ),
    },
    rateLimit: [
      {
        pathMatcher: (path: string) => path === APPLE_NOTIFICATIONS_PATH,
        window: 60,
        max: 60,
      },
    ],
  } satisfies BetterAuthPlugin;
}
