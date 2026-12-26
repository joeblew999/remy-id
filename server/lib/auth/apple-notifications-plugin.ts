// POST /api/auth/apple/notifications as a Better Auth plugin (src/auth.ts). The plugin exists at
// config time; the handler (src/lib/apple-notifications.ts) loads on the first notice, because it
// reaches @auth-schema, which does not exist yet on a fresh clone when Void reads src/auth.ts.
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { logger } from "void/log";
import type { AppleNotificationsOptions } from "./apple-notifications";
import { APPLE_NOTIFICATIONS_PATH } from "./apple-notifications-path";
import { extractRequestMeta } from "../admin/audit";
import type { SignerAuthContext } from "./security-events";

/** The Better Auth plugin that serves POST /api/auth/apple/notifications. */
export function appleNotifications(options: AppleNotificationsOptions) {
  return {
    id: "remy-apple-notifications",
    endpoints: {
      appleNotifications: createAuthEndpoint(
        APPLE_NOTIFICATIONS_PATH,
        { method: "POST", metadata: { noStore: true } },
        async (ctx) => {
          const audiences = await options.audiences();
          if (!audiences) {
            throw new APIError("NOT_FOUND", {
              message: "Sign in with Apple is not set up on this Remy ID.",
            });
          }
          const meta = extractRequestMeta(ctx.request ?? ctx.headers ?? null);
          const context: SignerAuthContext = ctx.context;
          // Loaded here, not at the top: it reaches @auth-schema (Void's auth guide, fresh clone).
          const [{ handleAppleNotification }, { setSignerFromContext }] = await Promise.all([
            import("./apple-notifications"),
            import("./security-events"),
          ]);
          const outcome = await handleAppleNotification(ctx.body, {
            env: options.env,
            audiences,
            jwks: options.jwks,
            meta,
            lifecycle: () => ({
              env: options.env,
              signer: () => setSignerFromContext(context),
              defer: options.defer,
              meta,
            }),
          });
          if (outcome.status === 400) {
            // Forged or broken posts: logged, not audited (no audit-log flooding).
            logger.warn("remy-id: refused an Apple notification", {
              reason: outcome.reason,
              detail: outcome.detail,
            });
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
