// `bun run prove:native` — proves, against a running Remy ID, that a native app (Capacitor, iOS,
// Android, desktop) can sign in the RFC 8252 way: OAuth 2.1 authorization code + PKCE S256 as a
// public client (no secret), the system browser, and a redirect back to a private-use reverse-DNS
// scheme (deep link) or to any 127.0.0.1 port (loopback). Plan and app-side guide: plans/native-apps.md.
//
//   bun run prove:native                                      # local dev (REMY_ID_URL or --url)
//   bun run prove:native -- --url http://localhost:5174 --email admin@remy-id.test
//   bun run prove:native -- --client-id <native client>       # an existing client; registers nothing
//   bun run prove:native -- --authorize-url "<url>" --open    # be the system browser for a real app
//
// Without --client-id it registers a throwaway native client through the oRPC contract
// (clients.register, signed with BETTER_AUTH_SECRET like `bun run admin`), then disables and
// deletes it (clients.update, clients.delete). It refuses to do that on production. Everything
// else is what a native app and the system browser do: the OAuth/OIDC endpoints themselves.
// The email code comes from Void's dev inbox when the target is local, else it is asked for.
//
// --authorize-url: a native app printed (or opened) its authorize URL; this signs in for it like the
// browser would and prints the redirect Remy ID sends back. With --open the redirect goes to the
// OS (`open`), which hands the custom scheme to the app — the real deep link, minus the human.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { createRpcClient } from "../../src/lib/shared/rpc-client";
import { rpcErrorMessage } from "../../src/lib/shared/rpc-errors";
import {
  adminRpc,
  cliTarget,
  isDeployedTarget,
  readLine,
  remyIdOrigin,
  repoRoot,
  run,
  say,
  stop,
} from "./_lib";

const SCOPE = "openid profile email offline_access";
/** Private-use scheme of the throwaway client (reverse DNS, RFC 8252 §7.1). */
const PROOF_SCHEME = "net.ubuntusoftware.remyid.prove";
const SCHEME_REDIRECT = `${PROOF_SCHEME}:/oauth/callback`;
const LOOPBACK_REDIRECT = "http://127.0.0.1/callback";

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const origin = (flag("url") ?? remyIdOrigin()).replace(/\/$/, "");
const isLocal = ["localhost", "127.0.0.1"].includes(new URL(origin).hostname);
const email = (flag("email") ?? (isLocal ? "admin@remy-id.test" : "")).trim().toLowerCase();
const existingClientId = flag("client-id")?.trim();
const authorizeUrlArg = flag("authorize-url")?.trim();

const DiscoverySchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  userinfo_endpoint: z.string(),
  jwks_uri: z.string(),
  revocation_endpoint: z.string(),
  end_session_endpoint: z.string().optional(),
  code_challenge_methods_supported: z.array(z.string()),
  token_endpoint_auth_methods_supported: z.array(z.string()),
});
type Discovery = z.infer<typeof DiscoverySchema>;

const TokenSchema = z.object({
  access_token: z.string(),
  token_type: z.string(),
  expires_in: z.number(),
  refresh_token: z.string().optional(),
  id_token: z.string().optional(),
  scope: z.string().optional(),
});
type Tokens = z.infer<typeof TokenSchema>;

const ErrorBodySchema = z.object({ error: z.string(), error_description: z.string().optional() });
const RedirectBodySchema = z.object({ url: z.string() });

let failures = 0;
function check(pass: boolean, what: string, detail = ""): boolean {
  say(`${pass ? "ok  " : "FAIL"} ${what}${detail ? `  (${detail})` : ""}`);
  if (!pass) {
    failures++;
  }
  return pass;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** The system browser: a cookie jar, no automatic redirects. */
class Browser {
  private readonly cookies = new Map<string, string>();

  async send(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", origin);
    if (this.cookies.size > 0) {
      headers.set("cookie", this.cookieHeader());
    }
    const res = await fetch(new URL(url, origin), { ...init, headers, redirect: "manual" });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return res;
  }

  cookieHeader(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  postJson(path: string, body: object): Promise<Response> {
    return this.send(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
}

const INBOX_ROW =
  /(\d{6}) is your Remy ID sign-in code<\/a><\/td>\s*<td>[^<]*<\/td>\s*<td>([^<]+)<\/td>/g;

/** Newest sign-in code mailed to `to` in Void's dev inbox (rows are newest first), or null. */
async function newestInboxCode(to: string): Promise<string | null> {
  const tokenFile = join(repoRoot, ".void", "dev-trigger-token");
  if (!isLocal || !existsSync(tokenFile)) {
    return null;
  }
  const res = await fetch(`${origin}/__void/inbox`, {
    headers: { "x-void-dev-trigger": readFileSync(tokenFile, "utf8").trim() },
  });
  if (!res.ok) {
    return null;
  }
  for (const match of (await res.text()).matchAll(INBOX_ROW)) {
    if (match[2].trim().toLowerCase() === to) {
      return match[1];
    }
  }
  return null;
}

/** Email-code sign-in as /sign-in does it, carrying the signed OAuth query (`oauth_query`). */
async function signIn(browser: Browser, oauthQuery: string): Promise<Response> {
  const before = await newestInboxCode(email);
  const sent = await browser.postJson("/api/auth/email-otp/send-verification-otp", {
    email,
    type: "sign-in",
  });
  if (!sent.ok) {
    stop(`Sending the sign-in code failed: ${sent.status} ${await sent.text()}`);
  }
  let otp: string | null = null;
  const tokenFile = join(repoRoot, ".void", "dev-trigger-token");
  if (isLocal && existsSync(tokenFile)) {
    for (let i = 0; i < 40 && (!otp || otp === before); i++) {
      await Bun.sleep(250);
      otp = await newestInboxCode(email);
    }
  }
  if (!otp || otp === before) {
    otp = await readLine(`Code emailed to ${email}: `);
  }
  return browser.postJson("/api/auth/sign-in/email-otp", { email, otp, oauth_query: oauthQuery });
}

/**
 * What the system browser does with an authorize URL: follow Remy ID to /sign-in, sign in, accept
 * consent if asked, and return the URL Remy ID finally sends it to (the app's redirect URI).
 */
async function browse(browser: Browser, authorizeUrl: string): Promise<string> {
  let res = await browser.send(authorizeUrl);
  let next = res.headers.get("location") ?? "";
  for (let hop = 0; hop < 5; hop++) {
    const url = new URL(next, origin);
    if (url.origin !== origin) {
      return next;
    }
    const oauthQuery = url.search.slice(1);
    if (url.pathname === "/sign-in") {
      res = await signIn(browser, oauthQuery);
    } else if (url.pathname === "/consent") {
      res = await browser.postJson("/api/auth/oauth2/consent", {
        accept: true,
        oauth_query: oauthQuery,
      });
    } else {
      // Remy ID's own pages (an error): nothing for the app.
      return next;
    }
    if (!res.ok) {
      stop(`${url.pathname} failed: ${res.status} ${await res.text()}`);
    }
    next = RedirectBodySchema.parse(await res.json()).url;
  }
  stop(`Too many hops; last: ${next}`);
}

function authorizeUrl(
  meta: Discovery,
  clientId: string,
  params: {
    redirectUri: string;
    challenge?: string;
    method?: string;
    state: string;
    nonce?: string;
  },
): string {
  const url = new URL(meta.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: params.redirectUri,
    scope: SCOPE,
    state: params.state,
    ...(params.nonce ? { nonce: params.nonce } : null),
    ...(params.challenge
      ? { code_challenge: params.challenge, code_challenge_method: params.method ?? "S256" }
      : null),
  }).toString();
  return url.toString();
}

async function tokenRequest(
  meta: Discovery,
  form: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(meta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function errorOf(body: unknown): string {
  const parsed = ErrorBodySchema.safeParse(body);
  return parsed.success
    ? `${parsed.data.error}${parsed.data.error_description ? `: ${parsed.data.error_description}` : ""}`
    : JSON.stringify(body);
}

/** The id_token claims checked here. Remy ID puts email and name in userinfo, not the id_token. */
const IdClaimsSchema = z.object({
  iss: z.string(),
  sub: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  exp: z.number(),
  nonce: z.string().optional(),
});
type IdClaims = z.infer<typeof IdClaimsSchema>;

/** Verifies the id_token's EdDSA signature against /jwks and its iss/aud/exp/nonce claims. */
async function verifyIdToken(
  meta: Discovery,
  token: string,
  clientId: string,
  nonce: string,
): Promise<IdClaims> {
  const [h, p, s] = token.split(".");
  const header = z
    .object({ alg: z.string(), kid: z.string() })
    .parse(JSON.parse(Buffer.from(h, "base64url").toString()));
  const claims = IdClaimsSchema.parse(JSON.parse(Buffer.from(p, "base64url").toString()));
  const jwks = z
    .object({
      keys: z.array(
        z.object({
          kid: z.string(),
          kty: z.string(),
          crv: z.string().optional(),
          x: z.string().optional(),
        }),
      ),
    })
    .parse(await (await fetch(meta.jwks_uri)).json());
  const jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (header.alg !== "EdDSA" || !jwk || jwk.crv !== "Ed25519" || !jwk.x) {
    throw new Error(`unexpected alg ${header.alg} or key ${header.kid}`);
  }
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: jwk.x },
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    Buffer.from(s, "base64url"),
    new TextEncoder().encode(`${h}.${p}`),
  );
  const aud = claims.aud;
  const audOk = aud === clientId || (Array.isArray(aud) && aud.includes(clientId));
  if (!valid || claims.iss !== meta.issuer || !audOk || claims.nonce !== nonce) {
    throw new Error(`signature ${valid}, iss ${claims.iss}, aud ${JSON.stringify(aud)}`);
  }
  if (claims.exp * 1000 <= Date.now()) {
    throw new Error("expired");
  }
  return claims;
}

function callbackParams(location: string, redirectUri: string) {
  const at = location.indexOf("?");
  const base = at >= 0 ? location.slice(0, at) : location;
  return {
    base,
    sameBase: base === redirectUri,
    params: new URLSearchParams(location.slice(at + 1)),
  };
}

/** Authorize as a signed-in browser and return where Remy ID sends it. */
async function authorizeLocation(browser: Browser, url: string): Promise<string> {
  const res = await browser.send(url);
  return res.headers.get("location") ?? `(HTTP ${res.status})`;
}

/** A code for `redirectUri` from a signed-in browser (the client skips consent). */
async function freshCode(
  browser: Browser,
  meta: Discovery,
  clientId: string,
  redirectUri: string,
): Promise<{ code: string; verifier: string; nonce: string }> {
  const p = pkce();
  const nonce = randomBytes(12).toString("base64url");
  const state = randomBytes(12).toString("base64url");
  const location = await browse(
    browser,
    authorizeUrl(meta, clientId, { redirectUri, challenge: p.challenge, state, nonce }),
  );
  const { sameBase, params } = callbackParams(location, redirectUri);
  if (!sameBase || params.get("state") !== state || !params.get("code")) {
    stop(`No code for ${redirectUri}: ${location.replace(/code=[^&]+/, "code=…")}`);
  }
  return { code: params.get("code") ?? "", verifier: p.verifier, nonce };
}

async function exchange(
  meta: Discovery,
  clientId: string,
  redirectUri: string,
  got: { code: string; verifier: string },
): Promise<Tokens> {
  const res = await tokenRequest(meta, {
    grant_type: "authorization_code",
    code: got.code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: got.verifier,
  });
  if (res.status !== 200) {
    stop(`Code exchange failed: ${res.status} ${errorOf(res.body)}`);
  }
  return TokenSchema.parse(res.body);
}

async function refresh(meta: Discovery, clientId: string, refreshToken: string) {
  return tokenRequest(meta, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
  });
}

async function userinfoStatus(meta: Discovery, accessToken: string): Promise<number> {
  const res = await fetch(meta.userinfo_endpoint, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  return res.status;
}

/** --authorize-url: sign in for a URL a real app printed; print (and with --open, hand off) the redirect. */
async function actAsBrowser(url: string) {
  if (new URL(url).origin !== origin) {
    stop(`The authorize URL is not on ${origin}; pass --url ${new URL(url).origin}.`);
  }
  const location = await browse(new Browser(), url);
  say(`ok   Remy ID redirected the browser to ${location.replace(/code=[^&]+/, "code=…")}`);
  if (process.argv.includes("--open")) {
    const opened = run(["open", location]);
    check(opened.ok, "handed the redirect to the OS (open)", opened.err.trim());
  }
}

async function main() {
  if (!email) {
    stop("Pass --email <address> (the email code goes there).");
  }
  say(`→ ${origin} as ${email}`);
  if (authorizeUrlArg) {
    await actAsBrowser(authorizeUrlArg);
    return;
  }

  const meta = DiscoverySchema.parse(
    await (await fetch(`${origin}/.well-known/openid-configuration`)).json(),
  );
  say("\nDiscovery");
  check(
    meta.code_challenge_methods_supported.join(",") === "S256",
    "PKCE: S256 only",
    meta.code_challenge_methods_supported.join(","),
  );
  check(
    meta.token_endpoint_auth_methods_supported.includes("none"),
    "public clients advertised (token_endpoint_auth_methods_supported has none)",
    meta.token_endpoint_auth_methods_supported.join(","),
  );

  let clientId = existingClientId ?? "";
  const throwaway = !existingClientId;
  const admin = throwaway ? adminRpc(origin) : null;
  if (admin) {
    // Staging is where throwaway clients belong; a protected target (production) only proves an
    // existing client.
    if (isDeployedTarget(origin) && cliTarget().protected) {
      stop(
        `This registers a throwaway client; on ${cliTarget().name} (protected) pass --client-id <existing native client>.`,
      );
    }
    say("\nRegistration (oRPC clients.register)");
    clientId = `native-proof-${randomBytes(4).toString("hex")}`;
    const created = await admin.clients.register({
      clientId,
      name: "Native proof (throwaway)",
      applicationType: "native",
      redirectUris: [SCHEME_REDIRECT, LOOPBACK_REDIRECT],
    });
    check(
      created.clientSecret === null,
      "native client created without a secret",
      created.clientId,
    );
    const listed = (await admin.clients.list({ clientId })).items[0];
    check(
      listed?.applicationType === "native" && listed.launchUrl === null,
      "listed as native, with no launch URL",
      `postLogoutRedirectUris=${JSON.stringify(listed?.postLogoutRedirectUris)}`,
    );
    for (const [uri, why] of [
      ["remyproof:/oauth/callback", "single-label scheme"],
      [`${PROOF_SCHEME}://host/callback`, "scheme with a host"],
      ["https://127.0.0.1/callback", "https loopback"],
    ] as const) {
      const refused = await admin.clients
        .register({
          name: "Native proof (bad URI)",
          applicationType: "native",
          redirectUris: [uri],
        })
        .then(
          async (accepted) => {
            // Should not happen; leave nothing behind if it does.
            await admin.clients.update({ clientId: accepted.clientId, disabled: true });
            await admin.clients.delete({ clientId: accepted.clientId });
            return "accepted";
          },
          (error: unknown) => rpcErrorMessage(error),
        );
      check(refused !== "accepted", `refuses ${why}: ${uri}`, refused);
    }
    const rotate = await admin.clients.update({ clientId, rotate: true }).then(
      () => "accepted",
      (error: unknown) => rpcErrorMessage(error),
    );
    check(rotate !== "accepted", "refuses a client secret for a native client", rotate);
  }

  try {
    const browser = new Browser();
    say("\nCustom scheme (deep link) — the full flow as the app does it");
    const p = pkce();
    const state = randomBytes(12).toString("base64url");
    const nonce = randomBytes(12).toString("base64url");
    const location = await browse(
      browser,
      authorizeUrl(meta, clientId, {
        redirectUri: SCHEME_REDIRECT,
        challenge: p.challenge,
        state,
        nonce,
      }),
    );
    const cb = callbackParams(location, SCHEME_REDIRECT);
    check(cb.sameBase, "browser sent to the app's scheme", cb.base);
    check(cb.params.get("state") === state, "state comes back unchanged");
    check(
      cb.params.get("iss") === meta.issuer,
      "iss comes back (RFC 9207)",
      cb.params.get("iss") ?? "",
    );
    const code = cb.params.get("code") ?? "";
    check(code.length > 0, "authorization code in the redirect");

    const noSecretStatus = await tokenRequest(meta, {
      grant_type: "authorization_code",
      code,
      redirect_uri: SCHEME_REDIRECT,
      client_id: clientId,
      client_secret: "not-a-secret",
      code_verifier: p.verifier,
    });
    check(
      noSecretStatus.status >= 400,
      "a client secret is refused for a public client",
      errorOf(noSecretStatus.body),
    );
    const tokens = await exchange(meta, clientId, SCHEME_REDIRECT, { code, verifier: p.verifier });
    check(
      Boolean(tokens.refresh_token && tokens.id_token),
      "code + code_verifier, no secret → access, refresh and id tokens",
      `scope=${tokens.scope ?? ""} expires_in=${tokens.expires_in}`,
    );
    const verified = await verifyIdToken(meta, tokens.id_token ?? "", clientId, nonce).then(
      (claims) => `sub ${claims.sub}`,
      (error: unknown) => `FAILED ${String(error)}`,
    );
    check(
      verified.startsWith("sub "),
      "id_token verifies against /jwks (EdDSA, iss, aud, exp, nonce)",
      verified,
    );
    check(
      (await userinfoStatus(meta, tokens.access_token)) === 200,
      "userinfo with the access token",
    );

    const renewed = await refresh(meta, clientId, tokens.refresh_token ?? "");
    const next = TokenSchema.safeParse(renewed.body);
    check(
      renewed.status === 200 && next.success && next.data.refresh_token !== tokens.refresh_token,
      "refresh (no secret) works and rotates the refresh token",
    );
    const replay = await refresh(meta, clientId, tokens.refresh_token ?? "");
    check(
      replay.status === 400,
      "the old refresh token is refused after rotation",
      errorOf(replay.body),
    );
    if (next.success) {
      const family = await refresh(meta, clientId, next.data.refresh_token ?? "");
      check(
        family.status === 400,
        "replaying it revoked the whole family (reuse detection)",
        errorOf(family.body),
      );
    }

    say("\nRefused without a code");
    const noPkce = await authorizeLocation(
      browser,
      authorizeUrl(meta, clientId, { redirectUri: SCHEME_REDIRECT, state: "s1" }),
    );
    check(
      noPkce.startsWith(SCHEME_REDIRECT) &&
        !noPkce.includes("code=") &&
        noPkce.includes("error=invalid_request"),
      "no code_challenge → error to the app, no code",
      new URLSearchParams(noPkce.split("?")[1]).get("error_description") ?? noPkce,
    );
    const plain = await authorizeLocation(
      browser,
      authorizeUrl(meta, clientId, {
        redirectUri: SCHEME_REDIRECT,
        challenge: p.verifier,
        method: "plain",
        state: "s2",
      }),
    );
    check(
      !plain.includes("code="),
      "code_challenge_method=plain → refused",
      plain.replace(/\?.*/, "?…"),
    );
    for (const [uri, why] of [
      [`${PROOF_SCHEME}:/oauth/other`, "another path"],
      [`${PROOF_SCHEME}:/oauth/callback/`, "a trailing slash"],
      ["net.ubuntusoftware.evil:/oauth/callback", "another scheme"],
      ["http://localhost:51234/callback", "localhost instead of 127.0.0.1"],
      ["http://127.0.0.1:51234/other", "loopback, another path"],
    ] as const) {
      const where = await authorizeLocation(
        browser,
        authorizeUrl(meta, clientId, {
          redirectUri: uri,
          challenge: pkce().challenge,
          state: "s3",
        }),
      );
      check(
        !where.includes("code=") && !where.startsWith(uri),
        `unregistered redirect (${why}) → Remy ID error page, never the URI`,
        where.replace(/\?.*/, "?…"),
      );
    }

    say("\nRefused at the token endpoint");
    for (const [why, form] of [
      [
        "wrong code_verifier",
        (g: { code: string; verifier: string }) => ({
          code_verifier: pkce().verifier,
          code: g.code,
        }),
      ],
      ["no code_verifier", (g: { code: string }) => ({ code: g.code })],
      [
        "different redirect_uri",
        (g: { code: string; verifier: string }) => ({
          code: g.code,
          code_verifier: g.verifier,
          redirect_uri: `${PROOF_SCHEME}:/oauth/other`,
        }),
      ],
    ] as const) {
      const got = await freshCode(browser, meta, clientId, SCHEME_REDIRECT);
      const res = await tokenRequest(meta, {
        grant_type: "authorization_code",
        redirect_uri: SCHEME_REDIRECT,
        client_id: clientId,
        ...form(got),
      });
      check(res.status === 400, `${why} → 400`, errorOf(res.body));
    }

    say("\nLoopback (RFC 8252 §7.3): registered without a port, any port matches");
    const port = 49_152 + Math.floor(Math.random() * 16_000);
    const loopback = `http://127.0.0.1:${port}/callback`;
    const got = await freshCode(browser, meta, clientId, loopback);
    const loopTokens = await exchange(meta, clientId, loopback, got);
    check(Boolean(loopTokens.id_token), `code for ${loopback} exchanged`);

    say("\nSign-out: revoke the refresh token (public client, no secret)");
    const signOut = await fetch(meta.revocation_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: loopTokens.refresh_token ?? "",
        token_type_hint: "refresh_token",
        client_id: clientId,
      }),
    });
    check(signOut.status === 200, "revocation accepted", `HTTP ${signOut.status}`);
    const afterRevoke = await refresh(meta, clientId, loopTokens.refresh_token ?? "");
    check(afterRevoke.status === 400, "revoked refresh token refused", errorOf(afterRevoke.body));
    check(
      (await userinfoStatus(meta, loopTokens.access_token)) === 401,
      "its access tokens stopped working too",
    );

    say("\nAccount page (oRPC account.apps with the browser's session)");
    const account = createRpcClient(origin, {
      headers: { cookie: browser.cookieHeader(), origin },
    });
    const { apps } = await account.account.apps({});
    check(
      !apps.some((a) => a.clientId === clientId),
      "a native client is not shown as a web app to launch",
    );
  } finally {
    if (admin && !process.argv.includes("--keep")) {
      await admin.clients.update({ clientId, disabled: true });
      const removed = await admin.clients.delete({ clientId });
      say(
        `\nok   throwaway client ${clientId} disabled and deleted (${removed.refreshTokens} refresh tokens)`,
      );
    }
  }

  say(failures === 0 ? "\nAll native-app checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

await main();
