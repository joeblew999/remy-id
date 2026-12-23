// Minimal Better Auth OAuth 2.1 / OIDC identity provider through Void (`defineAuth`).
// Identity + coarse internal `staff` claim (from ADMIN_EMAILS).
// Every Remy app keeps its own domain permissions (`remy-sport` keeps ReBAC; `remy-workforce` keeps roles).
import { oauthProvider } from "@better-auth/oauth-provider";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { emailOTP, jwt } from "better-auth/plugins";
import { waitUntil } from "void";
import { defineAuth } from "void/auth";
import { isAdminEmail } from "./lib/admin";
import type { D1DatabaseLike, RemyIdEnv } from "./lib/admin";
import { extractRequestMeta, logAudit } from "./lib/audit";
import { assertAuthSecret } from "./lib/auth-secret";
import { isClientStaffOnly } from "./lib/policy";
import { EMAIL_OTP_OFF_MESSAGE, isEmailOtpEnabled, isEmailOtpPath } from "./lib/settings";
import { APPLE_TRUSTED_ORIGIN, readStringProp } from "./lib/setup-spec";

export const CODE_MINUTES = 10;

async function staffClaimsFor(
  email: string | null | undefined,
  env: RemyIdEnv | undefined,
): Promise<{ staff: boolean }> {
  const staff = await isAdminEmail(email, env);
  return { staff };
}

async function verifyTurnstileToken(
  token: string,
  secret: string,
  remoteIp: string | null,
): Promise<boolean> {
  const body = new URLSearchParams({ secret, response: token });
  if (remoteIp) {
    body.set("remoteip", remoteIp);
  }
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body,
  });
  if (!res.ok) {
    return false;
  }
  const data = (await res.json()) as { success?: boolean };
  return Boolean(data.success);
}

function getDbFromCtx(ctx: unknown): D1DatabaseLike | undefined {
  const env = (ctx as { env?: { DB?: D1DatabaseLike } })?.env;
  return env?.DB;
}

/** The `email` field of an auth request body, if it has one. */
function requestEmail(body: unknown): string | null {
  return typeof body === "object" &&
    body !== null &&
    "email" in body &&
    typeof body.email === "string"
    ? body.email
    : null;
}

export default defineAuth(({ defaults, env, request }) => {
  // Typed as always present; widened in case a tool loads this config without a request.
  assertAuthSecret(env, (request as Request | undefined)?.url);
  const db = (env as { DB?: D1DatabaseLike } | undefined)?.DB;
  const googleClientId = readStringProp(env, "GOOGLE_CLIENT_ID");
  const googleClientSecret = readStringProp(env, "GOOGLE_CLIENT_SECRET");
  const appleClientId = readStringProp(env, "APPLE_CLIENT_ID");
  const appleClientSecret = readStringProp(env, "APPLE_CLIENT_SECRET");
  const hasGoogle = Boolean(googleClientId && googleClientSecret);
  const hasApple = Boolean(appleClientId && appleClientSecret);
  const socialProviders: Record<string, { clientId: string; clientSecret: string }> = {};
  if (hasGoogle) {
    socialProviders.google = { clientId: googleClientId, clientSecret: googleClientSecret };
  }
  if (hasApple) {
    socialProviders.apple = { clientId: appleClientId, clientSecret: appleClientSecret };
  }

  return {
    ...defaults,
    emailAndPassword: { ...defaults.emailAndPassword, enabled: false },
    ...(hasApple ? { trustedOrigins: [APPLE_TRUSTED_ORIGIN] } : {}),
    ...(hasGoogle || hasApple ? { socialProviders } : {}),
    // Errors on browser-facing auth routes (e.g. a cancelled Google/Apple consent) go back to
    // /sign-in?error=<code> with a plain message, not Better Auth's generic error page.
    onAPIError: { errorURL: "/sign-in" },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 30,
      customRules: {
        "/email-otp/send-verification-otp": { window: 60, max: 5 },
        "/sign-in/email-otp": { window: 60, max: 10 },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const targetDb = db ?? getDbFromCtx(ctx);
        const meta = extractRequestMeta(ctx.headers ?? null);

        // Enforce per-client staff-only access gate on OAuth authorize requests.
        if (ctx.path === "/oauth2/authorize") {
          const clientId =
            (ctx.query as { client_id?: string } | undefined)?.client_id?.trim() ??
            (ctx.body as { client_id?: string } | undefined)?.client_id?.trim() ??
            "";
          const sessionEmail =
            (
              ctx.context as { session?: { user?: { email?: string } } } | undefined
            )?.session?.user?.email?.toLowerCase() ?? null;
          if (clientId && sessionEmail && (await isClientStaffOnly(targetDb, clientId))) {
            const allowed = await isAdminEmail(sessionEmail, env as RemyIdEnv | undefined);
            if (!allowed) {
              await logAudit(targetDb, {
                action: "auth.access_denied",
                actorEmail: sessionEmail,
                target: clientId,
                detail: "Blocked non-staff access to staff-only OAuth client",
                meta,
              });
              throw new APIError("FORBIDDEN", {
                message: "This application is restricted to Remy staff accounts.",
              });
            }
          }
          return;
        }

        // Email codes turned off by an admin (setup.remove "email-otp"): refuse every email-OTP
        // endpoint, so neither sending nor redeeming a code works until setup.restore.
        if (isEmailOtpPath(ctx.path) && !(await isEmailOtpEnabled(targetDb))) {
          if (ctx.path === "/email-otp/send-verification-otp") {
            await logAudit(targetDb, {
              action: "auth.otp_blocked",
              target: requestEmail(ctx.body),
              detail: "Blocked OTP request: email codes are turned off",
              meta,
            });
          }
          throw new APIError("FORBIDDEN", { message: EMAIL_OTP_OFF_MESSAGE });
        }

        if (ctx.path !== "/email-otp/send-verification-otp") {
          return;
        }
        const secret = readStringProp(env, "TURNSTILE_SECRET_KEY");
        if (!secret) {
          return;
        }
        const token = ctx.headers?.get("x-turnstile-token")?.trim() ?? "";
        if (!token) {
          throw new APIError("BAD_REQUEST", {
            message: "Please complete the verification check and try again.",
          });
        }
        const ok = await verifyTurnstileToken(token, secret, meta.ip);
        if (!ok) {
          await logAudit(targetDb, {
            action: "auth.turnstile_failed",
            target: (ctx.body as { email?: string } | undefined)?.email ?? null,
            detail: "Blocked OTP request with invalid Turnstile token",
            meta,
          });
          throw new APIError("FORBIDDEN", {
            message: "Verification check failed. Please refresh and try again.",
          });
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        const targetDb = db ?? getDbFromCtx(ctx);
        const meta = extractRequestMeta(ctx.headers ?? null);
        if (ctx.path === "/email-otp/send-verification-otp") {
          const email = (ctx.body as { email?: string } | undefined)?.email?.toLowerCase() ?? null;
          const returned = ctx.context.returned;
          const failed =
            returned instanceof APIError || (returned instanceof Response && !returned.ok);
          waitUntil(
            logAudit(targetDb, {
              action: failed ? "auth.otp_send_failed" : "auth.otp_sent",
              actorEmail: email,
              target: "email-otp",
              detail: failed ? "Failed to send sign-in code" : "Sent 6-digit sign-in code",
              meta,
            }),
          );
          return;
        }
        if (ctx.path === "/sign-in/email-otp") {
          const email = (ctx.body as { email?: string } | undefined)?.email?.toLowerCase() ?? null;
          const returned = ctx.context.returned;
          const failed =
            returned instanceof APIError || (returned instanceof Response && !returned.ok);
          waitUntil(
            logAudit(targetDb, {
              action: failed ? "auth.sign_in_failed" : "auth.sign_in",
              actorEmail: email,
              target: "email-otp",
              detail: failed ? "Invalid or expired OTP code" : "Signed in with 6-digit email code",
              meta,
            }),
          );
          return;
        }
        if (ctx.path === "/callback/google" || ctx.path.startsWith("/callback/")) {
          const provider = ctx.path.slice("/callback/".length) || "oauth";
          const newSessionEmail =
            (
              ctx.context as { newSession?: { user?: { email?: string } } } | undefined
            )?.newSession?.user?.email?.toLowerCase() ?? null;
          const returned = ctx.context.returned;
          const redirectLocation =
            returned instanceof Response ? (returned.headers.get("location") ?? "") : "";
          const redirectHasError = redirectLocation.includes("error=");
          const failed =
            returned instanceof APIError ||
            redirectHasError ||
            (returned instanceof Response && returned.status >= 400) ||
            !newSessionEmail;
          waitUntil(
            logAudit(targetDb, {
              action: failed ? "auth.sign_in_failed" : "auth.sign_in",
              actorEmail: newSessionEmail,
              target: provider,
              detail: failed ? `Failed to sign in with ${provider}` : `Signed in with ${provider}`,
              meta,
            }),
          );
        }
      }),
    },
    disabledPaths: [
      // Required by @better-auth/oauth-provider: clients fetch tokens from /oauth2/token.
      "/token",
      // Disable unused password and alternate email-code paths.
      "/sign-up/email",
      "/sign-in/email",
      "/request-password-reset",
      "/reset-password",
      "/change-password",
      "/set-password",
      "/email-otp/request-password-reset",
      "/forget-password/email-otp",
      "/email-otp/reset-password",
      "/email-otp/request-email-change",
      "/email-otp/change-email",
    ],
    plugins: [
      emailOTP({
        otpLength: 6,
        expiresIn: CODE_MINUTES * 60,
        allowedAttempts: 3,
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== "sign-in") {
            return;
          }
          // Dynamic import: Void also reads src/auth.ts in Node for db:generate, where void/email fails to load.
          const { sendEmail } = await import("void/email");
          waitUntil(
            sendEmail({
              to: email,
              subject: `${otp} is your Remy sign-in code`,
              text: `Your code to sign in to Remy is ${otp}.\n\nIt works once, for ${CODE_MINUTES} minutes. If you didn't ask for it, you can ignore this email.`,
            }).then((r) => {
              if (!r.ok) {
                // oxlint-disable-next-line no-console
                console.error("remy-id: sign-in code email failed", JSON.stringify(r));
              }
            }),
          );
        },
      }),
      jwt({
        // Prevent browser session JWTs from leaking via response headers.
        disableSettingJwtHeader: true,
      }),
      oauthProvider({
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: ["openid", "profile", "email", "offline_access"],
        requireOpenId: true,
        rateLimit: {
          token: { window: 60, max: 20 },
          authorize: { window: 60, max: 30 },
          revoke: { window: 60, max: 30 },
          register: { window: 60, max: 5 },
        },
        customIdTokenClaims: async ({ user }) =>
          staffClaimsFor(user.email, env as RemyIdEnv | undefined),
        customUserInfoClaims: async ({ user }) =>
          staffClaimsFor(user.email, env as RemyIdEnv | undefined),
        advertisedMetadata: {
          claims_supported: [
            "sub",
            "iss",
            "aud",
            "exp",
            "nbf",
            "iat",
            "jti",
            "email",
            "email_verified",
            "name",
            "sid",
            "scope",
            "azp",
            "staff",
          ],
        },
      }),
    ],
  };
});
