// Manage connected OAuth app grants for the currently signed-in user (logic in src/lib/grants.ts).
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { z } from "zod";
import { ADMIN_MESSAGES } from "../../lib/admin";
import { extractRequestMeta } from "../../lib/audit";
import { listGrants, revokeGrant } from "../../lib/grants";
import {
  dbUnavailableResponse,
  invalidJsonResponse,
  isSameOrigin,
  readJson,
  remyIdEnv,
} from "../../lib/rest-admin";

const RevokeGrantSchema = z.object({
  clientId: z.string().min(1),
});

export const GET = defineHandler(async (c) => {
  const session = getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return Response.json({ error: ADMIN_MESSAGES.signInRequired }, { status: 401 });
  }
  const db = remyIdEnv(c.env).DB;
  if (!db) {
    return Response.json({ grants: [] });
  }
  return Response.json({ grants: await listGrants(db, userId) });
});

export const DELETE = defineHandler(async (c) => {
  const req = c.req.raw;
  if (!isSameOrigin(req)) {
    return Response.json({ error: ADMIN_MESSAGES.invalidOrigin }, { status: 403 });
  }

  const session = getSession();
  const userId = session?.user?.id;
  const userEmail = session?.user?.email ?? null;
  if (!userId) {
    return Response.json({ error: ADMIN_MESSAGES.signInRequired }, { status: 401 });
  }

  const body = await readJson(req);
  if (!body.ok) {
    return invalidJsonResponse();
  }
  const parsed = RevokeGrantSchema.safeParse(body.value);
  if (!parsed.success) {
    return Response.json({ error: ADMIN_MESSAGES.invalidPayload }, { status: 400 });
  }

  const db = remyIdEnv(c.env).DB;
  if (!db) {
    return dbUnavailableResponse();
  }

  return Response.json(
    await revokeGrant(db, userId, userEmail, parsed.data.clientId, extractRequestMeta(req)),
  );
});
