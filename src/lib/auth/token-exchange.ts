// RFC 8693 token exchange on POST /api/auth/oauth2/token (plans/mobile-sign-in.md, "The
// token-exchange grant"): an app that signed the person in with the platform's own sheet (native
// Sign in with Apple on iPhone; native Google later) trades what the provider gave it for Remy ID
// tokens, the same tokens authorization_code gives. A grant of @better-auth/oauth-provider's
// documented extension API, so a protocol endpoint like authorization_code, outside the contract;
// which apps may use it, and with which audiences, comes only from the "add app" registry
// (src/lib/app-registry.ts).
//
// Request (form): grant_type, client_id (the app's public native client), subject_token (Apple:
// the native authorization code; Google: the ID token), subject_token_type, nonce (the raw value;
// the provider got its SHA-256), optional scope, name (Apple gives it only the first time) and
// requested_token_type (access_token only), and resource: only the app's own (`api://<app id>`,
// src/lib/app-resource.ts), which makes the access token a JWT for the app's API, as
// authorization_code does. audience, another resource and actor_token are refused.
// Every refusal is a 400 with an OAuth error code; refusals after the client is known are audited.
//
// On Void's `db` (plans/typed-data.md): single use (`token_exchange_redemption`) and the linked
// account's email are read on the D1 primary.
import { accountTable, userTable } from "@auth-schema";
import { APPLE_CODE_TOKEN_TYPE } from "./grant-types";
import type {
  OAuthExtensionGrantHandler,
  OAuthProviderExtension,
  OAuthTokenResponse,
} from "@better-auth/oauth-provider";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import { symmetricEncrypt } from "better-auth/crypto";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import { and, db, eq } from "void/db";
import {
  APPLE_KEYS_URL,
  APPLE_PROVIDER_ID,
  APPLE_TOKEN_URL,
  appleClientSecret,
  readAppleSettings,
} from "./apple-protocol";
import type { AppleSettings } from "./apple-protocol";
import { appResource } from "../admin/app-resource";
import {
  TOKEN_EXCHANGE_GRANT,
  appForNativeClient,
  claimRedemption,
  deriveApp,
  googleWebClientId,
  saveAppleGrant,
} from "../admin/app-registry";
import type { DerivedApp, RegisteredApp } from "../admin/app-registry";
import { extractRequestMeta, logAudit } from "../admin/audit";
import { devProviderFetch, devProviders } from "./dev-providers";
import { ACCOUNT_DISABLED_CODE, ACCOUNT_DISABLED_MESSAGE } from "../account/identity-lifecycle";
import { readClientStaffOnly } from "../admin/policy";
import {
  APPLE_ID_TOKEN_ISSUER,
  GOOGLE_ID_TOKEN_ISSUERS,
  GOOGLE_JWKS_URL,
  ID_TOKEN_MAX_AGE_SECONDS,
  ID_TOKEN_SKEW_SECONDS,
  providerJwks,
  sha256Hex,
  unverifiedIssuer,
  verifyProviderIdToken,
} from "./provider-id-token";
import type { IdTokenClaims, ProviderFetch, ProviderJwks } from "./provider-id-token";
import { remyIdEnv } from "../shared/env";
import { recordClientUse } from "./security-events";
import { readStringProp } from "../setup/setup-spec";
import { isStaff } from "../admin/staff";
import { STAFF_ONLY_DENIED_ACTION, STAFF_ONLY_MESSAGE } from "../admin/staff-gate";

/** The only token type the grant issues (and the only `requested_token_type` it accepts). */
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
/** Token response field: this sign-in created the Remy ID (the shared client's `isNew`). */
export const IDENTITY_CREATED_FIELD = "remy_identity_created";
/** Google's subject: its ID token. */
export const ID_TOKEN_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:id_token";
export { APPLE_CODE_TOKEN_TYPE };

/** At least 128 bits of the URL-safe alphabet (22 base64url characters). */
const NONCE = /^[A-Za-z0-9._~-]{22,256}$/;

type NativeProvider = "apple" | "google";
const AUDIT_TARGET: Record<NativeProvider, string> = {
  apple: "apple-native",
  google: "google-native",
};
const PROVIDER_LABEL: Record<NativeProvider, string> = { apple: "Apple", google: "Google" };

/** A refusal: 400 with an OAuth error code (RFC 6749 §5.2, RFC 8693 §2.2.2). */
class Refusal extends Error {
  readonly error: string;
  constructor(error: string, description: string) {
    super(description);
    this.name = "Refusal";
    this.error = error;
  }
}

function isRefusal(error: unknown): error is Refusal {
  return typeof error === "object" && error !== null && "name" in error && error.name === "Refusal";
}

function toApiError(refusal: Refusal): APIError {
  return new APIError("BAD_REQUEST", { error: refusal.error, error_description: refusal.message });
}

export interface TokenExchangeDeps {
  /** The Worker env: ADMIN_EMAILS, BETTER_AUTH_SECRET, the Apple key, GOOGLE_CLIENT_ID. */
  env: unknown;
  /** Apple's and Google's endpoints (the fakes in tests). Default: the global fetch. */
  fetch?: ProviderFetch;
  now?: () => number;
  /** Runs audit writes after the response (waitUntil); default: awaited. */
  defer?: (promise: Promise<unknown>) => void;
}

/** The token request: its string parameters, and every parameter name sent (any type). */
interface Body {
  strings: ReadonlyMap<string, string>;
  sent: ReadonlySet<string>;
}

function field(body: Body, name: string): string | undefined {
  const value = body.strings.get(name);
  return value ? value : undefined;
}

function readBody(ctx: GenericEndpointContext): Body {
  const body: unknown = ctx.body;
  if (typeof body !== "object" || body === null) {
    return { strings: new Map(), sent: new Set() };
  }
  const entries = Object.entries(body).filter(([, value]) => value !== undefined);
  return {
    strings: new Map(
      entries.flatMap(([key, value]): Array<[string, string]> =>
        typeof value === "string" ? [[key, value]] : [],
      ),
    ),
    sent: new Set(entries.map(([key]) => key)),
  };
}

/** The provider token's claims that make the person. */
interface ProviderIdentity {
  provider: NativeProvider;
  claims: IdTokenClaims;
  idToken: string;
  /** Apple only: tokens from redeeming the code (the refresh token is what deletion revokes). */
  accessToken?: string;
  refreshToken?: string;
  /** Apple only: the bundle id the code was for. */
  appleClientId?: string;
}

const AppleTokenSchema = {
  parse(value: unknown): {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
    error?: string;
  } {
    if (typeof value !== "object" || value === null) {
      return {};
    }
    const read = (key: string) => {
      const v: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
      return typeof v === "string" ? v : undefined;
    };
    return {
      id_token: read("id_token"),
      access_token: read("access_token"),
      refresh_token: read("refresh_token"),
      error: read("error"),
    };
  },
};

function isTrue(value: unknown): boolean {
  return value === true || value === "true";
}

function claimString(claims: IdTokenClaims, key: string): string | undefined {
  const value = claims[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The person's email: the token's, else the one their linked account already has. */
async function identityEmail(
  identity: ProviderIdentity,
): Promise<{ email: string; verified: boolean } | null> {
  const email = claimString(identity.claims, "email");
  if (email) {
    return { email, verified: isTrue(identity.claims.email_verified) };
  }
  const [linked] = await db
    .select({ email: userTable.email, verified: userTable.emailVerified })
    .from(accountTable)
    .innerJoin(userTable, eq(userTable.id, accountTable.userId))
    .where(
      and(
        eq(accountTable.providerId, identity.provider),
        eq(accountTable.accountId, identity.claims.sub),
      ),
    )
    .limit(1);
  return linked ? { email: linked.email, verified: Boolean(linked.verified) } : null;
}

/**
 * The grant as an @better-auth/oauth-provider extension: `oauthProvider({ extensions:
 * [tokenExchange(deps)] })`. Discovery then lists the grant in grant_types_supported, which is
 * how the shared client decides to use the native sheet at all.
 */
export function tokenExchange(deps: TokenExchangeDeps): OAuthProviderExtension {
  const now = deps.now ?? Date.now;
  const baseFetch: ProviderFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  // One key-set cache per endpoint set: the real providers, or a local fake at its URL.
  const jwksCache = new Map<string, ProviderJwks>();
  function jwksFor(url: string, fetchImpl: ProviderFetch, cacheKey: string): ProviderJwks {
    const key = `${cacheKey}|${url}`;
    let jwks = jwksCache.get(key);
    if (!jwks) {
      jwks = providerJwks(url, { fetch: fetchImpl });
      jwksCache.set(key, jwks);
    }
    return jwks;
  }

  async function audit(
    ctx: GenericEndpointContext,
    event: { action: string; actorEmail?: string | null; target: string; detail: string },
  ) {
    const write = logAudit({ ...event, meta: extractRequestMeta(ctx.headers ?? null) });
    if (deps.defer) {
      deps.defer(write.catch(() => undefined));
    } else {
      await write.catch(() => undefined);
    }
  }

  async function redeemAppleCode(
    code: string,
    app: RegisteredApp,
    derived: DerivedApp,
    settings: AppleSettings | null,
    fetchImpl: ProviderFetch,
    cacheKey: string,
  ): Promise<ProviderIdentity> {
    const bundleId = derived.appleAudiences[0];
    if (!bundleId || !app.ios) {
      throw new Refusal("unauthorized_client", "Sign in with Apple is not on for this app.");
    }
    if (!settings) {
      throw new Refusal("unauthorized_client", "Sign in with Apple isn't set up on Remy ID.");
    }
    const res = await fetchImpl(APPLE_TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        client_id: bundleId,
        client_secret: await appleClientSecret(settings, bundleId, now()),
        grant_type: "authorization_code",
        code,
      }).toString(),
    });
    const data = AppleTokenSchema.parse(await res.json().catch(() => null));
    if (!res.ok || !data.id_token) {
      throw new Refusal(
        "invalid_grant",
        `Apple refused the authorization code (${data.error ?? `HTTP ${res.status}`}).`,
      );
    }
    const verified = await verifyProviderIdToken(data.id_token, {
      issuers: [APPLE_ID_TOKEN_ISSUER],
      audiences: derived.appleAudiences,
      jwks: jwksFor(APPLE_KEYS_URL, fetchImpl, cacheKey),
      now: now(),
    });
    if (!verified.ok) {
      throw new Refusal(
        "invalid_grant",
        `Apple's identity token did not verify: ${verified.detail}.`,
      );
    }
    return {
      provider: "apple",
      claims: verified.claims,
      idToken: data.id_token,
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      appleClientId: bundleId,
    };
  }

  async function verifyGoogleIdToken(
    token: string,
    derived: DerivedApp,
    fetchImpl: ProviderFetch,
    cacheKey: string,
  ): Promise<ProviderIdentity> {
    if (derived.googleAudiences.length === 0) {
      throw new Refusal("unauthorized_client", "Google sign-in in the app is not on for this app.");
    }
    const verified = await verifyProviderIdToken(token, {
      issuers: GOOGLE_ID_TOKEN_ISSUERS,
      audiences: derived.googleAudiences,
      jwks: jwksFor(GOOGLE_JWKS_URL, fetchImpl, cacheKey),
      now: now(),
    });
    if (!verified.ok) {
      throw new Refusal("invalid_grant", `The Google ID token did not verify: ${verified.detail}.`);
    }
    // Every Android app's token names Remy ID's web client as aud: only azp says which app asked.
    const azp = claimString(verified.claims, "azp");
    if (!azp || !derived.googleAuthorizedParties.includes(azp)) {
      throw new Refusal("invalid_grant", "The Google ID token was not issued to this app (azp).");
    }
    if (verified.claims.email_verified !== true) {
      throw new Refusal("invalid_grant", "Google has not verified this email address.");
    }
    return { provider: "google", claims: verified.claims, idToken: token };
  }

  /** The person's email: the token's, or (Apple, which may leave it out) the linked account's. */

  const handler: OAuthExtensionGrantHandler = async ({ ctx, provider }) => {
    const body = readBody(ctx);
    const scopes = (field(body, "scope") ?? "").split(" ").filter(Boolean);
    // 1. The client: exists, enabled, has this grant, covers the scopes (Better Auth checks).
    const { clientId, client } = await provider.authenticateClient({
      requireCredentials: false,
      scopes: scopes.length > 0 ? scopes : undefined,
    });
    const subjectType = field(body, "subject_token_type");
    let providerId: NativeProvider | null =
      subjectType === APPLE_CODE_TOKEN_TYPE
        ? "apple"
        : subjectType === ID_TOKEN_TOKEN_TYPE
          ? "google"
          : null;
    let email: string | null = null;
    try {
      if (client.tokenEndpointAuthMethod !== "none" || client.applicationType !== "native") {
        throw new Refusal(
          "unauthorized_client",
          "Token exchange is only for an app's public native client.",
        );
      }
      // 2. The app row: registered through "add app" with the provider on.
      const app = await appForNativeClient(clientId);
      if (!app) {
        throw new Refusal(
          "unauthorized_client",
          "This client is not an app registered with Remy ID (add app).",
        );
      }
      // 3. The parameters.
      const subjectToken = field(body, "subject_token");
      if (!subjectToken || !subjectType) {
        throw new Refusal("invalid_request", "subject_token and subject_token_type are required.");
      }
      if (body.sent.has("actor_token") || body.sent.has("actor_token_type")) {
        throw new Refusal("invalid_request", "actor_token is not supported.");
      }
      if (body.sent.has("audience")) {
        throw new Refusal("invalid_target", "audience is not supported: send resource.");
      }
      const resource = field(body, "resource");
      if (body.sent.has("resource") && resource !== appResource(app.id)) {
        throw new Refusal(
          "invalid_target",
          `The only resource this app may ask for is its own, ${appResource(app.id)}.`,
        );
      }
      const requested = field(body, "requested_token_type");
      if (requested && requested !== ACCESS_TOKEN_TYPE) {
        throw new Refusal("invalid_request", `Only ${ACCESS_TOKEN_TYPE} can be requested.`);
      }
      const nonce = field(body, "nonce");
      if (!nonce || !NONCE.test(nonce)) {
        throw new Refusal(
          "invalid_request",
          "nonce is required: the raw value (at least 128 bits) whose SHA-256 the app gave the provider.",
        );
      }
      if (!providerId) {
        throw new Refusal("invalid_request", `Unsupported subject_token_type ${subjectType}.`);
      }

      // Local dev only: `bun run fake:providers` stands in for Apple and Google.
      const dev = await devProviders(ctx.request?.url);
      const fetchImpl = dev ? devProviderFetch(dev, baseFetch) : baseFetch;
      const cacheKey = dev ? dev.url : "providers";
      const derived = deriveApp(app, googleWebClientId(deps.env));

      // 4–5. Redeem (Apple) and verify the provider's ID token against this app's audiences.
      let identity: ProviderIdentity;
      if (providerId === "apple") {
        identity = await redeemAppleCode(
          subjectToken,
          app,
          derived,
          dev?.apple ?? readAppleSettings(deps.env),
          fetchImpl,
          cacheKey,
        );
      } else {
        if (unverifiedIssuer(subjectToken) === APPLE_ID_TOKEN_ISSUER) {
          providerId = "apple";
          throw new Refusal(
            "invalid_request",
            `Apple identity tokens are not accepted: send the authorization code (subject_token_type ${APPLE_CODE_TOKEN_TYPE}).`,
          );
        }
        identity = await verifyGoogleIdToken(subjectToken, derived, fetchImpl, cacheKey);
      }

      // 6. The nonce: the token carries SHA-256(raw); a raw nonce in the token is refused.
      const expected = await sha256Hex(nonce);
      if (identity.claims.nonce !== expected) {
        throw new Refusal("invalid_grant", "The nonce does not match the provider's token.");
      }
      // 7. Single use.
      const claims = identity.claims;
      const usefulUntil =
        (Math.min(claims.exp, claims.iat + ID_TOKEN_MAX_AGE_SECONDS) + ID_TOKEN_SKEW_SECONDS) *
        1000;
      const fresh = await claimRedemption(
        await sha256Hex(`${claims.iss}|${claims.sub}|${expected}`),
        clientId,
        Math.max(usefulUntil, now() + 60_000),
        now(),
      );
      if (!fresh) {
        throw new Refusal("invalid_grant", "This provider token was already used.");
      }

      // 8. The person: the same function the web callback runs (find, link by verified email,
      // or create; then a session, which runs the disabled-identity gate and the place hook).
      const found = await identityEmail(identity);
      if (!found) {
        throw new Refusal(
          "invalid_grant",
          `${PROVIDER_LABEL[identity.provider]} gave no email address.`,
        );
      }
      email = found.email.toLowerCase();
      const name =
        identity.provider === "apple"
          ? (field(body, "name")?.trim() ?? "")
          : (claimString(claims, "name") ?? "");
      let result: Awaited<ReturnType<typeof handleOAuthUserInfo>>;
      try {
        result = await handleOAuthUserInfo(ctx, {
          userInfo: {
            id: claims.sub,
            email: found.email,
            name,
            emailVerified: found.verified,
            image: identity.provider === "google" ? (claimString(claims, "picture") ?? null) : null,
          },
          account: {
            providerId: identity.provider === "apple" ? APPLE_PROVIDER_ID : "google",
            accountId: claims.sub,
            idToken: identity.idToken,
            accessToken: identity.accessToken,
            refreshToken: identity.refreshToken,
          },
          callbackURL: undefined,
          disableSignUp: false,
        });
      } catch (error) {
        if (error instanceof APIError && error.body?.code === ACCOUNT_DISABLED_CODE) {
          throw new Refusal("invalid_grant", ACCOUNT_DISABLED_CODE);
        }
        throw new Refusal(
          "invalid_grant",
          `Sign-in refused: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (!result.data) {
        throw new Refusal("invalid_grant", `Sign-in refused: ${result.error}.`);
      }
      const { user, session } = result.data;

      // 9. Staff-only clients (the /oauth2/token gate can't tell who this is before the grant).
      if (
        (await readClientStaffOnly(clientId)) &&
        !(await isStaff(user.email, remyIdEnv(deps.env)))
      ) {
        await ctx.context.internalAdapter.deleteSession(session.token);
        await audit(ctx, {
          action: STAFF_ONLY_DENIED_ACTION,
          actorEmail: user.email,
          target: clientId,
          detail: `Blocked non-staff ${PROVIDER_LABEL[identity.provider]} sign-in in the app to staff-only OAuth client`,
        });
        throw new APIError("BAD_REQUEST", {
          error: "access_denied",
          error_description: STAFF_ONLY_MESSAGE,
        });
      }

      // Apple's refresh token per Apple client id, encrypted: deletion revokes each one.
      if (identity.appleClientId && identity.refreshToken) {
        const secret = readStringProp(deps.env, "BETTER_AUTH_SECRET");
        await saveAppleGrant(
          {
            userId: user.id,
            appleClientId: identity.appleClientId,
            refreshToken: secret
              ? await symmetricEncrypt({ key: secret, data: identity.refreshToken })
              : identity.refreshToken,
          },
          now(),
        );
      }
      // 10. Identity notices reach this app from now on.
      await recordClientUse(user.id, clientId, now());
      // 11. The same tokens authorization_code gives. On the sign-in that created the Remy ID,
      // `remy_identity_created: true` lets the app offer "Used Remy before with another sign-in?"
      // (plans/mobile-sign-in.md, "One person, several sign-in methods"); absent otherwise.
      const tokens: OAuthTokenResponse = await provider.issueTokens({
        client,
        scopes: scopes.length > 0 ? scopes : (client.scopes ?? []),
        user,
        sessionId: session.id,
        authTime: new Date(now()),
        ...(resource ? { resources: [resource] } : null),
        tokenResponse: {
          issued_token_type: ACCESS_TOKEN_TYPE,
          ...(result.isRegister ? { [IDENTITY_CREATED_FIELD]: true } : null),
        },
      });
      // 12. Audit.
      await audit(ctx, {
        action: "auth.sign_in",
        actorEmail: user.email,
        target: AUDIT_TARGET[identity.provider],
        detail: `Signed in with ${PROVIDER_LABEL[identity.provider]} in the app ${app.name} (${clientId})`,
      });
      return tokens;
    } catch (error) {
      if (isRefusal(error)) {
        await audit(ctx, {
          action: "auth.sign_in_failed",
          actorEmail: email,
          target: providerId ? AUDIT_TARGET[providerId] : "token-exchange",
          detail: `${error.message === ACCOUNT_DISABLED_CODE ? ACCOUNT_DISABLED_MESSAGE : error.message} (${clientId})`,
        });
        throw toApiError(error);
      }
      throw error;
    }
  };

  return { grants: { [TOKEN_EXCHANGE_GRANT]: handler } };
}
