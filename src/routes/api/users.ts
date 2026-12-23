// Admin-only Users & Sessions REST endpoint: search users, inspect active sessions, revoke all sessions.
// Logic lives in src/lib/users.ts, shared with the oRPC `users.*` procedures.
import { defineHandler } from "void";
import { z } from "zod";
import { RevokeSessionsInputSchema } from "../../contract/admin";
import { adminErrorResponse } from "../../lib/admin";
import { extractRequestMeta } from "../../lib/audit";
import {
  NO_STORE_HEADERS,
  dbUnavailableResponse,
  invalidJsonResponse,
  invalidPayloadResponse,
  readJson,
  remyIdEnv,
  requireRestAdmin,
} from "../../lib/rest-admin";
import { listUsers, revokeUserSessions } from "../../lib/users";

/** Legacy REST body: `{ action: "revoke_sessions", userId }`. */
const UserActionSchema = RevokeSessionsInputSchema.extend({ action: z.literal("revoke_sessions") });

export const GET = defineHandler(async (c) => {
  const env = remyIdEnv(c.env);
  const auth = await requireRestAdmin(c.req.raw, env, { checkOrigin: false });
  if (auth.error) {
    return auth.error;
  }
  if (!env.DB) {
    return dbUnavailableResponse();
  }
  const params = new URL(c.req.raw.url).searchParams;
  const data = await listUsers(env.DB, env, {
    search: params.get("q"),
    limit: Number(params.get("limit") ?? "100"),
  });
  return Response.json(data, { headers: NO_STORE_HEADERS });
});

export const POST = defineHandler(async (c) => {
  const req = c.req.raw;
  const env = remyIdEnv(c.env);
  const auth = await requireRestAdmin(req, env, { checkOrigin: true });
  if (auth.error) {
    return auth.error;
  }
  if (!env.DB) {
    return dbUnavailableResponse();
  }
  const body = await readJson(req);
  if (!body.ok) {
    return invalidJsonResponse();
  }
  const parsed = UserActionSchema.safeParse(body.value);
  if (!parsed.success) {
    return invalidPayloadResponse(parsed.error.issues);
  }
  try {
    const result = await revokeUserSessions(
      env.DB,
      parsed.data.userId,
      auth.email,
      extractRequestMeta(req),
    );
    return Response.json(result, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return adminErrorResponse(error);
  }
});
