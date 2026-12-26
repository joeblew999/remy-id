// The REST face (plans/scopes.md): POST /api/clients, the one legacy route other Remy apps' setup
// scripts still call (src/lib/rest-face-spec.ts). It is served by calling the oRPC router in-process,
// so it gets the same access rule, logic and audit as /api/rpc `clients.register`, and keeps the
// request and response shapes those scripts were built against. Its route file is:
//   export const { POST } = restFace("/api/clients");
//
// One request: the caller (the legacy `${ts}.${body}` HMAC, else a registration credential in
// `Authorization: Bearer remyid_reg_…`, else the browser session, else anonymous) → its access is
// checked first, so "sign in" still comes before "bad input" → the JSON body is read as before
// (400 `{ error, issues }`) → the procedure runs → the historical snake_case answer. Errors answer
// `{ error: message }` with the procedure's status. Never cached.
//
// A registration credential (src/lib/registration-credentials.ts) is staff's answer to "an app's
// setup script holds BETTER_AUTH_SECRET": it registers or updates its one client and nothing else.
// The HMAC still works for the apps that haven't moved (plans/product.md stage 7 plans its
// retirement); each use is logged as `rest.legacy_hmac`, so staff can see when none is left.
import { COMMON_ERROR_STATUSES, createRouterClient } from "@orpc/server";
import { defineHandler } from "void";
import { RegisterClientInputSchema } from "../contract/admin";
import type { RegisterClientInput, RegisterClientResult } from "../contract/admin";
import { ANONYMOUS } from "../lib/auth/access";
import type { Credential } from "../lib/auth/access";
import { ADMIN_MESSAGES } from "../lib/admin/admin";
import { hasAdminSignature, verifyLegacyBodySignature } from "../lib/admin/admin-signature";
import { procedureAccess } from "../lib/admin/capability-access";
import { REST_FACE, restDoor } from "../lib/admin/rest-face-spec";
import type { RestFacePath } from "../lib/admin/rest-face-spec";
import { logEvent } from "../lib/shared/log";
import { verifyRegistrationToken } from "../lib/admin/registration-credentials";
import { NO_STORE_HEADERS } from "../lib/admin/rest-admin";
import { readStringProp } from "../lib/setup/setup-spec";
import { invalidSignatureResponse } from "./callers";
import { router } from "./router";
import { grantAccess } from "./rpc";
import type { RpcContext } from "./rpc";

/** POST /api/clients' historical snake_case answer (plans/alignment.md M4): other apps read it. */
function registerAnswer(result: RegisterClientResult): Response {
  if (result.outcome === "updated") {
    return Response.json({ client_id: result.clientId, client_secret: null, already_exists: true });
  }
  if (result.outcome === "rotated") {
    return Response.json({
      client_id: result.clientId,
      client_secret: result.clientSecret,
      rotated: true,
    });
  }
  return Response.json(
    { client_id: result.clientId, client_secret: result.clientSecret },
    { status: 201 },
  );
}

type Body = { ok: true; input: RegisterClientInput } | { ok: false; response: Response };

/** The JSON body checked against the route's historical schema (400s as they always were). */
async function readBody(request: Request): Promise<Body> {
  let json: unknown;
  try {
    json = JSON.parse(await request.text());
  } catch {
    return {
      ok: false,
      response: Response.json({ error: ADMIN_MESSAGES.invalidJson }, { status: 400 }),
    };
  }
  const parsed = RegisterClientInputSchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      response: Response.json(
        { error: ADMIN_MESSAGES.invalidPayload, issues: parsed.error.issues },
        { status: 400 },
      ),
    };
  }
  return { ok: true, input: parsed.data };
}

const STATUS_BY_CODE: Readonly<Record<string, number>> = COMMON_ERROR_STATUSES;

/** `{ error }` with the procedure's status for an oRPC refusal or domain error; rethrows the rest. */
function errorResponse(error: unknown): Response {
  if (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "ORPCError" &&
    "code" in error &&
    typeof error.code === "string" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    const status = Object.hasOwn(STATUS_BY_CODE, error.code) ? STATUS_BY_CODE[error.code] : 500;
    return Response.json({ error: error.message }, { status });
  }
  throw error;
}

type Caller =
  | { ok: true; credential: Credential; request: Request }
  | { ok: false; response: Response };

/** The bearer value of `Authorization: Bearer …`, or null when the header is absent or another kind. */
function bearerOf(headers: Headers): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

/** 401 for a registration credential that is unknown, malformed or revoked. */
function invalidCredentialResponse(): Response {
  return Response.json(
    {
      error: "Invalid registration credential",
      reason:
        "The credential is unknown or has been revoked. Ask the staff of this Remy ID for a new one.",
    },
    {
      status: 401,
      headers: { "www-authenticate": 'Bearer error="invalid_token"', ...NO_STORE_HEADERS },
    },
  );
}

/**
 * The legacy HMAC (it reads the body, so `request` is a fresh copy), else a registration
 * credential, else the session.
 */
async function callerOf(req: Request, env: unknown): Promise<Caller> {
  if (!hasAdminSignature(req.headers)) {
    const bearer = bearerOf(req.headers);
    if (bearer === null) {
      return { ok: true, credential: ANONYMOUS, request: req };
    }
    const grant = await verifyRegistrationToken(bearer);
    if (!grant) {
      logEvent("rest.registration", { outcome: "failed", code: "invalid_credential" });
      return { ok: false, response: invalidCredentialResponse() };
    }
    return { ok: true, credential: { kind: "registration", ...grant }, request: req };
  }
  const raw = await req.text();
  const check = await verifyLegacyBodySignature(
    readStringProp(env, "BETTER_AUTH_SECRET"),
    req.headers,
    raw,
  );
  if (!check.ok) {
    return { ok: false, response: invalidSignatureResponse(check.reason) };
  }
  // Counted, so staff know when the last app has moved to a registration credential.
  logEvent("rest.legacy_hmac", { outcome: "ok" });
  return {
    ok: true,
    credential: { kind: "legacy-hmac" },
    request: new Request(req.url, { method: req.method, headers: req.headers, body: raw }),
  };
}

async function register(req: Request, env: unknown, rpc: string): Promise<Response> {
  const caller = await callerOf(req, env);
  if (!caller.ok) {
    return caller.response;
  }
  const context: RpcContext = { credential: caller.credential, env, request: caller.request };
  try {
    // Who-are-you first, as the hand-written route did.
    await grantAccess(context, procedureAccess(rpc).rule);
    const body = await readBody(caller.request);
    if (!body.ok) {
      return body.response;
    }
    const client = createRouterClient(router, { context });
    return registerAnswer(await client.clients.register(body.input));
  } catch (error) {
    return errorResponse(error);
  }
}

/** One request on the legacy path (exported for the tests; the route uses restFace). */
export async function serveRest(path: RestFacePath, req: Request, env: unknown): Promise<Response> {
  const door = `${req.method} ${path}`;
  const entry = REST_FACE.find((e) => restDoor(e) === door);
  const response = entry
    ? await register(req, env, entry.rpc)
    : Response.json({ error: "Method not allowed" }, { status: 405 });
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(NO_STORE_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, headers });
}

/** The handlers for the legacy path; its route file exports the methods REST_FACE lists for it. */
export function restFace(path: RestFacePath) {
  const handler = defineHandler(async (c) => serveRest(path, c.req.raw, c.env));
  return { POST: handler };
}
