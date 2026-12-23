// How the transports (/api/rpc, /api/mcp, the REST face) turn a request into a credential
// (src/lib/access.ts). Worker-only: reads Void's per-request Better Auth session.
import { getSession } from "void/auth";
import { ANONYMOUS, firstAdminEmail } from "../lib/access";
import type { Credential } from "../lib/access";
import { hasAdminSignature, verifyAdminRequest } from "../lib/admin-signature";
import type { AdminSignatureCheck } from "../lib/admin-signature";
import { remyIdEnv } from "../lib/env";
import { NO_STORE_HEADERS } from "../lib/rest-admin";
import { readStringProp } from "../lib/setup-spec";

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

/**
 * A request to /api/rpc: signed by the CLI (BETTER_AUTH_SECRET over method, path and body; acts
 * as the first ADMIN_EMAILS entry; a bad signature is refused outright), else the browser
 * session, else anonymous. The body is read for the check, so `request` is a fresh copy.
 */
export async function rpcCaller(req: Request, env: unknown): Promise<CallerResult> {
  if (!hasAdminSignature(req.headers)) {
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
