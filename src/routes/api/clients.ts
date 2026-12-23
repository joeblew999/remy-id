// Admin-only REST endpoint to list, register, update, and rotate first-party OAuth 2.1 / OIDC clients.
// Kept for other Remy apps and `bun run register:client`; the logic lives in src/lib/clients.ts and is
// shared with the oRPC `clients.*` procedures (Web /admin/clients, `bun run admin clients`, MCP).
// Supports two auth modes:
//   1. Browser admin session (`getSession()` + `ADMIN_EMAILS`).
//   2. HMAC-SHA256 signed CLI request (`x-remy-admin-ts` + `x-remy-admin-sig` signed with BETTER_AUTH_SECRET)
//      on POST for automated zero-copy-paste client registration (`bun run register:client`).
import { defineHandler } from "void";
import { RegisterClientInputSchema, UpdateClientInputSchema } from "../../contract/admin";
import { adminErrorResponse } from "../../lib/admin";
import { extractRequestMeta } from "../../lib/audit";
import { fromBase64Url, listClients, registerClient, updateClient } from "../../lib/clients";
import {
  NO_STORE_HEADERS,
  dbUnavailableResponse,
  invalidJsonResponse,
  invalidPayloadResponse,
  readJson,
  remyIdEnv,
  requireRestAdmin,
} from "../../lib/rest-admin";

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

async function verifyAdminSignature(
  req: Request,
  rawBody: string,
  secret: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tsHeader = req.headers.get("x-remy-admin-ts");
  const sigHeader = req.headers.get("x-remy-admin-sig");
  if (!tsHeader || !sigHeader) {
    return { ok: false, reason: "missing_headers" };
  }
  if (!secret) {
    return { ok: false, reason: "missing_secret" };
  }
  const ts = Number(tsHeader);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > MAX_CLOCK_SKEW_MS) {
    return { ok: false, reason: "clock_skew" };
  }
  const sigBytes = fromBase64Url(sigHeader);
  if (!sigBytes) {
    return { ok: false, reason: "bad_sig_encoding" };
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const payload = new TextEncoder().encode(`${tsHeader}.${rawBody}`);
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes, payload);
  return valid ? { ok: true } : { ok: false, reason: "signature_mismatch" };
}

export const GET = defineHandler(async (c) => {
  const env = remyIdEnv(c.env);
  const auth = await requireRestAdmin(c.req.raw, env, { checkOrigin: false });
  if (auth.error) {
    return auth.error;
  }
  if (!env.DB) {
    return dbUnavailableResponse();
  }
  return Response.json(await listClients(env.DB), { headers: NO_STORE_HEADERS });
});

export const POST = defineHandler(async (c) => {
  const req = c.req.raw;
  const env = remyIdEnv(c.env);
  const meta = extractRequestMeta(req);
  const rawBody = await req.text();

  let actorEmail: string | null = "cli/hmac";
  const hasHmacHeaders = req.headers.has("x-remy-admin-ts") || req.headers.has("x-remy-admin-sig");
  if (hasHmacHeaders) {
    const secret = (env.BETTER_AUTH_SECRET ?? "").trim();
    const check = await verifyAdminSignature(req, rawBody, secret);
    if (!check.ok) {
      return Response.json(
        { error: "Invalid admin signature", reason: check.reason },
        { status: 401 },
      );
    }
  } else {
    const auth = await requireRestAdmin(req, env, { checkOrigin: true });
    if (auth.error) {
      return auth.error;
    }
    actorEmail = auth.email;
  }

  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return invalidJsonResponse();
  }
  const parsed = RegisterClientInputSchema.safeParse(json);
  if (!parsed.success) {
    return invalidPayloadResponse(parsed.error.issues);
  }
  if (!env.DB) {
    return dbUnavailableResponse();
  }

  try {
    const result = await registerClient(env.DB, parsed.data, actorEmail, meta);
    // Historical snake_case response shape (plans/alignment.md M4) — other Remy apps depend on it.
    if (result.outcome === "updated") {
      return Response.json({
        client_id: result.clientId,
        client_secret: null,
        already_exists: true,
      });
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
  } catch (error) {
    return adminErrorResponse(error);
  }
});

export const PATCH = defineHandler(async (c) => {
  const req = c.req.raw;
  const env = remyIdEnv(c.env);
  const meta = extractRequestMeta(req);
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
  const parsed = UpdateClientInputSchema.safeParse(body.value);
  if (!parsed.success) {
    return invalidPayloadResponse(parsed.error.issues);
  }

  try {
    const result = await updateClient(env.DB, parsed.data, auth.email, meta);
    return Response.json(
      { client: result.client, client_secret: result.clientSecret },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    return adminErrorResponse(error);
  }
});
