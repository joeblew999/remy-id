// Minimal Better Auth OAuth 2.1 / OIDC identity provider through Void (`defineAuth`).
// Identity + coarse internal `staff` claim (from ADMIN_EMAILS), for first-party clients only
// (src/lib/staff-claim.ts).
// Every Remy app keeps its own domain permissions (`remy-sport` keeps ReBAC; `remy-workforce` keeps roles).
import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import type { BetterAuthOptions } from "better-auth";
import {
  APIError,
  createAuthMiddleware,
  getOAuthState,
  getSessionFromCtx,
  isAPIError,
} from "better-auth/api";
import { emailOTP, jwt } from "better-auth/plugins";
import { waitUntil } from "void";
import { defineAuth } from "void/auth";
import { isLocalRemyId, webHttpRedirectAllowed } from "./lib/admin";
import { AUDIT_ACTIONS } from "./lib/admin-catalog";
import {
  appleAudiences,
  appleClientSecret,
  currentAppleClientSecret,
  readAppleSettings,
} from "./lib/apple-protocol";
import { appleNotifications } from "./lib/apple-notifications-plugin";
import { devSocialSignIn } from "./lib/dev-social";
import type { RemyIdEnv } from "./lib/admin";
import { extractRequestMeta, logAudit } from "./lib/audit";
import { assertAuthSecret } from "./lib/auth-secret";
import { databaseIndexes } from "./lib/db-indexes-plugin";
import { honestDiscovery } from "./lib/discovery-plugin";
import { TOKEN_ENDPOINT_AUTH_METHODS } from "./lib/discovery-spec";
import { SIGNING_JWKS, signingKeyring } from "./lib/jwt-keyring";
import { countRefusal, grantKindOf, oauthClientOf, reasonOf, recordMetric } from "./lib/metrics";
import { authRequestLocale } from "./lib/locale";
import { passkeyRelyingParty } from "./lib/passkey-site";
import {
  PASSKEY_ERROR,
  PASSKEY_METHOD,
  PASSKEY_NAME_MAX,
  PASSKEY_PATHS,
} from "./lib/passkey-types";
import { requestPlace, sessionPlaceHook } from "./lib/place";
import { EMAIL_OTP_OFF_MESSAGE, isEmailOtpEnabled, isEmailOtpPath } from "./lib/settings";
import { APPLE_TRUSTED_ORIGIN, REMY_ID_MCP_CLIENT_NAME, readStringProp } from "./lib/setup-spec";
import { staffClaim, staffClaimFor, tokenClientId } from "./lib/staff-claim";
import { enforceStaffOnlyClients } from "./lib/staff-gate";
import { TEST_SIGN_IN_CODE, enforceTestSignIn, isTestIdentity } from "./lib/test-sign-in";
import { isAccountDisabledRefusal } from "./lib/account-disabled";
import { remyBearer } from "./lib/bearer-plugin";
import { tokenExchangeGrant } from "./lib/token-exchange-plugin";
import { refuseForeignMcpCallback } from "./lib/mcp-callback-gate";
import { BEARER_SCOPES, OIDC_SCOPES } from "./lib/scopes";
import { requestSite } from "./lib/worker-site";
import { LINK_CONFLICT_CODE, PROVIDER_NAME } from "./lib/sign-in-method-types";
import { localeClaim, setUserLocaleIfUnset } from "./lib/user-locale";
import { m } from "./paraglide/messages.js";

/** How long a sign-in code works. Every translation of the code email says 10 minutes. */
export const CODE_MINUTES = 10;
/** How long a just-rotated refresh token still gets the same answer (oauthProvider below). */
export const REFRESH_REUSE_SECONDS = 30;

/**
 * Cloudflare's siteverify, plus the hostname check its docs ask for: a token solved on another
 * site (one that shares the sitekey's hostnames) is refused. `hostname` is the site the widget ran
 * on; it must be this Remy ID's own.
 */
async function verifyTurnstileToken(
  token: string,
  secret: string,
  remoteIp: string | null,
  expectedHostname: string,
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
  if (typeof data !== "object" || data === null || !("success" in data) || !data.success) {
    return false;
  }
  return !("hostname" in data) || data.hostname === expectedHostname;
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

/** The trimmed `name` of a passkey being added (the verify-registration body), if any. */
function requestPasskeyName(body: unknown): string | null {
  const name =
    typeof body === "object" && body !== null && "name" in body && typeof body.name === "string"
      ? body.name.trim()
      : "";
  return name || null;
}

/** The credential id a passkey sign-in presents (the verify-authentication body), if any. */
function requestCredentialId(body: unknown): string | null {
  const response =
    typeof body === "object" && body !== null && "response" in body ? body.response : null;
  return typeof response === "object" &&
    response !== null &&
    "id" in response &&
    typeof response.id === "string"
    ? response.id
    : null;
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
  // Passkeys are bound to the address this origin's instance serves (src/lib/passkey-site.ts).
  const relyingParty = passkeyRelyingParty(origin, env);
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
    // Apps are registered only through the contract (`clients.register`: staff, the redirect rules,
    // the audit door) and people manage theirs on /account. The plugin's own client endpoints ask
    // this hook and, without one, let any signed-in session create, read, change and delete
    // clients; they are also off in `disabledPaths`. Remy ID writes clients itself (src/lib/clients.ts).
    clientPrivileges: () => false,
    // /sign-in names the app from its registered client_name before anyone is signed in
    // (src/pages/sign-in.server.ts), through this endpoint called server side: it answers only for
    // an OAuth request Better Auth signed, for that request's own client. Over HTTP it stays off
    // (`disabledPaths`).
    allowPublicClientPrelogin: true,
    // OIDC scopes for every app, plus the Remy ID scopes an MCP token may carry (src/lib/scopes.ts);
    // a client only gets the ones it is registered for. Discovery advertises the OIDC ones only:
    // /api/mcp's own metadata says which Remy ID scopes the connector can ask for.
    scopes: [...OIDC_SCOPES, ...BEARER_SCOPES],
    // Protected resources: a client that sends `resource` gets a JWT access token (RFC 9068) with it
    // as `aud`, signed with the jwt plugin's key, and no access-token row. Without `resource` the
    // token stays opaque. /api/mcp's is seeded here, on start ("merge": config wins on these
    // fields), 1 hour like opaque tokens. Each Remy app's (`api://<app>`, 15 minutes, OIDC scopes
    // only) is a row apps.add writes (src/lib/app-resource.ts); per-client checks stay off for
    // /api/mcp's, and src/lib/app-resource-gate.ts applies them to the apps'.
    resources: [
      {
        // This origin's target's /api/mcp (staging's on staging), never another instance's: the
        // instance's own address for the origin, else the target this Worker was deployed as
        // (src/lib/worker-site.ts requestSite).
        identifier: requestSite(origin, env).mcpUrl,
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
    // No per-IP limits here (Better Auth's limiter is off, see `rateLimit` below): token,
    // introspection and revocation are limited per client id, userinfo per access token
    // (src/lib/auth-rate-limits.ts).
    // A phone on a flaky network may send the same refresh twice (the first answer lost): for 30 s
    // after rotation the old refresh token gets the same answer again (same scopes, resources and
    // DPoP key), new tokens are not minted. Any other reuse still ends the whole token family.
    // Costs one more write per refresh (the encrypted answer, kept on the rotated row).
    refreshTokenReuseInterval: REFRESH_REUSE_SECONDS,
    // The standard `locale` claim (the person's language, BCP 47) with the profile scope, in the
    // id_token and at userinfo (plans/languages.md). `staff` only for first-party clients
    // (src/lib/staff-claim.ts): userinfo here, by the token's client id; the id_token through the
    // staffClaim extension below, which is handed the client.
    customIdTokenClaims: ({ user, scopes }) => localeClaim(user, scopes),
    customUserInfoClaims: async ({ user, scopes, jwt }) => ({
      ...(await staffClaimFor(tokenClientId(jwt), user.email, remyEnv)),
      ...localeClaim(user, scopes),
    }),
    // RFC 8693 token exchange for Remy apps' native sign-in sheets (src/lib/token-exchange.ts):
    // only native clients registered through "add app" with a provider on; discovery lists it in
    // grant_types_supported, which the shared client checks before using the native sheet.
    extensions: [tokenExchangeGrant({ env, defer: waitUntil }), staffClaim(remyEnv)],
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
      // What registration gives apps (src/lib/discovery-spec.ts): native clients are public
      // (PKCE, no secret), so OIDC libraries in the apps accept `none` at /oauth2/token and
      // /oauth2/revoke (plans/native-apps.md); web and service clients use HTTP Basic. Not
      // client_secret_post or private_key_jwt: no app can be registered for them.
      token_endpoint_auth_methods_supported: [...TOKEN_ENDPOINT_AUTH_METHODS],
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
      validateUserInfo: async (data, ctx) => {
        const { refuseLinkConflict } = await import("./lib/account-methods");
        return refuseLinkConflict(data, { meta: extractRequestMeta(ctx?.headers ?? null) });
      },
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
      // Security notices to the person (src/lib/account-notices.ts): a provider linked to an
      // identity that existed before this request (from /account, or implicit linking at sign-in)
      // is emailed to them; the first link of an identity made in the same request is not news.
      user: {
        create: {
          after: async (user) => {
            const { rememberNewIdentity } = await import("./lib/account-notices");
            rememberNewIdentity(user.id);
          },
        },
      },
      account: {
        create: {
          after: async (account) => {
            const { noticeMethodLinked } = await import("./lib/account-notices");
            await noticeMethodLinked(env, account);
          },
        },
      },
      session: {
        // Captured once, at creation: where the session was started is the question /account
        // asks. Read from this hook's own request (the one signing in), never from the config.
        create: {
          // A disabled Remy ID gets no session, so no sign-in by any method (email code, Google,
          // Apple: all create one) works (src/lib/identity-lifecycle.ts); then the place.
          before: async (session, ctx) => {
            const { refuseDisabledSession } = await import("./lib/identity-lifecycle");
            await refuseDisabledSession(session.userId, {
              env,
              headers: ctx?.headers ?? null,
            });
            return sessionPlaceHook(requestPlace(ctx?.request))(session);
          },
          // An account without a language yet (new, or from before languages) takes the sign-in
          // screen's, which the page hands over (src/lib/locale.ts authRequestLocale).
          after: async (session, ctx) => {
            await setUserLocaleIfUnset(session.userId, authRequestLocale(ctx?.headers));
          },
        },
      },
    },
    // Off: Cloudflare's rate limiters count /api/auth/* before Better Auth runs, keyed by client id,
    // email address, access token or IP (src/middleware/00.auth-rate-limit.ts). Better Auth's own
    // limiter counted per IP, and in D1 it read and wrote a row on every request.
    // Its rateLimit table was dropped one deploy after the Cloudflare limiters shipped
    // (expand/contract, AGENTS.md); with no `storage: "database"` Better Auth no longer asks for it.
    rateLimit: { enabled: false },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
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
        // An app's resource (`api://<app>`, its JWT access tokens' `aud`) only for its own clients.
        if (ctx.path === "/oauth2/authorize" || ctx.path === "/oauth2/token") {
          if (ctx.path === "/oauth2/authorize") {
            await refuseForeignMcpCallback(ctx, local);
          }
          const gateDeps = { env };
          const { enforceIdentityGate } = await import("./lib/identity-lifecycle");
          const { enforceAppResources } = await import("./lib/app-resource-gate");
          // Each refusal is also counted (src/lib/metrics.ts), by gate.
          return (
            (await countRefusal("disabled", ctx, () => enforceIdentityGate(ctx, gateDeps))) ??
            (await countRefusal("app_resource", ctx, () => enforceAppResources(ctx))) ??
            (await countRefusal("staff_only", ctx, () => enforceStaffOnlyClients(ctx, gateDeps))) ??
            countRefusal("test_sign_in", ctx, () => enforceTestSignIn(ctx, { ...gateDeps, local }))
          );
        }

        // Email codes turned off by an admin (setup.remove "email-otp"): refuse every email-OTP
        // endpoint, so neither sending nor redeeming a code works until setup.restore.
        if (isEmailOtpPath(ctx.path) && !(await isEmailOtpEnabled())) {
          if (ctx.path === "/email-otp/send-verification-otp") {
            await logAudit({
              action: "auth.otp_blocked",
              target: requestEmail(ctx.body),
              detail: "Blocked OTP request: email codes are turned off",
              meta,
            });
          }
          recordMetric(
            { event: "refused", kind: "codes_off", outcome: "refused", reason: "EMAIL_OTP_OFF" },
            ctx.headers ?? null,
          );
          // In the sign-in page's language; `code` lets the page tell the reason apart.
          const locale = authRequestLocale(ctx.headers);
          throw new APIError("FORBIDDEN", {
            message: locale === "en" ? EMAIL_OTP_OFF_MESSAGE : m.email_codes_off({}, { locale }),
            code: "EMAIL_OTP_OFF",
          });
        }

        // Adding a passkey (src/lib/passkeys.ts): at most PASSKEY_LIMIT per person, each name at
        // most PASSKEY_NAME_MAX characters, checked before Better Auth makes a challenge or a row.
        // The authenticator files the passkey under the person's address (WebAuthn's user name),
        // not under the name the page sends, which only labels it on /account.
        if (ctx.path === PASSKEY_PATHS.registerOptions || ctx.path === PASSKEY_PATHS.register) {
          const session = await getSessionFromCtx(ctx).catch(() => null);
          if (!session) {
            return; // Better Auth refuses it (a session is required)
          }
          const passkeys = await import("./lib/passkeys");
          await passkeys.refusePasskeyLimit(session.user.id);
          if (ctx.path === PASSKEY_PATHS.register) {
            if ((requestPasskeyName(ctx.body)?.length ?? 0) > PASSKEY_NAME_MAX) {
              throw new APIError("BAD_REQUEST", {
                code: PASSKEY_ERROR.nameTooLong,
                message: `A passkey's name can be at most ${PASSKEY_NAME_MAX} characters.`,
              });
            }
            return;
          }
          return { context: { query: { ...ctx.query, name: session.user.email } } };
        }

        // Block disabled users before Better Auth's passkey verification mutates passkey.counter.
        if (ctx.path === PASSKEY_PATHS.signIn) {
          const { passkeyOwnerId } = await import("./lib/passkeys");
          const ownerId = await passkeyOwnerId(requestCredentialId(ctx.body));
          if (ownerId) {
            const { refuseDisabledSession } = await import("./lib/identity-lifecycle");
            await refuseDisabledSession(ownerId, { env, headers: ctx.headers ?? null });
          }
          return;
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
          recordMetric(
            {
              event: "refused",
              kind: "turnstile",
              outcome: "refused",
              reason: "TURNSTILE_REQUIRED",
            },
            ctx.headers ?? null,
          );
          throw new APIError("BAD_REQUEST", {
            message: m.turnstile_required({}, { locale: authRequestLocale(ctx.headers) }),
            code: "TURNSTILE_REQUIRED",
          });
        }
        const ok = await verifyTurnstileToken(token, secret, meta.ip, new URL(origin).hostname);
        if (!ok) {
          await logAudit({
            action: "auth.turnstile_failed",
            target: requestEmail(ctx.body),
            detail: "Blocked OTP request with invalid Turnstile token",
            meta,
          });
          recordMetric(
            { event: "refused", kind: "turnstile", outcome: "refused", reason: "TURNSTILE_FAILED" },
            ctx.headers ?? null,
          );
          throw new APIError("FORBIDDEN", {
            message: m.turnstile_failed({}, { locale: authRequestLocale(ctx.headers) }),
            code: "TURNSTILE_FAILED",
          });
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        const meta = extractRequestMeta(ctx.headers ?? null);
        if (ctx.path === "/oauth2/token") {
          // Counted only (tokens are not audited): by grant type and app (src/lib/metrics.ts).
          const failed = failedResult(ctx.context.returned);
          recordMetric(
            {
              event: "token",
              kind: grantKindOf(ctx.body),
              outcome: failed ? "failure" : "success",
              reason: failed ? reasonOf(ctx.context.returned) : null,
              client: oauthClientOf(ctx),
            },
            ctx.headers ?? null,
          );
          return;
        }
        if (ctx.path === "/email-otp/send-verification-otp") {
          const email = requestEmail(ctx.body)?.toLowerCase() ?? null;
          const failed = failedResult(ctx.context.returned);
          // What sendVerificationOTP's send really did (src/lib/sign-in-code-email.ts): audited as
          // it happened, and a lasting failure is the page's error (Better Auth swallows a throw
          // from sendVerificationOTP, so the after hook is where the person can be told).
          const codes = await import("./lib/sign-in-code-email");
          const outcome =
            codes.takeCodeSend() ??
            (usesTestCode(email) ? { kind: "test-identity" as const } : null);
          waitUntil(
            logAudit({
              ...codes.codeSendAudit(outcome, failed),
              actorEmail: email,
              target: "email-otp",
              meta,
            }),
          );
          const refusal = failed
            ? null
            : codes.codeSendError(outcome, authRequestLocale(ctx.headers));
          recordMetric(
            {
              event: "code_send",
              kind: usesTestCode(email) ? "test" : "email",
              outcome: failed || refusal ? "failure" : "success",
              reason: refusal?.code ?? (failed ? reasonOf(ctx.context.returned) : outcome?.kind),
            },
            ctx.headers ?? null,
          );
          if (refusal) {
            throw new APIError(refusal.status, { message: refusal.message, code: refusal.code });
          }
          if (!failed && outcome?.kind === "retrying") {
            // The code is on the sign-in-codes queue: the page moves on and says it may be slow.
            return ctx.json({ success: true, delayed: true });
          }
          return;
        }
        if (ctx.path === "/sign-in/email-otp") {
          if (isAccountDisabledRefusal(ctx.context.returned)) {
            recordMetric(
              { event: "refused", kind: "disabled", outcome: "refused", reason: "sign_in" },
              ctx.headers ?? null,
            );
            return; // audited as auth.sign_in_blocked (a valid code, a disabled Remy ID)
          }
          const email = requestEmail(ctx.body)?.toLowerCase() ?? null;
          const failed = failedResult(ctx.context.returned);
          recordMetric(
            {
              event: "sign_in",
              kind: usesTestCode(email) ? "test-code" : "email-otp",
              outcome: failed ? "failure" : "success",
              reason: failed ? reasonOf(ctx.context.returned) : null,
            },
            ctx.headers ?? null,
          );
          waitUntil(
            logAudit({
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
        // A passkey was added (from /account): the person is told by email and it is audited.
        if (ctx.path === PASSKEY_PATHS.register) {
          if (failedResult(ctx.context.returned)) {
            return;
          }
          const session = await getSessionFromCtx(ctx).catch(() => null);
          if (!session) {
            return;
          }
          const { noticePasskeyAdded } = await import("./lib/passkeys");
          waitUntil(
            noticePasskeyAdded(env, {
              userId: session.user.id,
              email: session.user.email,
              name: requestPasskeyName(ctx.body),
              meta,
            }),
          );
          return;
        }
        // "Sign in with a passkey" on /sign-in: counted and audited like the other ways in; a
        // failure names the person whose passkey it was, so it shows in their sign-in history.
        if (ctx.path === PASSKEY_PATHS.signIn) {
          if (isAccountDisabledRefusal(ctx.context.returned)) {
            recordMetric(
              { event: "refused", kind: "disabled", outcome: "refused", reason: "sign_in" },
              ctx.headers ?? null,
            );
            return; // audited as auth.sign_in_blocked
          }
          const failed = failedResult(ctx.context.returned);
          const { passkeyOwnerEmail } = await import("./lib/passkeys");
          const email = failed
            ? await passkeyOwnerEmail(requestCredentialId(ctx.body))
            : (ctx.context.newSession?.user?.email?.toLowerCase() ?? null);
          recordMetric(
            {
              event: "sign_in",
              kind: PASSKEY_METHOD,
              outcome: failed ? "failure" : "success",
              reason: failed ? reasonOf(ctx.context.returned) : null,
            },
            ctx.headers ?? null,
          );
          waitUntil(
            logAudit({
              action: failed ? "auth.sign_in_failed" : "auth.sign_in",
              actorEmail: email,
              target: PASSKEY_METHOD,
              detail: failed ? "Failed to sign in with a passkey" : "Signed in with a passkey",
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
              logAudit({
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
            recordMetric(
              { event: "refused", kind: "disabled", outcome: "refused", reason: "sign_in" },
              ctx.headers ?? null,
            );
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
          recordMetric(
            {
              event: "sign_in",
              kind: provider,
              outcome: failed ? "failure" : "success",
              reason: failed ? (redirectError(redirectLocation) ?? reasonOf(returned)) : null,
            },
            ctx.headers ?? null,
          );
          waitUntil(
            logAudit({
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
      // Changing the address by code goes through oRPC `account.email.change.*` (fresh sign-in,
      // staff addresses, rate limits, the apps told, audit), which calls these two server side
      // (src/app/account-auth.ts).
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
      // Passkeys: the WebAuthn ceremonies (adding one, signing in with one) stay Better Auth's;
      // listing, naming and removing go through oRPC `account.passkeys.*` (last-way-in rule,
      // fresh sign-in, the person told, audit).
      "/passkey/list-user-passkeys",
      "/passkey/update-passkey",
      "/passkey/delete-passkey",
      // The oauth-provider's client and consent management (tests/oauth-client-endpoints.test.ts):
      // apps are registered through `clients.register` and managed on /account (`account.apps.*`).
      // The sign-in and consent pages read the app's public fields server side; /oauth2/consent and
      // /oauth2/continue stay for the sign-in flow.
      "/oauth2/create-client",
      "/oauth2/get-client",
      "/oauth2/get-clients",
      "/oauth2/update-client",
      "/oauth2/client/rotate-secret",
      "/oauth2/delete-client",
      "/oauth2/get-consent",
      "/oauth2/get-consents",
      "/oauth2/update-consent",
      "/oauth2/delete-consent",
      "/oauth2/public-client",
      "/oauth2/public-client-prelogin",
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
        // A new address by code (oRPC account.email.change.*, src/lib/email-change.ts): the code
        // goes to the new address; an address another Remy ID has gets none, and the same answer.
        changeEmail: { enabled: true },
        sendVerificationOTP: async ({ email, otp, type }, ctx) => {
          // Dynamic import: Void also reads src/auth.ts in Node for db:generate, where void/email
          // fails to load, and the module reads @auth-schema (generated from this file).
          if (type === "change-email") {
            const userId = ctx?.context.session?.user.id;
            if (!userId) {
              return;
            }
            const codes = await import("./lib/sign-in-code-email");
            const { noticeLocale } = await import("./lib/account-notices");
            // In the person's own language, through the same mail path and retry queue.
            codes.rememberCodeSend(
              await codes.sendSignInCode({
                email,
                otp,
                locale: await noticeLocale(userId),
                secret: readStringProp(env, "BETTER_AUTH_SECRET"),
                meta: extractRequestMeta(ctx?.headers ?? null),
                purpose: "change-email",
                identifier: `change-email-otp-${userId}:${email.toLowerCase()}`,
              }),
            );
            return;
          }
          // `.test` mail reaches nobody; a test identity uses the published code instead.
          if (type !== "sign-in" || usesTestCode(email)) {
            return;
          }
          const codes = await import("./lib/sign-in-code-email");
          // Awaited, in the language of the screen the code was asked for (plans/languages.md):
          // sent, queued for retries, or refused; hooks.after audits it and tells the page.
          codes.rememberCodeSend(
            await codes.sendSignInCode({
              email,
              otp,
              locale: authRequestLocale(ctx?.headers),
              secret: readStringProp(env, "BETTER_AUTH_SECRET"),
              meta: extractRequestMeta(ctx?.headers ?? null),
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
        jwks: SIGNING_JWKS,
        // Better Auth's own key choice, plus a start time: a key the key job published ahead
        // (src/crons/signing-keys.ts) is in /jwks but signs only from its `createdAt`
        // (src/lib/jwt-keyring.ts, src/lib/key-schedule.ts).
        adapter: signingKeyring,
      }),
      // Discovery trimmed to what registration can do (src/lib/discovery-spec.ts): before the
      // provider, whose own onRequest serves the documents.
      honestDiscovery(provider),
      provider,
      // Server-only token check for /api/mcp (src/lib/bearer-plugin.ts).
      remyBearer(provider.options),
      // POST /api/auth/apple/notifications: Apple's server-to-server notices (consent revoked,
      // Apple Account deleted, relay email on/off); 404 while Apple isn't set up.
      appleNotifications({
        env,
        audiences: async () =>
          appleSettings
            ? appleAudiences(
                appleSettings.servicesId,
                await (await import("./lib/app-registry")).registryAppleBundleIds(),
              )
            : null,
        defer: waitUntil,
      }),
      // Local dev with `bun run fake:providers`: Google and Apple web sign-in against the fakes
      // (src/lib/dev-social.ts). Never on a deployed Remy ID.
      ...(local ? [devSocialSignIn({ requestUrl: origin })] : []),
      // Passkeys (src/lib/passkeys.ts): a discoverable credential the device verifies the person
      // for (a PIN, a fingerprint, a face), so "Sign in with a passkey" needs no address and no
      // code. Bound to this origin's own address, never a constant (src/lib/passkey-site.ts).
      passkey({
        rpID: relyingParty.rpID,
        rpName: relyingParty.rpName,
        origin: relyingParty.origin,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      }),
      // Indexes on Better Auth's tables for a million users (src/lib/db-indexes-plugin.ts).
      databaseIndexes(),
    ],
  };
});
