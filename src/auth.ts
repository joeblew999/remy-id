// Minimal Better Auth OAuth 2.1 / OIDC identity provider through Void (`defineAuth`).
// Identity + coarse internal `staff` claim (from ADMIN_EMAILS).
// Every Remy app keeps its own domain permissions (`remy-sport` keeps ReBAC; `remy-workforce` keeps roles).
import { oauthProvider } from "@better-auth/oauth-provider";
import type { BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware, getOAuthState, isAPIError } from "better-auth/api";
import { emailOTP, jwt } from "better-auth/plugins";
import { waitUntil } from "void";
import { defineAuth } from "void/auth";
import { PROVIDER_NAME, refuseLinkConflict } from "./lib/account-methods";
import { isAdminEmail, isLocalRemyId, webHttpRedirectAllowed } from "./lib/admin";
import { AUDIT_ACTIONS } from "./lib/admin-catalog";
import {
  appleAudiences,
  appleClientSecret,
  currentAppleClientSecret,
  readAppleSettings,
} from "./lib/apple";
import { registryAppleBundleIds } from "./lib/app-registry";
import { appleNotifications } from "./lib/apple-notifications";
import { devSocialSignIn } from "./lib/dev-social";
import type { D1DatabaseLike, RemyIdEnv } from "./lib/admin";
import { extractRequestMeta, logAudit } from "./lib/audit";
import { assertAuthSecret } from "./lib/auth-secret";
import { JWKS_GRACE_SECONDS } from "./lib/keys";
import { authRequestLocale } from "./lib/locale";
import { requestPlace, sessionPlaceHook } from "./lib/place";
import { EMAIL_OTP_OFF_MESSAGE, isEmailOtpEnabled, isEmailOtpPath } from "./lib/settings";
import {
  APPLE_TRUSTED_ORIGIN,
  REMY_ID_MCP_CLIENT_NAME,
  REMY_ID_MCP_URL,
  readStringProp,
} from "./lib/setup-spec";
import { enforceStaffOnlyClients } from "./lib/staff-gate";
import { TEST_SIGN_IN_CODE, enforceTestSignIn, isTestIdentity } from "./lib/test-sign-in";
import {
  enforceIdentityGate,
  isAccountDisabledRefusal,
  refuseDisabledSession,
} from "./lib/identity-lifecycle";
import { remyBearer } from "./lib/bearer-plugin";
import { tokenExchange } from "./lib/token-exchange";
import { refuseForeignMcpCallback } from "./lib/mcp-callback-gate";
import { BEARER_SCOPES, OIDC_SCOPES } from "./lib/scopes";
import { LINK_CONFLICT_CODE } from "./lib/sign-in-method-types";
import { localeClaim, setUserLocaleIfUnset } from "./lib/user-locale";
import { m } from "./paraglide/messages.js";

/** How long a sign-in code works. Every translation of the code email says 10 minutes. */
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
  const data: unknown = await res.json();
  return typeof data === "object" && data !== null && "success" in data && Boolean(data.success);
}

function isD1Database(value: unknown): value is D1DatabaseLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "prepare" in value &&
    typeof value.prepare === "function"
  );
}

function getDbFromCtx(ctx: unknown): D1DatabaseLike | undefined {
  const env: unknown = typeof ctx === "object" && ctx !== null && "env" in ctx ? ctx.env : null;
  return typeof env === "object" && env !== null && "DB" in env && isD1Database(env.DB)
    ? env.DB
    : undefined;
}

/** A fetch Response, told apart by shape: `instanceof` says false across realms (see audit.ts). */
function isResponse(value: unknown): value is Response {
  return (
    typeof value === "object" &&
    value !== null &&
    "headers" in value &&
    "status" in value &&
    typeof value.status === "number" &&
    "ok" in value &&
    typeof value.ok === "boolean"
  );
}

/** Where an auth endpoint's result redirects to: a redirect Response, or a thrown `c.redirect`. */
function redirectLocationOf(returned: unknown): string {
  if (isResponse(returned)) {
    return returned.headers.get("location") ?? "";
  }
  if (isAPIError(returned)) {
    return new Headers(returned.headers).get("location") ?? "";
  }
  return "";
}

/** The `error` query parameter of a redirect location, if any. */
function redirectError(location: string): string | null {
  if (!location) {
    return null;
  }
  try {
    return new URL(location, "http://remy-id.invalid").searchParams.get("error");
  } catch {
    return null;
  }
}

/** An auth endpoint's result that means it failed: an APIError, or a non-2xx Response. */
function failedResult(returned: unknown): boolean {
  return isAPIError(returned) || (isResponse(returned) && !returned.ok);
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

// Void builds one Better Auth instance per origin and reuses it (Void 1.19+), so this runs once per
// origin and gets no request: everything per visitor (the session's place, the language, the gates)
// is read in hooks from `ctx.request` / `ctx.headers`, never here.
export default defineAuth(({ defaults, env, origin }) => {
  assertAuthSecret(env, origin);
  const db = (env as { DB?: D1DatabaseLike } | undefined)?.DB;
  // A dev server on http://localhost: web clients may redirect to http loopback there, so apps can
  // develop against it; production allows only Claude Code's callbacks on remy-id-mcp.
  const local = isLocalRemyId(origin);
  const remyEnv = env as RemyIdEnv | undefined;
  // Test sign-in (src/lib/test-sign-in.ts): on a production Remy ID a `.test` address that isn't
  // staff signs in with the published test code, without email or Turnstile, and only apps with
  // test sign-in on accept it. A local Remy ID emails every code to Void's inbox, as before.
  // Dormant on production until a staging app needs it: TEST_SIGN_IN=on turns it on (owner decision
  // 2026-12-23 — while on, anyone can sign in to Remy ID itself as a `.test` address without Turnstile).
  const testSignInOn = readStringProp(env, "TEST_SIGN_IN") === "on";
  const usesTestCode = (email: string | null | undefined) =>
    !local && testSignInOn && isTestIdentity(email, remyEnv);
  const googleClientId = readStringProp(env, "GOOGLE_CLIENT_ID");
  const googleClientSecret = readStringProp(env, "GOOGLE_CLIENT_SECRET");
  // Sign in with Apple keeps the key, not a client secret (src/lib/apple.ts): Services ID, Team ID,
  // Key ID and the .p8, all four Worker secrets. The apps' bundle IDs come from the "add app"
  // registry (src/lib/app-registry.ts): the token-exchange grant pins each app's own, and Apple's
  // notices may name any of them.
  const appleSettings = readAppleSettings(env);
  const hasGoogle = Boolean(googleClientId && googleClientSecret);
  const hasApple = appleSettings !== null;
  // `disableIdTokenSignIn`: Better Auth's POST /sign-in/social would otherwise accept a provider ID token
  // posted directly (no nonce required, no Turnstile, no audit). Sign-in goes through the redirect flow; phones
  // will use the token-exchange grant, which checks tokens itself (plans/mobile-sign-in.md).
  const socialProviders: NonNullable<BetterAuthOptions["socialProviders"]> = {};
  if (hasGoogle) {
    socialProviders.google = {
      clientId: googleClientId,
      clientSecret: googleClientSecret,
      disableIdTokenSignIn: true,
    };
  }
  if (appleSettings) {
    // Better Auth resolves this when it builds its context: the client secret is minted from the
    // key (ES256, a day long, kept in this isolate's memory and renewed after 12 hours), so nothing
    // stored expires. Web sign-in's id_token names the Services ID; apps sign in through the
    // token-exchange grant, which checks their bundle IDs itself.
    // A key that can't sign switches Apple off instead of failing every auth request.
    socialProviders.apple = async () => {
      try {
        // Mints the first secret (and proves the key signs). Void keeps this instance longer than a
        // secret lives, so Better Auth gets a getter, read when it calls Apple; hooks.before renews.
        await appleClientSecret(appleSettings, appleSettings.servicesId);
        return {
          clientId: appleSettings.servicesId,
          get clientSecret() {
            return currentAppleClientSecret(appleSettings, appleSettings.servicesId);
          },
          audience: [appleSettings.servicesId],
          disableIdTokenSignIn: true,
        };
      } catch {
        // oxlint-disable-next-line no-console -- never log the error: it is about the key
        console.error(
          "remy-id: Sign in with Apple is off: the Apple key can't sign (bun run doctor)",
        );
        return { clientId: appleSettings.servicesId, clientSecret: "", enabled: false };
      }
    };
  }

  const provider = oauthProvider({
    loginPage: "/sign-in",
    consentPage: "/consent",
    // OIDC scopes for every app, plus the Remy ID scopes an MCP token may carry (src/lib/scopes.ts);
    // a client only gets the ones it is registered for. Discovery advertises the OIDC ones only:
    // /api/mcp's own metadata says which Remy ID scopes the connector can ask for.
    scopes: [...OIDC_SCOPES, ...BEARER_SCOPES],
    // /api/mcp is the one protected resource: a connector that sends `resource` gets a token for
    // it (with only these scopes). Seeded on start ("merge": config wins on these fields).
    resources: [
      {
        identifier: REMY_ID_MCP_URL,
        name: REMY_ID_MCP_CLIENT_NAME,
        allowedScopes: [...OIDC_SCOPES, ...BEARER_SCOPES],
      },
    ],
    resourceSeedMode: "merge",
    resourceSeedScope: "process",
    enforcePerClientResources: false,
    requireOpenId: true,
    // Web clients and http redirects (plans/native-apps.md): the provider refuses them unless this
    // says yes. The same rule registration applies (src/lib/admin.ts validateRedirectUri); the MCP
    // callbacks are kept to remy-id-mcp by the authorize hook below.
    allowInsecureRedirectUri: (url) => webHttpRedirectAllowed(url.href, { local }),
    rateLimit: {
      token: { window: 60, max: 20 },
      authorize: { window: 60, max: 30 },
      revoke: { window: 60, max: 30 },
      register: { window: 60, max: 5 },
    },
    // `staff`, plus the standard `locale` claim (the person's language, BCP 47) with the profile
    // scope: in the id_token and at userinfo (plans/languages.md).
    customIdTokenClaims: async ({ user, scopes }) => ({
      ...(await staffClaimsFor(user.email, remyEnv)),
      ...localeClaim(user, scopes),
    }),
    customUserInfoClaims: async ({ user, scopes }) => ({
      ...(await staffClaimsFor(user.email, remyEnv)),
      ...localeClaim(user, scopes),
    }),
    // RFC 8693 token exchange for Remy apps' native sign-in sheets (src/lib/token-exchange.ts):
    // only native clients registered through "add app" with a provider on; discovery lists it in
    // grant_types_supported, which the shared client checks before using the native sheet.
    extensions: [tokenExchange({ db, env, defer: waitUntil })],
    advertisedMetadata: {
      scopes_supported: [...OIDC_SCOPES],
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
        "locale",
        "sid",
        "scope",
        "azp",
        "staff",
      ],
      // Native clients are public (PKCE, no secret): say so, so OIDC libraries in the apps
      // accept `none` at /oauth2/token and /oauth2/revoke (plans/native-apps.md).
      token_endpoint_auth_methods_supported: [
        "none",
        "client_secret_basic",
        "client_secret_post",
        "private_key_jwt",
      ],
    },
  });

  return {
    ...defaults,
    emailAndPassword: { ...defaults.emailAndPassword, enabled: false },
    ...(hasApple ? { trustedOrigins: [APPLE_TRUSTED_ORIGIN] } : null),
    ...(hasGoogle || hasApple ? { socialProviders } : null),
    // Errors on browser-facing auth routes (e.g. a cancelled Google/Apple consent) go back to
    // /sign-in?error=<code> with a plain message, not Better Auth's generic error page.
    onAPIError: { errorURL: "/sign-in" },
    // Connecting another sign-in method from /account (account.methods.connect; plans/mobile-sign-in.md
    // "One person, several sign-in methods"): both sides are proved there (this session, and the
    // provider round trip), so the provider's email may differ from the Remy ID's. Better Auth reads
    // allowDifferentEmails only when linking explicitly, never at sign-in: implicit linking (a
    // verified, equal email) stays as it was.
    account: {
      ...defaults.account,
      accountLinking: { ...defaults.account?.accountLinking, allowDifferentEmails: true },
    },
    user: {
      // A provider account that is already another Remy ID is never linked to this one: refused as
      // `link_conflict` (naming the other Remy ID, masked) and audited, so staff can merge the two.
      validateUserInfo: (data, ctx) =>
        refuseLinkConflict(data, {
          db: db ?? getDbFromCtx(ctx),
          meta: extractRequestMeta(ctx?.headers ?? null),
        }),
      // The person's language (one of src/lib/locale.ts's codes), sent to apps as the `locale`
      // claim. `input: false`: set on sign-in when the account has none yet, and by the person
      // through oRPC `account.setLocale` (src/lib/user-locale.ts), never by a client directly.
      additionalFields: {
        locale: { type: "string", required: false, input: false },
      },
    },
    session: {
      // Where each session started, so /account can answer "was that me?" with "Bangkok,
      // Thailand · AIS Fibre" instead of an IP address (src/lib/place.ts). Optional, because a
      // request that never crossed Cloudflare's edge (local dev) has no place, and none is
      // invented. `input: false`: only the create hook below writes them, never a client.
      additionalFields: {
        city: { type: "string", required: false, input: false },
        region: { type: "string", required: false, input: false },
        /** ISO 3166-1 alpha-2 code as Cloudflare gives it ("TH"; "XX" unknown, "T1" Tor). */
        country: { type: "string", required: false, input: false },
        /** The network's name, Cloudflare's `asOrganization` ("AIS Fibre"). */
        network: { type: "string", required: false, input: false },
      },
    },
    databaseHooks: {
      session: {
        // Captured once, at creation: where the session was started is the question /account
        // asks. Read from this hook's own request (the one signing in), never from the config.
        create: {
          // A disabled Remy ID gets no session, so no sign-in by any method (email code, Google,
          // Apple: all create one) works (src/lib/identity-lifecycle.ts); then the place.
          before: async (session, ctx) => {
            await refuseDisabledSession(session.userId, {
              db: db ?? getDbFromCtx(ctx),
              env,
              headers: ctx?.headers ?? null,
            });
            return sessionPlaceHook(requestPlace(ctx?.request))(session);
          },
          // An account without a language yet (new, or from before languages) takes the sign-in
          // screen's, which the page hands over (src/lib/locale.ts authRequestLocale).
          after: async (session, ctx) => {
            const targetDb = db ?? getDbFromCtx(ctx);
            if (targetDb) {
              await setUserLocaleIfUnset(targetDb, session.userId, authRequestLocale(ctx?.headers));
            }
          },
        },
      },
    },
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
        // The Apple client secret Better Auth reads (the getter above): renewed here, at half its
        // life, because this instance outlives it. A cache hit costs a Map lookup.
        if (appleSettings) {
          await appleClientSecret(appleSettings, appleSettings.servicesId).catch(() => undefined);
        }

        // A disabled Remy ID gets no code and no tokens (and /oauth2/token records which apps
        // learned who the person is, so they are told later; src/lib/identity-lifecycle.ts).
        // Staff-only OAuth clients: no code (/oauth2/authorize, which sign-in resume, consent and
        // continue all re-enter) and no tokens (/oauth2/token) for anyone outside ADMIN_EMAILS.
        if (ctx.path === "/oauth2/authorize" || ctx.path === "/oauth2/token") {
          if (ctx.path === "/oauth2/authorize") {
            await refuseForeignMcpCallback(ctx, local);
          }
          const gateDeps = { db: targetDb, env };
          return (
            (await enforceIdentityGate(ctx, gateDeps)) ??
            (await enforceStaffOnlyClients(ctx, gateDeps)) ??
            enforceTestSignIn(ctx, { ...gateDeps, local })
          );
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
          // In the sign-in page's language; `code` lets the page tell the reason apart.
          const locale = authRequestLocale(ctx.headers);
          throw new APIError("FORBIDDEN", {
            message: locale === "en" ? EMAIL_OTP_OFF_MESSAGE : m.email_codes_off({}, { locale }),
            code: "EMAIL_OTP_OFF",
          });
        }

        if (ctx.path !== "/email-otp/send-verification-otp") {
          return;
        }
        const secret = readStringProp(env, "TURNSTILE_SECRET_KEY");
        // A test identity's code is published: no email goes out, so there is nothing to protect.
        if (!secret || usesTestCode(requestEmail(ctx.body))) {
          return;
        }
        const token = ctx.headers?.get("x-turnstile-token")?.trim() ?? "";
        if (!token) {
          throw new APIError("BAD_REQUEST", {
            message: m.turnstile_required({}, { locale: authRequestLocale(ctx.headers) }),
            code: "TURNSTILE_REQUIRED",
          });
        }
        const ok = await verifyTurnstileToken(token, secret, meta.ip);
        if (!ok) {
          await logAudit(targetDb, {
            action: "auth.turnstile_failed",
            target: requestEmail(ctx.body),
            detail: "Blocked OTP request with invalid Turnstile token",
            meta,
          });
          throw new APIError("FORBIDDEN", {
            message: m.turnstile_failed({}, { locale: authRequestLocale(ctx.headers) }),
            code: "TURNSTILE_FAILED",
          });
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        const targetDb = db ?? getDbFromCtx(ctx);
        const meta = extractRequestMeta(ctx.headers ?? null);
        if (ctx.path === "/email-otp/send-verification-otp") {
          const email = requestEmail(ctx.body)?.toLowerCase() ?? null;
          const failed = failedResult(ctx.context.returned);
          waitUntil(
            logAudit(targetDb, {
              action: failed ? "auth.otp_send_failed" : "auth.otp_sent",
              actorEmail: email,
              target: "email-otp",
              detail: failed
                ? "Failed to send sign-in code"
                : usesTestCode(email)
                  ? "Test identity: no email sent, signs in with the published test code"
                  : "Sent 6-digit sign-in code",
              meta,
            }),
          );
          return;
        }
        if (ctx.path === "/sign-in/email-otp") {
          if (isAccountDisabledRefusal(ctx.context.returned)) {
            return; // audited as auth.sign_in_blocked (a valid code, a disabled Remy ID)
          }
          const email = requestEmail(ctx.body)?.toLowerCase() ?? null;
          const failed = failedResult(ctx.context.returned);
          waitUntil(
            logAudit(targetDb, {
              action: failed ? "auth.sign_in_failed" : "auth.sign_in",
              actorEmail: email,
              target: "email-otp",
              detail: failed
                ? "Invalid or expired OTP code"
                : usesTestCode(email)
                  ? "Signed in with the test code (test identity)"
                  : "Signed in with 6-digit email code",
              meta,
            }),
          );
          return;
        }
        if (ctx.path === "/callback/google" || ctx.path.startsWith("/callback/")) {
          // ctx.path is the route ("/callback/:id"); the provider is its parameter.
          const param: unknown = ctx.params?.id;
          const provider =
            typeof param === "string" && param ? param : ctx.path.slice("/callback/".length);
          const newSessionEmail = ctx.context.newSession?.user?.email?.toLowerCase() ?? null;
          const returned = ctx.context.returned;
          const redirectLocation = redirectLocationOf(returned);
          // Apple answers with a form POST, which Better Auth only relays to the GET leg (audited
          // there): nothing happened yet.
          if (ctx.method === "POST" && redirectLocation.includes(`/callback/${provider}?`)) {
            return;
          }
          // Connecting a method from /account (the state carries `link`), not a sign-in.
          const link = (await getOAuthState().catch(() => null))?.link;
          if (link) {
            const error = redirectError(redirectLocation);
            if (error === LINK_CONFLICT_CODE) {
              return; // audited as account.link_conflict by validateUserInfo
            }
            const email = link.email.toLowerCase();
            const name = PROVIDER_NAME[provider] ?? provider;
            waitUntil(
              logAudit(targetDb, {
                action: error ? AUDIT_ACTIONS.methodConnectFailed : AUDIT_ACTIONS.methodConnected,
                actorEmail: email,
                target: provider,
                detail: error
                  ? `Could not connect ${name} to ${email}: ${error}`
                  : `Connected ${name} to ${email}`,
                meta,
              }),
            );
            return;
          }
          if (isAccountDisabledRefusal(returned, redirectLocation)) {
            return; // audited as auth.sign_in_blocked
          }
          const redirectHasError = redirectLocation.includes("error=");
          // Better Auth ends a callback by throwing a redirect (an APIError with status 302), on
          // success too: only a 4xx/5xx is a failure in itself.
          const failed =
            (isAPIError(returned) && returned.statusCode >= 400) ||
            redirectHasError ||
            (isResponse(returned) && returned.status >= 400) ||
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
      // /account works through oRPC `account.*` (plans/scopes.md): one way to change the name
      // and sign devices out, with the same access rules as everything else. Server-side
      // auth.api.* calls still work; /get-session stays for the browser client.
      "/update-user",
      "/list-sessions",
      "/revoke-session",
      "/revoke-sessions",
      "/revoke-other-sessions",
      // Sign-in methods go through oRPC `account.methods.*` (last-way-in rule, fresh sign-in,
      // Apple revoke, audit): connect calls auth.api.linkSocialAccount server side; the provider's
      // callback (/callback/<provider>) stays.
      "/link-social",
      "/unlink-account",
    ],
    plugins: [
      emailOTP({
        otpLength: 6,
        // Codes are stored hashed (SHA-256), like Remy Sport does: a database read never reveals a usable code.
        storeOTP: "hashed",
        expiresIn: CODE_MINUTES * 60,
        allowedAttempts: 3,
        // Test identities on production: the published code (stored hashed like any other).
        generateOTP: ({ email, type }) =>
          type === "sign-in" && usesTestCode(email) ? TEST_SIGN_IN_CODE : undefined,
        sendVerificationOTP: async ({ email, otp, type }, ctx) => {
          // `.test` mail reaches nobody; a test identity uses the published code instead.
          if (type !== "sign-in" || usesTestCode(email)) {
            return;
          }
          // In the language of the screen the code was asked for (plans/languages.md).
          const locale = authRequestLocale(ctx?.headers);
          // Dynamic import: Void also reads src/auth.ts in Node for db:generate, where void/email fails to load.
          const { sendEmail } = await import("void/email");
          waitUntil(
            sendEmail({
              to: email,
              subject: m.email_otp_subject({ otp }, { locale }),
              text: m.email_otp_body(
                { otp, purpose: m.email_otp_purpose_sign_in({}, { locale }) },
                { locale },
              ),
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
        // Private keys stay encrypted with BETTER_AUTH_SECRET (the default). An expired key's public
        // half stays in /jwks this long, so tokens it signed still verify in other apps: retiring a
        // key, or expireKeysForNewSecret after a full core-secrets reset, breaks no one mid-session.
        jwks: { gracePeriod: JWKS_GRACE_SECONDS },
      }),
      provider,
      // Server-only token check for /api/mcp (src/lib/bearer-plugin.ts).
      remyBearer(provider.options),
      // POST /api/auth/apple/notifications: Apple's server-to-server notices (consent revoked,
      // Apple Account deleted, relay email on/off); 404 while Apple isn't set up.
      appleNotifications({
        db: () => db,
        env,
        audiences: async () =>
          appleSettings
            ? appleAudiences(appleSettings.servicesId, await registryAppleBundleIds(db))
            : null,
        defer: waitUntil,
      }),
      // Local dev with `bun run fake:providers`: Google and Apple web sign-in against the fakes
      // (src/lib/dev-social.ts). Never on a deployed Remy ID.
      ...(local ? [devSocialSignIn({ db, requestUrl: origin })] : []),
    ],
  };
});
