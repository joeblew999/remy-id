// How the transports (/api/rpc, /api/mcp, the REST face, page loaders) turn a request into a
// credential (src/lib/access.ts). Worker-only: reads Void's per-request Better Auth session.
import type { CloudContext } from "void";
import { getAuth, getSession } from "void/auth";
import { ANONYMOUS, firstAdminEmail } from "../lib/access";
import type { Credential } from "../lib/access";
import { hasAdminSignature, verifyAdminRequest } from "../lib/admin-signature";
import type { AdminSignatureCheck } from "../lib/admin-signature";
import { cliBearerDecision } from "../lib/bearer";
import type { BearerFacts } from "../lib/bearer";
import { remyIdEnv } from "../lib/env";
import { NO_STORE_HEADERS } from "../lib/rest-admin";
import { readStringProp } from "../lib/setup-spec";
import { requestSite } from "../lib/worker-site";
import { accountAuthPort } from "./account-auth";
import type { RpcContext } from "./rpc";

/** The request's Better Auth browser session, or anonymous. */
export function sessionCredential(): Credential {
  const state = getSession();
  if (!state?.user?.id || !state.user.email || !state.session?.id) {
    return ANONYMOUS;
  }
  return {
    kind: "session",
    user: {
      id: state.user.id,
      email: state.user.email,
      name: state.user.name ?? null,
      emailVerified: Boolean(state.user.emailVerified),
    },
    sessionId: state.session.id,
  };
}

export type CallerResult =
  | { ok: true; credential: Credential; request: Request }
  | { ok: false; response: Response };

/** 401 for a signature that doesn't verify (same body as always). */
export function invalidSignatureResponse(
  reason: Extract<AdminSignatureCheck, { ok: false }>["reason"] | string,
): Response {
  return Response.json(
    { error: "Invalid admin signature", reason },
    { status: 401, headers: NO_STORE_HEADERS },
  );
}

/** 401 for a bearer token /api/rpc doesn't take (RFC 6750 invalid_token). */
export function invalidTokenResponse(description: string): Response {
  return Response.json(
    { error: "invalid_token", error_description: description },
    {
      status: 401,
      headers: {
        ...NO_STORE_HEADERS,
        "www-authenticate": `Bearer error="invalid_token", error_description="${description.replaceAll('"', "'")}"`,
      },
    },
  );
}

/** Checks an access token with Better Auth's own validator (src/lib/bearer-plugin.ts). */
export type BearerVerifier = (token: string) => Promise<BearerFacts | null>;

/**
 * A request to /api/rpc: signed by the CLI (BETTER_AUTH_SECRET over method, path and body; acts
 * as the first ADMIN_EMAILS entry; a bad signature is refused outright, for automation: the walk
 * before the command line's client exists, CI), else a person's command-line sign-in (a bearer
 * token for the target's `<worker>-cli` client, checked by `verify`; a token it doesn't take is
 * refused outright), else the browser session, else anonymous. The body is read for the signature
 * check, so `request` is then a fresh copy.
 */
export async function rpcCaller(
  req: Request,
  env: unknown,
  verify?: BearerVerifier,
): Promise<CallerResult> {
  if (!hasAdminSignature(req.headers)) {
    const bearer = /^bearer\s+(.+)$/i.exec(req.headers.get("authorization")?.trim() ?? "")?.[1];
    if (bearer?.trim() && verify) {
      const decision = cliBearerDecision(await verify(bearer.trim()), requestSite(req.url, env));
      return decision.ok
        ? { ok: true, credential: decision.credential, request: req }
        : { ok: false, response: invalidTokenResponse(decision.description) };
    }
    return { ok: true, credential: sessionCredential(), request: req };
  }
  const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
  const check = await verifyAdminRequest(
    readStringProp(env, "BETTER_AUTH_SECRET"),
    req.method,
    new URL(req.url).pathname,
    req.headers,
    body,
  );
  if (!check.ok) {
    return { ok: false, response: invalidSignatureResponse(check.reason) };
  }
  const request = new Request(req.url, {
    method: req.method,
    headers: req.headers,
    ...(body ? { body } : null),
  });
  return {
    ok: true,
    credential: { kind: "signed-cli", email: firstAdminEmail(remyIdEnv(env)) },
    request,
  };
}

/**
 * The oRPC context for a caller, the same for /api/rpc and the page loaders (src/app/page-rpc.ts).
 * `request`: the Origin check for session writes and the audit's request meta. `auth`: signs the
 * notices identity changes send apps. `account`: a session's account linking.
 */
export function rpcContext(
  c: CloudContext,
  caller: { credential: Credential; request: Request },
): RpcContext {
  const auth = getAuth(c);
  return {
    credential: caller.credential,
    env: c.env,
    request: caller.request,
    auth,
    account:
      caller.credential.kind === "session"
        ? accountAuthPort(auth, caller.request.headers)
        : undefined,
  };
}
