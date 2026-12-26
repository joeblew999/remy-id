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
//
// On Void's `db` (plans/typed-data.md); the person is looked up on the D1 primary, like the replay
// store: what a notice unlinks, signs out or disables must be what is there now.
import { accountTable, sessionTable, userTable } from "@auth-schema";
import { and, count, db, eq, ne } from "void/db";
import { logger } from "void/log";
import { noticeLocale, tellPerson } from "../account/account-notices";
import { isAdminError } from "../admin/admin";
import type { RemyIdEnv } from "../admin/admin";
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
import { logAudit } from "../admin/audit";
import type { RequestMeta } from "../admin/audit";
import { disableUser } from "../account/identity-lifecycle";
import type { LifecycleDeps } from "../account/identity-lifecycle";
import { isStaff } from "../admin/staff";

/** Better Auth path (served at /api/auth/apple/notifications). */
export { APPLE_NOTIFICATIONS_PATH } from "./apple-notifications-path";
export { appleNotifications } from "./apple-notifications-plugin";
export const APPLE_NOTICE_AUDIT_ACTION = "auth.apple_notice";

export interface AppleNoticeDeps {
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
  env: RemyIdEnv | undefined,
  appleSub: string,
): Promise<AppleNoticeSubject | null> {
  const primary = db;
  const [row] = await primary
    .select({ userId: userTable.id, email: userTable.email })
    .from(accountTable)
    .innerJoin(userTable, eq(userTable.id, accountTable.userId))
    .where(
      and(eq(accountTable.providerId, APPLE_PROVIDER_ID), eq(accountTable.accountId, appleSub)),
    )
    .limit(1);
  if (!row) {
    return null;
  }
  // Email codes create no account row, so these are other sign-in providers (Google…).
  const [others] = await primary
    .select({ n: count() })
    .from(accountTable)
    .where(
      and(eq(accountTable.userId, row.userId), ne(accountTable.providerId, APPLE_PROVIDER_ID)),
    );
  return {
    userId: row.userId,
    email: row.email,
    isAdmin: await isStaff(row.email, env),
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
    replay: deps.replay ?? d1AppleReplayStore(),
    now: deps.now,
  });
  if (!verified.ok) {
    if (verified.reason === "replayed" || verified.reason === "unsupported_event") {
      return { status: 200, handled: false, reason: verified.reason, detail: verified.detail };
    }
    return { status: 400, handled: false, reason: verified.reason, detail: verified.detail };
  }
  const { event } = verified;
  const subject = await findSubject(deps.env, event.sub);
  const plan = planAppleNotice(event.type, subject);
  let disableRefused: string | null = null;
  if (subject && (event.type === "email-disabled" || event.type === "email-enabled")) {
    // While forwarding is off, email codes to the relay address are no way in (/account says so,
    // and disconnecting the last other method is refused; src/lib/account-methods.ts).
    try {
      await recordRelayForwarding(
        {
          appleSub: event.sub,
          userId: subject.userId,
          email: event.email ?? subject.email,
          forwarding: event.type === "email-enabled",
        },
        deps.now,
      );
    } catch (error) {
      // The audit entry below still records the notice.
      logger.error("remy-id: could not record Apple relay forwarding", { error });
    }
  }
  const unlink =
    subject && plan.unlink
      ? db
          .delete(accountTable)
          .where(
            and(
              eq(accountTable.providerId, APPLE_PROVIDER_ID),
              eq(accountTable.accountId, event.sub),
              eq(accountTable.userId, subject.userId),
            ),
          )
      : null;
  const signOut =
    subject && plan.signOut
      ? db.delete(sessionTable).where(eq(sessionTable.userId, subject.userId))
      : null;
  if (subject && plan.disableIdentity) {
    await unlink;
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
      await signOut;
    }
  } else if (unlink && signOut) {
    // Both or neither: never unlinked from Apple but still signed in.
    await db.batch([unlink, signOut]);
  } else {
    await unlink;
    await signOut;
  }
  if (subject && plan.unlink) {
    // The person is told by email that Apple is no longer a way in (src/lib/account-notices.ts).
    tellPerson({ env: deps.env, now: deps.now }, await noticeLocale(subject.userId), [
      {
        kind: "method-removed",
        to: subject.email,
        email: subject.email,
        provider: APPLE_PROVIDER_ID,
      },
    ]);
  }
  await logAudit({
    action: APPLE_NOTICE_AUDIT_ACTION,
    actorEmail: null,
    target: subject?.email ?? `apple:${event.sub}`,
    detail: `${plan.detail} (Apple ${event.type} for ${event.audience}, notification ${event.jti})${disableRefused ? `; not disabled: ${disableRefused}` : ""}`,
    meta: deps.meta,
  });
  return { status: 200, handled: true, type: event.type, plan, disableRefused };
}

export interface AppleNotificationsOptions {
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
