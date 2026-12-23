// The REST face (plans/scopes.md): the legacy routes in src/lib/rest-face-spec.ts, served by calling
// the oRPC router in-process, so they get the same access rules, logic and audit as /api/rpc and
// keep the request and response shapes other Remy apps were built against. Each route file is:
//   export const { GET, POST, PATCH } = restFace("/api/clients");
//
// One request: the caller (the legacy `${ts}.${body}` HMAC on POST /api/clients only, else the
// browser session, else anonymous) → its access is checked first, so "sign in" still comes before
// "bad input" → the query or JSON body is read as before (400 `{ error, issues }`) → the procedure
// runs → today's response shape. Errors answer `{ error: message }` with the procedure's status.
// Every entry but POST /api/clients carries `Deprecation: true` and logs one `legacy_rest` line.
import { COMMON_ERROR_STATUSES, createRouterClient } from "@orpc/server";
import type { RouterClient } from "@orpc/server";
import { defineHandler } from "void";
import { z } from "zod";
import {
  AuditCategorySchema,
  AuditOutcomeSchema,
  AuditPruneRestSchema,
  KeyActionRestSchema,
  RegisterClientInputSchema,
  RevokeSessionsInputSchema,
  UpdateClientInputSchema,
} from "../contract/admin";
import type { RegisterClientResult } from "../contract/admin";
import type { Credential } from "../lib/access";
import { ADMIN_MESSAGES } from "../lib/admin";
import { hasAdminSignature, verifyLegacyBodySignature } from "../lib/admin-signature";
import { LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT } from "../lib/admin-catalog";
import { procedureAccess } from "../lib/capability-access";
import { REST_FACE, isExternal, restDoor } from "../lib/rest-face-spec";
import type { RestFaceDoor, RestFacePath, RestFaceRpc } from "../lib/rest-face-spec";
import { NO_STORE_HEADERS } from "../lib/rest-admin";
import { readStringProp } from "../lib/setup-spec";
import { invalidSignatureResponse, sessionCredential } from "./callers";
import { router } from "./router";
import { grantAccess } from "./rpc";
import type { RpcContext } from "./rpc";

type Client = RouterClient<typeof router>;

interface Answer {
  status?: number;
  body: unknown;
}

/** The procedure a request resolved to, ready to run with the caller's client. */
interface Call {
  rpc: RestFaceRpc;
  run: (client: Client) => Promise<Answer>;
}

type Read = { ok: true; call: Call } | { ok: false; response: Response };

/** Reads one request on a door (method + path) into its procedure call, or a 400 to send. */
type Door = (request: Request) => Promise<Read>;

const DEPRECATION_HEADERS = {
  deprecation: "true",
  link: '</api/rpc>; rel="successor-version"',
} as const;

function ready<T>(rpc: RestFaceRpc, run: (client: Client) => Promise<T>): Read {
  return { ok: true, call: { rpc, run: async (client) => ({ body: await run(client) }) } };
}

function badRequest(body: { error: string; issues?: ReadonlyArray<z.core.$ZodIssue> }): Read {
  return { ok: false, response: Response.json(body, { status: 400 }) };
}

/** The JSON body checked against the route's historical schema (400s as they always were). */
function withBody<S extends z.ZodType>(
  schema: S,
  next: (input: z.output<S>) => Call,
  options: { issues: boolean } = { issues: true },
): Door {
  return async (request) => {
    let json: unknown;
    try {
      json = JSON.parse(await request.text());
    } catch {
      return badRequest({ error: ADMIN_MESSAGES.invalidJson });
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      return badRequest(
        options.issues
          ? { error: ADMIN_MESSAGES.invalidPayload, issues: parsed.error.issues }
          : { error: ADMIN_MESSAGES.invalidPayload },
      );
    }
    return { ok: true, call: next(parsed.data) };
  };
}

function query(request: Request): URLSearchParams {
  return new URL(request.url).searchParams;
}

/** GET /api/users always read `limit` as Number(…) || 100, kept between 1 and the list maximum. */
function usersLimit(raw: string | null): number {
  const n = Math.floor(Number(raw ?? LIST_DEFAULT_LIMIT) || LIST_DEFAULT_LIMIT);
  return Math.min(Math.max(1, n), LIST_MAX_LIMIT);
}

/** GET /api/audit ignored a non-number `limit` (the default) and kept a number in range. */
function auditLimit(raw: string | null): number | undefined {
  const n = Number(raw ?? LIST_DEFAULT_LIMIT);
  return Number.isFinite(n) ? Math.min(Math.max(1, Math.floor(n)), LIST_MAX_LIMIT) : undefined;
}

/** POST /api/clients' historical snake_case answer (plans/alignment.md M4): other apps read it. */
function registerAnswer(result: RegisterClientResult): Answer {
  if (result.outcome === "updated") {
    return { body: { client_id: result.clientId, client_secret: null, already_exists: true } };
  }
  if (result.outcome === "rotated") {
    return {
      body: { client_id: result.clientId, client_secret: result.clientSecret, rotated: true },
    };
  }
  return { status: 201, body: { client_id: result.clientId, client_secret: result.clientSecret } };
}

const UserActionSchema = RevokeSessionsInputSchema.extend({ action: z.literal("revoke_sessions") });
const RevokeGrantSchema = z.object({ clientId: z.string().min(1) });

const DOORS = {
  "POST /api/clients": withBody(RegisterClientInputSchema, (input) => ({
    rpc: "clients.register",
    run: async (client) => registerAnswer(await client.clients.register(input)),
  })),
  "GET /api/clients": async () => ready("clients.list", (client) => client.clients.list({})),
  "PATCH /api/clients": withBody(UpdateClientInputSchema, (input) => ({
    rpc: "clients.update",
    run: async (client) => {
      const result = await client.clients.update(input);
      return { body: { client: result.client, client_secret: result.clientSecret } };
    },
  })),
  "GET /api/users": async (request) => {
    const params = query(request);
    return ready("users.list", (client) =>
      client.users.list({
        search: params.get("q") ?? undefined,
        limit: usersLimit(params.get("limit")),
      }),
    );
  },
  "POST /api/users": withBody(UserActionSchema, (input) => ({
    rpc: "users.revokeSessions",
    run: async (client) => ({ body: await client.users.revokeSessions({ userId: input.userId }) }),
  })),
  "GET /api/audit": async (request) => {
    const params = query(request);
    const category = AuditCategorySchema.safeParse(params.get("category"));
    const outcome = AuditOutcomeSchema.safeParse(params.get("outcome"));
    return ready("audit.list", (client) =>
      client.audit.list({
        category: category.success ? category.data : undefined,
        outcome: outcome.success ? outcome.data : undefined,
        search: params.get("q") ?? undefined,
        limit: auditLimit(params.get("limit")),
      }),
    );
  },
  "POST /api/audit": withBody(AuditPruneRestSchema, (input) => ({
    rpc: "audit.prune",
    run: async (client) => ({ body: await client.audit.prune({ days: input.days }) }),
  })),
  "GET /api/keys": async () => ready("keys.list", (client) => client.keys.list({})),
  "POST /api/keys": withBody(KeyActionRestSchema, (input) =>
    input.action === "retire"
      ? {
          rpc: "keys.retire",
          run: async (client) => ({ body: await client.keys.retire({ keyId: input.keyId }) }),
        }
      : { rpc: "keys.prune", run: async (client) => ({ body: await client.keys.prune({}) }) },
  ),
  "GET /api/apps": async () => ready("account.apps", (client) => client.account.apps({})),
  "GET /api/grants": async () =>
    ready("account.grants.list", (client) => client.account.grants.list({})),
  "DELETE /api/grants": withBody(
    RevokeGrantSchema,
    (input) => ({
      rpc: "account.grants.revoke",
      run: async (client) => ({
        body: await client.account.grants.revoke({ clientId: input.clientId }),
      }),
    }),
    // This route never listed the issues.
    { issues: false },
  ),
  "GET /api/me": async () => ready("account.me", (client) => client.account.me({})),
  "GET /api/config": async () => ready("public.config", (client) => client.public.config({})),
} satisfies Record<RestFaceDoor, Door>;

function isDoor(key: string): key is RestFaceDoor {
  return Object.hasOwn(DOORS, key);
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

/** The legacy HMAC on POST /api/clients (it reads the body, so `request` is a fresh copy), else the session. */
async function callerOf(door: RestFaceDoor, req: Request, env: unknown): Promise<Caller> {
  if (door !== "POST /api/clients" || !hasAdminSignature(req.headers)) {
    return { ok: true, credential: sessionCredential(), request: req };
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
  return {
    ok: true,
    credential: { kind: "legacy-hmac" },
    request: new Request(req.url, { method: req.method, headers: req.headers, body: raw }),
  };
}

async function answer(
  door: RestFaceDoor,
  req: Request,
  env: unknown,
): Promise<{ response: Response; rpc: RestFaceRpc | null; caller: string }> {
  const caller = await callerOf(door, req, env);
  if (!caller.ok) {
    return { response: caller.response, rpc: null, caller: "invalid-signature" };
  }
  const context: RpcContext = { credential: caller.credential, env, request: caller.request };
  const kind = caller.credential.kind;
  try {
    // Who-are-you first, as the hand-written routes did (several entries may share a door).
    for (const entry of REST_FACE.filter((e) => restDoor(e) === door)) {
      await grantAccess(context, procedureAccess(entry.rpc).rule);
    }
    const read = await DOORS[door](caller.request);
    if (!read.ok) {
      return { response: read.response, rpc: null, caller: kind };
    }
    const client: Client = createRouterClient(router, { context });
    const result = await read.call.run(client);
    return {
      response: Response.json(result.body, { status: result.status ?? 200 }),
      rpc: read.call.rpc,
      caller: kind,
    };
  } catch (error) {
    return { response: errorResponse(error), rpc: null, caller: kind };
  }
}

/** One request on a legacy path (exported for tests/rest-face.test.ts; routes use restFace). */
export async function serveRest(path: RestFacePath, req: Request, env: unknown): Promise<Response> {
  const door = `${req.method} ${path}`;
  if (!isDoor(door)) {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: NO_STORE_HEADERS },
    );
  }
  const external = REST_FACE.some((e) => restDoor(e) === door && isExternal(e));
  const { response, rpc, caller } = await answer(door, req, env);
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(NO_STORE_HEADERS)) {
    headers.set(name, value);
  }
  if (!external) {
    for (const [name, value] of Object.entries(DEPRECATION_HEADERS)) {
      headers.set(name, value);
    }
    // Step 12 deletes the entries nobody has called for 14 days: this line is how we know.
    // oxlint-disable-next-line no-console
    console.log(
      "remy-id: legacy_rest",
      JSON.stringify({ door, rpc, caller, status: response.status }),
    );
  }
  return new Response(response.body, { status: response.status, headers });
}

/** The handlers for one legacy path; its route file exports the methods REST_FACE lists for it. */
export function restFace(path: RestFacePath) {
  const handler = defineHandler(async (c) => serveRest(path, c.req.raw, c.env));
  return { GET: handler, POST: handler, PATCH: handler, DELETE: handler };
}
