// /docs/try (src/pages/docs/try.md): the whole sign-in against this site, as an outside app would
// run it, with the tokens shown and decoded (plans/product.md stage 6). An island: only this runs
// in the browser.
//
// How it stays an outside app (and the unity rule meaningful, tests/unity.test.ts):
//   - Its one call into Remy ID's own API is the contract's `public.docsTry`, through the typed
//     client like every page: the issuer for this address, the public client and whether it is
//     set up (the docs-try setup item, src/lib/docs-try.ts).
//   - Everything else is OpenID Connect through a standard library (oauth4webapi), from what the
//     issuer's discovery document names: the authorization, token, userinfo, revocation and
//     end-session endpoints, and the signing keys. This file names no Remy ID path and makes no
//     request of its own.
//   - The client is what any app would get: public (PKCE, no secret), not first party (no `staff`
//     claim), with the consent screen. The tokens live in this page's memory only; the PKCE
//     verifier, state and nonce wait in sessionStorage during the round trip, then go.
//
// English, as the docs are (written for developers; plans/product.md: a translation follows).
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import {
  None,
  allowInsecureRequests,
  authorizationCodeGrantRequest,
  calculatePKCECodeChallenge,
  discoveryRequest,
  generateRandomCodeVerifier,
  generateRandomNonce,
  generateRandomState,
  getValidatedIdTokenClaims,
  processAuthorizationCodeResponse,
  processDiscoveryResponse,
  processRevocationResponse,
  processUserInfoResponse,
  revocationRequest,
  skipSubjectCheck,
  userInfoRequest,
  validateAuthResponse,
} from "oauth4webapi";
import type { Client } from "oauth4webapi";
import { useEffect, useState } from "react";
import type { DocsTry as DocsTryConfig } from "../contract/public";
import { rpc } from "../lib/rpc-client";
import { Button } from "./ui/button";

/** Where the sign-in in progress waits while the person is at Remy ID. */
const PENDING_KEY = "remy-id-docs-try";

interface Pending {
  verifier: string;
  state: string;
  nonce: string;
}

interface Result {
  idToken: string;
  /** The ID token's header, claims and the userinfo answer, as JSON text to show. */
  header: string;
  claims: string;
  userinfo: string;
  /** Who signed in: their email address from userinfo, else the ID token's `sub`. */
  who: string;
  /** "verified", or why the browser could not check the signature. */
  signature: { ok: true } | { ok: false; reason: string };
  accessToken: string;
  expiresIn: number | null;
  scope: string | null;
}

type View =
  | { kind: "loading" }
  | { kind: "unavailable"; reason: string }
  | { kind: "ready" }
  | { kind: "working"; step: string }
  | { kind: "done"; result: Result }
  | { kind: "error"; message: string };

/** The callback is handled once, even when React runs the effect twice (development). */
let callbackHandled = false;

function isPending(value: unknown): value is Pending {
  return (
    typeof value === "object" &&
    value !== null &&
    "verifier" in value &&
    typeof value.verifier === "string" &&
    "state" in value &&
    typeof value.state === "string" &&
    "nonce" in value &&
    typeof value.nonce === "string"
  );
}

/** The sign-in in progress, taken out of sessionStorage (it is used once). */
function takePending(): Pending | null {
  const raw = sessionStorage.getItem(PENDING_KEY);
  sessionStorage.removeItem(PENDING_KEY);
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPending(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Plain http only for a Remy ID on this machine (its issuer is http), as any library requires. */
function requestOptions(issuer: URL): { [allowInsecureRequests]?: boolean } {
  return issuer.protocol === "http:" ? { [allowInsecureRequests]: true } : {};
}

async function discover(config: DocsTryConfig) {
  const issuer = new URL(config.issuer);
  const response = await discoveryRequest(issuer, {
    algorithm: "oidc",
    ...requestOptions(issuer),
  });
  return processDiscoveryResponse(issuer, response);
}

/** The library's codes for an error with Remy ID's answer in it: sent back to this page, or from an endpoint. */
const OAUTH_ERROR_CODES = new Set([
  "OAUTH_AUTHORIZATION_RESPONSE_ERROR",
  "OAUTH_RESPONSE_BODY_ERROR",
]);

interface OAuthErrorInfo {
  code: string;
  error: string;
  description: string | null;
}

/** Remy ID's error code and description from an error the library raised, else null (no zod in pages). */
function oauthErrorOf(error: unknown): OAuthErrorInfo | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const code = "code" in error ? error.code : undefined;
  const name = "error" in error ? error.error : undefined;
  const description = "error_description" in error ? error.error_description : undefined;
  if (typeof code !== "string" || !OAUTH_ERROR_CODES.has(code) || typeof name !== "string") {
    return null;
  }
  return { code, error: name, description: typeof description === "string" ? description : null };
}

/** A sentence for an error an OAuth library or Remy ID gave. */
function describe(error: unknown): string {
  const oauthError = oauthErrorOf(error);
  if (oauthError) {
    const { code, error: name, description } = oauthError;
    if (code === "OAUTH_AUTHORIZATION_RESPONSE_ERROR" && name === "access_denied") {
      return "You chose not to share your details with this page, so nothing was shared. Choose Sign in to try again.";
    }
    const what =
      code === "OAUTH_AUTHORIZATION_RESPONSE_ERROR"
        ? "Remy ID ended the sign-in"
        : "Remy ID refused the request";
    return `${what}: ${name}${description ? ` (${description})` : ""}. Choose Sign in to try again.`;
  }
  return `The sign-in couldn't be completed: ${error instanceof Error ? error.message : String(error)}. Choose Sign in to try again.`;
}

/** Pretty JSON text of what the library returned, to show. */
function pretty(value: object): string {
  return JSON.stringify(value, null, 2);
}

function Json({ text }: { text: string }) {
  return (
    <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs">
      {text}
    </pre>
  );
}

export default function DocsTry() {
  const [config, setConfig] = useState<DocsTryConfig | null>(null);
  const [view, setView] = useState<View>({ kind: "loading" });

  useEffect(() => {
    let current = true;
    const update = (next: View) => {
      if (current) {
        setView(next);
      }
    };
    void (async () => {
      let found: DocsTryConfig;
      try {
        found = await rpc.public.docsTry({});
      } catch {
        update({
          kind: "unavailable",
          reason: "This page couldn't reach Remy ID. Please reload it to try again.",
        });
        return;
      }
      if (current) {
        setConfig(found);
      }
      if (!found.ready) {
        update({
          kind: "unavailable",
          reason:
            "This Remy ID hasn't set up the try-it page yet. Its staff can set it up on the admin setup page.",
        });
        return;
      }
      const here = new URL(window.location.href);
      if (!here.searchParams.has("code") && !here.searchParams.has("error")) {
        update({ kind: "ready" });
        return;
      }
      if (callbackHandled) {
        return;
      }
      callbackHandled = true;
      // The code is single use: take it out of the address bar and history first.
      window.history.replaceState(null, "", found.redirectUri);
      const pending = takePending();
      if (!pending) {
        update({
          kind: "error",
          message:
            "This sign-in has expired or was started elsewhere. Choose Sign in to start again.",
        });
        return;
      }
      try {
        update({ kind: "working", step: "Reading the issuer's discovery document" });
        const as = await discover(found);
        const client: Client = { client_id: found.clientId };
        const options = requestOptions(new URL(found.issuer));
        // Checks the state and the issuer Remy ID adds to the redirect (RFC 9207).
        const params = validateAuthResponse(as, client, here, pending.state);
        update({ kind: "working", step: "Exchanging the code at the token endpoint" });
        const response = await authorizationCodeGrantRequest(
          as,
          client,
          None(),
          params,
          found.redirectUri,
          pending.verifier,
          options,
        );
        // Checks the ID token's issuer, audience, lifetime and nonce.
        const tokens = await processAuthorizationCodeResponse(as, client, response, {
          expectedNonce: pending.nonce,
          requireIdToken: true,
        });
        const claims = getValidatedIdTokenClaims(tokens);
        const idToken = tokens.id_token ?? "";
        update({ kind: "working", step: "Checking the ID token's signature" });
        let signature: Result["signature"];
        try {
          if (!as.jwks_uri) {
            throw new Error("the discovery document names no signing keys");
          }
          await jwtVerify(idToken, createRemoteJWKSet(new URL(as.jwks_uri)), {
            issuer: as.issuer,
            audience: client.client_id,
          });
          signature = { ok: true };
        } catch (error) {
          signature = { ok: false, reason: error instanceof Error ? error.message : String(error) };
        }
        update({ kind: "working", step: "Reading the person's details at the userinfo endpoint" });
        const userinfo = await processUserInfoResponse(
          as,
          client,
          claims?.sub ?? skipSubjectCheck,
          await userInfoRequest(as, client, tokens.access_token, options),
        );
        update({
          kind: "done",
          result: {
            idToken,
            header: pretty(decodeProtectedHeader(idToken)),
            claims: pretty(claims ?? {}),
            userinfo: pretty(userinfo),
            who: userinfo.email ?? userinfo.sub,
            signature,
            accessToken: tokens.access_token,
            expiresIn: tokens.expires_in ?? null,
            scope: tokens.scope ?? null,
          },
        });
      } catch (error) {
        update({ kind: "error", message: describe(error) });
      }
    })();
    return () => {
      current = false;
    };
  }, []);

  async function signIn() {
    if (!config) {
      return;
    }
    setView({ kind: "working", step: "Reading the issuer's discovery document" });
    try {
      const as = await discover(config);
      if (!as.authorization_endpoint) {
        throw new Error("the discovery document names no authorization endpoint");
      }
      const pending: Pending = {
        verifier: generateRandomCodeVerifier(),
        state: generateRandomState(),
        nonce: generateRandomNonce(),
      };
      sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
      const url = new URL(as.authorization_endpoint);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", config.clientId);
      url.searchParams.set("redirect_uri", config.redirectUri);
      url.searchParams.set("scope", config.scopes.join(" "));
      url.searchParams.set("state", pending.state);
      url.searchParams.set("nonce", pending.nonce);
      url.searchParams.set("code_challenge", await calculatePKCECodeChallenge(pending.verifier));
      url.searchParams.set("code_challenge_method", "S256");
      window.location.assign(url.href);
    } catch (error) {
      setView({ kind: "error", message: describe(error) });
    }
  }

  /** Revokes the access token at the issuer, then forgets everything. */
  async function revokeAndForget(result: Result) {
    if (!config) {
      return;
    }
    setView({ kind: "working", step: "Revoking the access token" });
    try {
      const as = await discover(config);
      await processRevocationResponse(
        await revocationRequest(as, { client_id: config.clientId }, None(), result.accessToken, {
          ...requestOptions(new URL(config.issuer)),
          additionalParameters: { token_type_hint: "access_token" },
        }),
      );
      setView({ kind: "ready" });
    } catch (error) {
      setView({ kind: "error", message: describe(error) });
    }
  }

  /** Ends the Remy ID session too (RP-initiated logout), back to this page. */
  async function signOutEverywhere(result: Result) {
    if (!config) {
      return;
    }
    try {
      const as = await discover(config);
      if (!as.end_session_endpoint) {
        throw new Error("the discovery document names no end-session endpoint");
      }
      const url = new URL(as.end_session_endpoint);
      url.searchParams.set("client_id", config.clientId);
      url.searchParams.set("id_token_hint", result.idToken);
      url.searchParams.set("post_logout_redirect_uri", config.redirectUri);
      window.location.assign(url.href);
    } catch (error) {
      setView({ kind: "error", message: describe(error) });
    }
  }

  return (
    <section
      aria-live="polite"
      className="not-prose my-6 space-y-4 rounded-lg border border-border p-4 sm:p-5"
    >
      {view.kind === "loading" ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
      {view.kind === "unavailable" ? <p className="text-sm">{view.reason}</p> : null}
      {view.kind === "working" ? (
        <p className="text-sm text-muted-foreground">{view.step}…</p>
      ) : null}
      {view.kind === "error" ? (
        <p role="alert" className="text-sm text-red-700">
          {view.message}
        </p>
      ) : null}
      {view.kind === "ready" || view.kind === "error" ? (
        <div className="space-y-2">
          <Button onClick={() => void signIn()} disabled={!config?.ready}>
            Sign in
          </Button>
          {config ? (
            <p className="text-xs text-muted-foreground">
              Issuer <code>{config.issuer}</code> · client <code>{config.clientId}</code> · scopes{" "}
              <code>{config.scopes.join(" ")}</code>
            </p>
          ) : null}
        </div>
      ) : null}
      {view.kind === "done" ? (
        <div className="space-y-5">
          <p className="text-sm">
            You are signed in to this page as <strong>{view.result.who}</strong>. Here is what it
            received.
          </p>
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">ID token: header</h3>
            <Json text={view.result.header} />
            <h3 className="text-sm font-semibold">ID token: claims</h3>
            <Json text={view.result.claims} />
            <p className="text-xs text-muted-foreground">
              {view.result.signature.ok
                ? "Signature verified with the issuer's published signing keys. Issuer, audience, lifetime and nonce checked."
                : `Issuer, audience, lifetime and nonce checked. This browser couldn't check the signature itself (${view.result.signature.reason}).`}
            </p>
            <details>
              <summary className="cursor-pointer text-xs text-muted-foreground">
                The ID token as sent
              </summary>
              <pre className="overflow-x-auto break-all whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-3 font-mono text-xs">
                {view.result.idToken}
              </pre>
            </details>
          </div>
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">Access token</h3>
            <p className="text-xs text-muted-foreground">
              Opaque: an app sends it to the userinfo endpoint and doesn&apos;t read it.{" "}
              {view.result.expiresIn
                ? `It works for ${Math.round(view.result.expiresIn / 60)} minutes. `
                : ""}
              {view.result.scope ? `Scopes: ${view.result.scope}.` : ""}
            </p>
            <pre className="overflow-x-auto break-all whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-3 font-mono text-xs">
              {view.result.accessToken}
            </pre>
          </div>
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">Userinfo</h3>
            <Json text={view.result.userinfo} />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void revokeAndForget(view.result)}>
              Revoke the access token
            </Button>
            <Button variant="outline" onClick={() => void signOutEverywhere(view.result)}>
              Sign out of Remy ID too
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
