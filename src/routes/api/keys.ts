// Admin-only JWKS signing key lifecycle REST endpoint (metadata only — privateKey is never returned).
// Logic lives in src/lib/keys.ts, shared with the oRPC `keys.*` procedures.
import { defineHandler } from "void";
import { KeyActionRestSchema } from "../../contract/admin";
import { adminErrorResponse } from "../../lib/admin";
import { extractRequestMeta } from "../../lib/audit";
import { listKeys, pruneKeys, retireKey } from "../../lib/keys";
import {
  dbUnavailableResponse,
  invalidJsonResponse,
  invalidPayloadResponse,
  readJson,
  remyIdEnv,
  requireRestAdmin,
} from "../../lib/rest-admin";

export const GET = defineHandler(async (c) => {
  const env = remyIdEnv(c.env);
  const auth = await requireRestAdmin(c.req.raw, env, { checkOrigin: false });
  if (auth.error) {
    return auth.error;
  }
  if (!env.DB) {
    return dbUnavailableResponse();
  }
  return Response.json(await listKeys(env.DB));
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
  const parsed = KeyActionRestSchema.safeParse(body.value);
  if (!parsed.success) {
    return invalidPayloadResponse(parsed.error.issues);
  }
  const meta = extractRequestMeta(req);
  try {
    const result =
      parsed.data.action === "retire"
        ? await retireKey(env.DB, parsed.data.keyId, auth.email, meta)
        : await pruneKeys(env.DB, auth.email, meta);
    return Response.json(result);
  } catch (error) {
    // Unknown key → 404, already retiring/expired → 400 (src/lib/keys.ts, plans/alignment.md D4).
    return adminErrorResponse(error);
  }
});
