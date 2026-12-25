/**
 * Remy ID sign-in for a phone app's page, with no Capacitor import: the protocol only. `index.ts`
 * hands it the phone ({@link Phone}); the tests hand it a fake one.
 *
 * The same rules as `remy-id-client` (Rust): a public client with PKCE S256, `state` and `iss`
 * checked before any exchange, only the refresh token stored, access tokens in memory, one refresh
 * at a time, and a refused refresh means signed out.
 *
 * The id_token's claims are checked here but not its signature: it always comes straight from Remy
 * ID's token endpoint over TLS, which OpenID Connect Core 3.1.3.7 (6) allows.
 */
import { RemyIdError } from "../../js/src/index.js";
import type { JsonObject } from "../../js/src/verify.js";
import type {
  AccessTokenOptions,
  Provider,
  RemyId,
  SignInOptions,
  SignOutResult,
  User,
} from "../../js/src/index.js";

const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
const APPLE_CODE = "https://remy-id.ubuntusoftware.net/token-type/apple-authorization-code";
const GOOGLE_ID_TOKEN = "urn:ietf:params:oauth:token-type:id_token";
/** Refresh an access token this long before it expires. */
const REFRESH_MARGIN_MS = 60_000;
/** Allowed clock difference between the phone and Remy ID. */
const LEEWAY_SECONDS = 60;

export interface Settings {
  /** Remy ID's issuer, with `/api/auth`. */
  issuer: string;
  /** The app's native client id. */
  clientId: string;
  /** `<bundle id or package name, lowercased>:/oauth/callback`. */
  redirectUri: string;
  /** The app's own API, `api://<app id>`, if it checks access tokens itself. */
  resource?: string;
  /** Default: `openid profile email offline_access`. */
  scopes?: Array<string>;
}

export interface HttpAnswer {
  status: number;
  /** Parsed JSON, or text. */
  data: unknown;
}

/** What the provider's own button gave the app, to trade for a Remy ID sign-in. */
export type Credential =
  | { provider: "apple"; code: string; name?: string }
  | { provider: "google"; idToken: string };

/** What the core needs from the phone. */
export interface Phone {
  get(url: string, headers?: Record<string, string>): Promise<HttpAnswer>;
  postForm(url: string, form: Record<string, string>): Promise<HttpAnswer>;
  /** Encrypted storage: the iOS Keychain, or a file sealed by the Android Keystore. */
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
  clear(): Promise<void>;
  /** Shows Remy ID's page in the system browser sheet; resolves with the redirect's URL. */
  openPage(url: string): Promise<string>;
  /** Ends an open sheet. True when there was one. */
  closePage(): Promise<boolean>;
  /**
   * The provider's own button, given the nonce's SHA-256 (hex). `null` when this phone has none
   * set up for the provider: Remy ID's page is used instead.
   */
  native(provider: Provider, nonceHash: string): Promise<Credential | null>;
  /** Whether `native` could answer, asked before a nonce is made. */
  hasNative(provider: Provider): boolean;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint: string;
  revocation_endpoint: string | null;
  /** Remy ID takes a native button's answer (the token-exchange grant). */
  offersExchange: boolean;
  /** Redirects always say who sent them (RFC 9207). */
  sendsIss: boolean;
}

interface Tokens {
  access_token: string;
  expires_in: number;
  refresh_token: string | null;
  id_token: string | null;
  remy_identity_created: boolean;
}

/** The Rust client's stored format. */
interface Stored {
  v: 1;
  issuer: string;
  client_id: string;
  sub: string;
  refresh_token: string;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function random(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function readClaims(idToken: string): JsonObject {
  try {
    const part = idToken.split(".")[1] ?? "";
    const bytes = Uint8Array.from(
      atob(part.replaceAll("-", "+").replaceAll("_", "/")),
      (c) => c.codePointAt(0) ?? 0,
    );
    const claims: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (isObject(claims)) {
      return claims;
    }
  } catch {
    // Refused below.
  }
  throw new RemyIdError("id_token", "the id_token is malformed");
}

/** HTTPS, or a Remy ID on this machine (local dev). */
function isSafe(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return (
      protocol === "https:" ||
      (protocol === "http:" && ["localhost", "127.0.0.1", "10.0.2.2"].includes(hostname))
    );
  } catch {
    return false;
  }
}

const signedOut = (why: string) => new RemyIdError("signed_out", why);

async function network<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new RemyIdError("network", error instanceof Error ? error.message : String(error));
  }
}

async function storage<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new RemyIdError("storage", error instanceof Error ? error.message : String(error));
  }
}

/** The discovery document's parts used here, or `null` when a needed one is missing. */
function readDiscovery(doc: unknown): Discovery | null {
  if (!isObject(doc)) {
    return null;
  }
  const issuer = text(doc.issuer);
  const authorize = text(doc.authorization_endpoint);
  const token = text(doc.token_endpoint);
  const userinfo = text(doc.userinfo_endpoint);
  if (!issuer || !authorize || !token || !userinfo) {
    return null;
  }
  const grants = doc.grant_types_supported;
  return {
    issuer,
    authorization_endpoint: authorize,
    token_endpoint: token,
    userinfo_endpoint: userinfo,
    revocation_endpoint: text(doc.revocation_endpoint),
    offersExchange: Array.isArray(grants) && grants.includes(TOKEN_EXCHANGE),
    sendsIss: doc.authorization_response_iss_parameter_supported === true,
  };
}

/** A stored session, if it is this Remy ID's and this client's. */
function readStored(value: string, issuer: string, clientId: string): Stored | null {
  let found: unknown;
  try {
    found = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isObject(found) || found.v !== 1) {
    return null;
  }
  const sub = text(found.sub);
  const refreshToken = text(found.refresh_token);
  if (found.issuer !== issuer || found.client_id !== clientId || !sub || !refreshToken) {
    return null;
  }
  return { v: 1, issuer, client_id: clientId, sub, refresh_token: refreshToken };
}

export function createClient(settings: Settings, phone: Phone): RemyId {
  const issuer = trimSlash(settings.issuer);
  if (!isSafe(issuer)) {
    throw new RemyIdError("config", "the issuer must be an https address");
  }
  const scope = (settings.scopes ?? ["openid", "profile", "email", "offline_access"]).join(" ");
  const withResource = (form: Record<string, string>): Record<string, string> =>
    settings.resource ? { ...form, resource: settings.resource } : form;

  let discovered: Discovery | null = null;
  let loaded = false;
  let stored: Stored | null = null;
  let access: { token: string; expiresAt: number } | null = null;
  let user: User | null = null;
  let signingIn = false;

  // Everything that reads or changes the session runs one at a time: two refreshes at once would
  // replay a rotated refresh token, which makes Remy ID end the session.
  let queue: Promise<unknown> = Promise.resolve();
  function alone<T>(work: () => Promise<T>): Promise<T> {
    const run = queue.then(work, work);
    queue = run.catch(() => undefined);
    return run;
  }

  async function discovery(): Promise<Discovery> {
    if (discovered) {
      return discovered;
    }
    const res = await network(() => phone.get(`${issuer}/.well-known/openid-configuration`));
    const found = res.status === 200 ? readDiscovery(res.data) : null;
    if (!found) {
      throw new RemyIdError("discovery", `no usable discovery document (HTTP ${res.status})`);
    }
    if (trimSlash(found.issuer) !== issuer) {
      throw new RemyIdError("issuer_mismatch", `${found.issuer} is not ${issuer}`);
    }
    const endpoints = [
      found.authorization_endpoint,
      found.token_endpoint,
      found.userinfo_endpoint,
      ...(found.revocation_endpoint ? [found.revocation_endpoint] : []),
    ];
    if (!endpoints.every(isSafe)) {
      throw new RemyIdError("discovery", "an endpoint is not an https address");
    }
    discovered = found;
    return found;
  }

  async function forget(): Promise<void> {
    stored = null;
    access = null;
    user = null;
    loaded = true;
    await storage(() => phone.clear());
  }

  async function load(): Promise<void> {
    if (loaded) {
      return;
    }
    const value = await storage(() => phone.load());
    if (value !== null) {
      stored = readStored(value, issuer, settings.clientId);
      if (!stored) {
        // Another Remy ID or client, or damaged: never sent.
        await storage(() => phone.clear());
      }
    }
    loaded = true;
  }

  async function requestTokens(form: Record<string, string>): Promise<Tokens> {
    const { token_endpoint } = await discovery();
    const res = await network(() => phone.postForm(token_endpoint, withResource(form)));
    const body = isObject(res.data) ? res.data : {};
    if (res.status !== 200) {
      const code = text(body.error);
      const detail = text(body.error_description) ?? `HTTP ${res.status}`;
      if (
        form.grant_type === "refresh_token" &&
        code !== null &&
        ["invalid_grant", "invalid_client", "unauthorized_client"].includes(code)
      ) {
        await forget();
        throw signedOut(`Remy ID refused the refresh token (${code}: ${detail})`);
      }
      throw new RemyIdError("token", `${code ?? "error"}: ${detail}`);
    }
    const accessToken = text(body.access_token);
    if (!accessToken || text(body.token_type)?.toLowerCase() !== "bearer") {
      throw new RemyIdError("token", "the token answer is not usable");
    }
    return {
      access_token: accessToken,
      expires_in: typeof body.expires_in === "number" ? body.expires_in : 0,
      refresh_token: text(body.refresh_token),
      id_token: text(body.id_token),
      remy_identity_created: body.remy_identity_created === true,
    };
  }

  function checkIdToken(idToken: string, nonce: string | null): string {
    const claims = readClaims(idToken);
    const now = Date.now() / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const sub = text(claims.sub);
    if (trimSlash(text(claims.iss) ?? "") !== issuer) {
      throw new RemyIdError("id_token", "the id_token is from another issuer");
    }
    if (!audiences.includes(settings.clientId)) {
      throw new RemyIdError("id_token", "the id_token is for another app");
    }
    if (typeof claims.exp !== "number" || claims.exp + LEEWAY_SECONDS < now) {
      throw new RemyIdError("id_token", "the id_token has expired");
    }
    if (nonce !== null && claims.nonce !== nonce) {
      throw new RemyIdError("id_token", "the id_token is for another sign-in");
    }
    if (!sub) {
      throw new RemyIdError("id_token", "the id_token names nobody");
    }
    return sub;
  }

  function remember(tokens: Tokens): void {
    access = {
      token: tokens.access_token,
      expiresAt: Date.now() + tokens.expires_in * 1000,
    };
  }

  async function fetchUser(token: string, sub: string): Promise<User> {
    const { userinfo_endpoint } = await discovery();
    const res = await network(() =>
      phone.get(userinfo_endpoint, { authorization: `Bearer ${token}` }),
    );
    if (res.status !== 200 || !isObject(res.data)) {
      throw new RemyIdError("userinfo", `userinfo answered HTTP ${res.status}`);
    }
    const info = res.data;
    if (info.sub !== sub) {
      throw new RemyIdError("userinfo", "userinfo is about someone else");
    }
    return {
      sub,
      email: text(info.email),
      emailVerified: typeof info.email_verified === "boolean" ? info.email_verified : null,
      name: text(info.name),
      picture: text(info.picture),
      locale: text(info.locale),
    };
  }

  async function refresh(): Promise<string> {
    if (!stored) {
      throw signedOut("nobody is signed in");
    }
    const session = stored;
    const tokens = await requestTokens({
      grant_type: "refresh_token",
      refresh_token: session.refresh_token,
      client_id: settings.clientId,
    });
    // Kept before anything else can fail: Remy ID has already retired the old one.
    if (tokens.refresh_token) {
      const next: Stored = { ...session, refresh_token: tokens.refresh_token };
      stored = next;
      await storage(() => phone.save(JSON.stringify(next)));
    }
    if (tokens.id_token && checkIdToken(tokens.id_token, null) !== session.sub) {
      await forget();
      throw new RemyIdError("id_token", "the refreshed id_token names someone else");
    }
    remember(tokens);
    return tokens.access_token;
  }

  async function validAccess(force = false): Promise<string> {
    await load();
    return !force && access && access.expiresAt > Date.now() + REFRESH_MARGIN_MS
      ? access.token
      : await refresh();
  }

  async function accept(tokens: Tokens, nonce: string | null): Promise<User> {
    if (!tokens.id_token) {
      throw new RemyIdError("token", "no id_token (is openid in the scopes?)");
    }
    const sub = checkIdToken(tokens.id_token, nonce);
    const person = await fetchUser(tokens.access_token, sub);
    if (tokens.refresh_token) {
      const next: Stored = {
        v: 1,
        issuer,
        client_id: settings.clientId,
        sub,
        refresh_token: tokens.refresh_token,
      };
      await storage(() => phone.save(JSON.stringify(next)));
      stored = next;
    } else {
      await forget();
    }
    loaded = true;
    remember(tokens);
    user = person;
    return person;
  }

  async function signInOnPage(options: SignInOptions): Promise<User> {
    const doc = await discovery();
    const [state, nonce, verifier] = [random(), random(), random()];
    const url = new URL(doc.authorization_endpoint);
    const query: Record<string, string | undefined> = {
      response_type: "code",
      client_id: settings.clientId,
      redirect_uri: settings.redirectUri,
      scope,
      state,
      nonce,
      code_challenge: base64Url(await sha256(verifier)),
      code_challenge_method: "S256",
      prompt: options.prompt,
      login_hint: options.loginHint,
      idp_hint: options.provider,
      resource: settings.resource,
    };
    for (const [key, value] of Object.entries(query)) {
      if (value) {
        url.searchParams.set(key, value);
      }
    }
    const back = await phone.openPage(url.href);
    const params = new URLSearchParams(back.split("#")[0]?.split("?")[1] ?? "");
    for (const key of ["code", "state", "iss", "error"]) {
      if (params.getAll(key).length > 1) {
        throw new RemyIdError("authorization", `duplicate ${key} in the redirect`);
      }
    }
    if (params.get("state") !== state) {
      throw new RemyIdError("state_mismatch", "the redirect is not from this sign-in");
    }
    const iss = params.get("iss");
    if (iss === null ? doc.sendsIss : trimSlash(iss) !== issuer) {
      throw new RemyIdError(
        "issuer_mismatch",
        `the redirect is from ${iss ?? "an unnamed issuer"}`,
      );
    }
    const error = params.get("error");
    if (error !== null) {
      throw new RemyIdError(
        error === "access_denied" ? "cancelled" : "authorization",
        params.get("error_description") ?? error,
      );
    }
    const code = params.get("code");
    if (!code) {
      throw new RemyIdError("authorization", "the redirect has no code");
    }
    const tokens = await requestTokens({
      grant_type: "authorization_code",
      code,
      redirect_uri: settings.redirectUri,
      client_id: settings.clientId,
      code_verifier: verifier,
    });
    return alone(() => accept(tokens, nonce));
  }

  /** `null`: no native button here, or Remy ID doesn't take one. */
  async function signInNatively(provider: Provider): Promise<User | null> {
    if (!phone.hasNative(provider)) {
      return null;
    }
    if (!(await discovery()).offersExchange) {
      return null;
    }
    const nonce = random();
    const credential = await phone.native(provider, hex(await sha256(nonce)));
    if (!credential) {
      return null;
    }
    const tokens = await requestTokens({
      grant_type: TOKEN_EXCHANGE,
      client_id: settings.clientId,
      nonce,
      scope,
      ...(credential.provider === "apple"
        ? {
            subject_token: credential.code,
            subject_token_type: APPLE_CODE,
            ...(credential.name ? { name: credential.name } : null),
          }
        : { subject_token: credential.idToken, subject_token_type: GOOGLE_ID_TOKEN }),
    });
    const person = await alone(() => accept(tokens, null));
    return tokens.remy_identity_created ? { ...person, isNew: true } : person;
  }

  return {
    async signIn(options: SignInOptions = {}): Promise<User> {
      if (options.via && options.via !== "auto" && options.via !== "sheet") {
        throw new RemyIdError("unsupported", `${options.via} is for desktop apps`);
      }
      if (signingIn) {
        throw new RemyIdError("unsupported", "a sign-in is already open");
      }
      signingIn = true;
      try {
        const native = options.provider ? await signInNatively(options.provider) : null;
        return native ?? (await signInOnPage(options));
      } finally {
        signingIn = false;
      }
    },
    cancelSignIn: () => phone.closePage(),
    currentUser: () =>
      alone(async () => {
        await load();
        if (user) {
          return user;
        }
        if (!stored) {
          return null;
        }
        const { sub } = stored;
        try {
          user = await fetchUser(await validAccess(), sub);
          return user;
        } catch (error) {
          if (error instanceof RemyIdError && error.code === "signed_out") {
            return null;
          }
          throw error;
        }
      }),
    accessToken: (options: AccessTokenOptions = {}) =>
      alone(() => validAccess(options.forceRefresh)),
    signOut: () =>
      alone(async (): Promise<SignOutResult> => {
        await load();
        let revoked = false;
        const token = stored?.refresh_token ?? access?.token;
        if (token) {
          try {
            const { revocation_endpoint } = await discovery();
            if (revocation_endpoint) {
              const res = await phone.postForm(revocation_endpoint, {
                token,
                token_type_hint: stored ? "refresh_token" : "access_token",
                client_id: settings.clientId,
              });
              revoked = res.status === 200;
            }
          } catch {
            // Signed out on this phone either way.
          }
        }
        await forget();
        return { revoked };
      }),
  };
}
