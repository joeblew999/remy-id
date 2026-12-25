// A person's command-line sign-in (plans/product.md stage 8): `bun run admin login` signs in through
// Remy ID's own OpenID Connect, with the target's command-line client (`<worker>-cli`, setup item
// `cli`), as a native app does (RFC 8252):
//
//   1. a loopback listener on 127.0.0.1, on a free port (the client's redirect matches any port);
//   2. the browser opens /oauth2/authorize with PKCE (S256) and a state; the person signs in as on
//      the web (email code, Google, Apple) and confirms once;
//   3. Remy ID sends the browser back to http://127.0.0.1:<port>/callback with a code, which this
//      exchanges for an access token and a refresh token, kept in the sign-in file
//      (cli/sign-in-store.ts).
//
// No device flow: Better Auth 1.7's device authorization hands out a Better Auth session, not an
// OAuth token of this client, and its codes would bypass the staff-only gate on /oauth2/token. On a
// machine with no browser (SSH), `--no-browser` prints the address to open elsewhere and waits on
// the same loopback port (forward it: `ssh -L <port>:127.0.0.1:<port>`).
//
// No Bun-only APIs: tests drive the whole flow against a local Remy ID.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { REMY_ID_CLI_SCOPES } from "../src/lib/setup-spec";
import { requestToken } from "./sign-in-store";
import type { SignInFetch, TokenAnswer } from "./sign-in-store";

/** How long to wait for the browser by default. */
export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export interface LoginOptions {
  /** The Remy ID origin (https://remy-id.example.com, or a local dev server). */
  origin: string;
  /** The target's command-line client: cliClientId(target). */
  clientId: string;
  /** Opens (or prints) the sign-in address. */
  open: (url: string) => void | Promise<void>;
  fetch: SignInFetch;
  /** A fixed port (to forward over SSH); 0 or absent: any free one. */
  port?: number;
  timeoutMs?: number;
}

export type LoginResult = Extract<TokenAnswer, { ok: true }>;

function base64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

/** The page the browser shows after the redirect (staff tools stay English). */
function landingPage(ok: boolean, words: string): string {
  const title = ok ? "Signed in" : "Sign-in not finished";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title} · Remy ID</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.25rem">${title}</h1><p>${words}</p></body></html>`;
}

/** Escapes text for the landing page. */
function escapeHtml(text: string): string {
  return text.replaceAll(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The authorization request (RFC 6749 §4.1.1 with PKCE, RFC 7636). */
export function authorizeUrl(
  origin: string,
  clientId: string,
  redirectUri: string,
  state: string,
  challenge: string,
): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: REMY_ID_CLI_SCOPES.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return `${origin}/api/auth/oauth2/authorize?${query.toString()}`;
}

/**
 * Signs a person in with the loopback flow above and returns their tokens. Throws an Error whose
 * message says what happened (refused, timed out, state mismatch) and what to do.
 */
export async function loginWithBrowser(opts: LoginOptions): Promise<LoginResult> {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(16));

  const { promise: callback, resolve: settle } = Promise.withResolvers<
    { code: string } | { error: string }
  >();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
      return;
    }
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    let outcome: { code: string } | { error: string };
    if (url.searchParams.get("state") !== state) {
      outcome = { error: "The sign-in answer didn't match this request. Run the login again." };
    } else if (error) {
      const why = url.searchParams.get("error_description") ?? error;
      outcome = {
        error:
          error === "access_denied"
            ? `Remy ID refused the sign-in: ${why}. Only staff can sign in to the command line.`
            : `Remy ID refused the sign-in: ${why}.`,
      };
    } else if (!code) {
      outcome = { error: "The sign-in answer had no code. Run the login again." };
    } else {
      outcome = { code };
    }
    const ok = "code" in outcome;
    res
      .writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8" })
      .end(
        landingPage(
          ok,
          ok
            ? "You are signed in to the Remy ID command line. You can close this tab and go back to the terminal."
            : escapeHtml("error" in outcome ? outcome.error : ""),
        ),
      );
    settle(outcome);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    await opts.open(authorizeUrl(opts.origin, opts.clientId, redirectUri, state, challenge));
    const timeoutMs = opts.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<{ error: string }>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            error: `No sign-in came back within ${Math.round(timeoutMs / 60_000)} minutes. Run the login again.`,
          }),
        timeoutMs,
      );
    });
    const outcome = await Promise.race([callback, timedOut]);
    clearTimeout(timer);
    if ("error" in outcome) {
      throw new Error(outcome.error);
    }
    const answer = await requestToken(
      opts.origin,
      {
        grant_type: "authorization_code",
        code: outcome.code,
        redirect_uri: redirectUri,
        client_id: opts.clientId,
        code_verifier: verifier,
      },
      opts.fetch,
    );
    if (!answer.ok) {
      throw new Error(`Remy ID didn't give out tokens for the sign-in: ${answer.message}`);
    }
    return answer;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** Revokes a token at Remy ID (RFC 7009); a failure is not the person's problem, so it's ignored. */
export async function revokeToken(
  origin: string,
  clientId: string,
  token: string,
  hint: "access_token" | "refresh_token",
  fetchFn: SignInFetch,
): Promise<boolean> {
  try {
    const res = await fetchFn(`${origin}/api/auth/oauth2/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, token_type_hint: hint, client_id: clientId }).toString(),
    });
    return res.ok;
  } catch {
    return false;
  }
}
