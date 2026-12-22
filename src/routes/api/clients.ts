// Admin-only endpoint to list, register, update, and rotate first-party OAuth 2.1 / OIDC clients.
// Supports two auth modes:
//   1. Browser admin session (`getSession()` + `ADMIN_EMAILS`).
//   2. HMAC-SHA256 signed CLI request (`x-remy-admin-ts` + `x-remy-admin-sig` signed with BETTER_AUTH_SECRET)
//      on POST for automated zero-copy-paste client registration (`bun run register:client`).
// All writes persist to D1 with the same SHA-256 base64url secret hashing used by @better-auth/oauth-provider.
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { z } from "zod";
import {
  deriveLaunchUrl,
  isAdminEmail,
  safeParseStringArray,
  type D1DatabaseLike,
  type RemyIdEnv,
} from "../../lib/admin";
import { logAudit } from "../../lib/audit";

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

const CreateClientSchema = z.object({
  clientId: z.string().min(1).optional(),
  name: z.string().min(1),
  redirectUris: z.array(z.url()).min(1),
  postLogoutRedirectUris: z.array(z.url()).optional(),
  scopes: z.array(z.string()).default(["openid", "profile", "email", "offline_access"]),
  skipConsent: z.boolean().default(true),
  rotate: z.boolean().default(false),
});

const PatchClientSchema = z.object({
  clientId: z.string().min(1),
  name: z.string().min(1).optional(),
  disabled: z.boolean().optional(),
  skipConsent: z.boolean().optional(),
  redirectUris: z.array(z.url()).min(1).optional(),
  postLogoutRedirectUris: z.array(z.url()).min(1).optional(),
  scopes: z.array(z.string()).min(1).optional(),
  rotate: z.boolean().optional(),
});

interface OAuthClientRow {
  clientId: string;
  name: string | null;
  disabled: number | boolean | null;
  skipConsent: number | boolean | null;
  redirectUris: string | null;
  postLogoutRedirectUris: string | null;
  scopes: string | null;
  createdAt: number | string | null;
  updatedAt: number | string | null;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function hashClientSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return toBase64Url(new Uint8Array(digest));
}

function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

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

async function requireBrowserAdmin(
  req: Request,
  env: RemyIdEnv,
  checkOrigin: boolean,
): Promise<{ error: Response; email: null } | { error: null; email: string }> {
  if (checkOrigin) {
    const origin = req.headers.get("origin");
    const url = new URL(req.url);
    if (origin && origin !== url.origin) {
      return { error: Response.json({ error: "Invalid origin" }, { status: 403 }), email: null };
    }
  }
  const session = getSession();
  const email = session?.user.email?.toLowerCase();
  if (!email) {
    return { error: Response.json({ error: "Sign in required" }, { status: 401 }), email: null };
  }
  if (!(await isAdminEmail(email, env))) {
    return { error: Response.json({ error: "Admin access required" }, { status: 403 }), email: null };
  }
  return { error: null, email };
}

function serializeClient(row: OAuthClientRow) {
  const redirectUris = safeParseStringArray(row.redirectUris);
  const postLogoutRedirectUris = safeParseStringArray(row.postLogoutRedirectUris);
  const scopes = safeParseStringArray(row.scopes);
  return {
    clientId: row.clientId,
    name: row.name?.trim() || row.clientId,
    disabled: Boolean(row.disabled),
    skipConsent: Boolean(row.skipConsent),
    redirectUris,
    postLogoutRedirectUris,
    scopes,
    launchUrl: deriveLaunchUrl(postLogoutRedirectUris, redirectUris),
    createdAt: row.createdAt ? Number(row.createdAt) : null,
    updatedAt: row.updatedAt ? Number(row.updatedAt) : null,
  };
}

async function upsertClient(
  db: D1DatabaseLike,
  input: z.infer<typeof CreateClientSchema>,
  actorEmail: string | null,
) {
  const {
    clientId: requestedId,
    name,
    redirectUris,
    postLogoutRedirectUris: requestedLogoutUris,
    scopes,
    skipConsent,
    rotate,
  } = input;

  const postLogoutRedirectUris =
    requestedLogoutUris && requestedLogoutUris.length > 0
      ? requestedLogoutUris
      : [...new Set(redirectUris.map((u) => `${new URL(u).origin}/`))];
  const clientId = requestedId ?? randomToken(24);
  const now = Date.now();

  const existing = await db
    .prepare("SELECT id, clientId FROM oauthClient WHERE clientId = ?")
    .bind(clientId)
    .first<{ id: string; clientId: string }>();

  if (existing && !rotate) {
    await db
      .prepare(
        "UPDATE oauthClient SET name = ?, redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?, skipConsent = ?, updatedAt = ? WHERE clientId = ?",
      )
      .bind(
        name,
        JSON.stringify(redirectUris),
        JSON.stringify(postLogoutRedirectUris),
        JSON.stringify(scopes),
        skipConsent ? 1 : 0,
        now,
        clientId,
      )
      .run();
    await logAudit(db, {
      action: "client.updated",
      actorEmail,
      target: clientId,
      detail: `Synced metadata for ${name}`,
    });
    return Response.json({
      client_id: clientId,
      client_secret: null,
      already_exists: true,
    });
  }

  const clientSecret = randomToken(32);
  const secretHash = await hashClientSecret(clientSecret);

  if (existing && rotate) {
    await db
      .prepare(
        "UPDATE oauthClient SET name = ?, clientSecret = ?, redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?, skipConsent = ?, updatedAt = ? WHERE clientId = ?",
      )
      .bind(
        name,
        secretHash,
        JSON.stringify(redirectUris),
        JSON.stringify(postLogoutRedirectUris),
        JSON.stringify(scopes),
        skipConsent ? 1 : 0,
        now,
        clientId,
      )
      .run();
    await logAudit(db, {
      action: "client.secret_rotated",
      actorEmail,
      target: clientId,
      detail: `Rotated secret for ${name}`,
    });
    return Response.json({
      client_id: clientId,
      client_secret: clientSecret,
      rotated: true,
    });
  }

  await db
    .prepare(
      `INSERT INTO oauthClient (
        id, clientId, clientSecret, disabled, skipConsent, enableEndSession,
        scopes, clientCredentialsScopes, createdAt, updatedAt, name,
        redirectUris, postLogoutRedirectUris, tokenEndpointAuthMethod, applicationType, grantTypes,
        responseTypes, requirePKCE, dpopBoundAccessTokens
      ) VALUES (?, ?, ?, 0, ?, 1, ?, '[]', ?, ?, ?, ?, ?, 'client_secret_basic', 'web', ?, '["code"]', 1, 0)`,
    )
    .bind(
      crypto.randomUUID(),
      clientId,
      secretHash,
      skipConsent ? 1 : 0,
      JSON.stringify(scopes),
      now,
      now,
      name,
      JSON.stringify(redirectUris),
      JSON.stringify(postLogoutRedirectUris),
      JSON.stringify(["authorization_code", "refresh_token"]),
    )
    .run();

  await logAudit(db, {
    action: "client.created",
    actorEmail,
    target: clientId,
    detail: `Registered ${name}`,
  });

  return Response.json(
    {
      client_id: clientId,
      client_secret: clientSecret,
    },
    { status: 201 },
  );
}

export const GET = defineHandler(async (c) => {
  const env = c.env as unknown as RemyIdEnv;
  const auth = await requireBrowserAdmin(c.req.raw, env, false);
  if (auth.error) {
    return auth.error;
  }
  const db = env.DB;
  if (!db) {
    return Response.json({ error: "Database binding unavailable" }, { status: 500 });
  }
  const res = await db
    .prepare(
      "SELECT clientId, name, disabled, skipConsent, redirectUris, postLogoutRedirectUris, scopes, createdAt, updatedAt FROM oauthClient ORDER BY name ASC, createdAt DESC",
    )
    .all<OAuthClientRow>();
  return Response.json({
    clients: (res.results ?? []).map(serializeClient),
  });
});

export const POST = defineHandler(async (c) => {
  const req = c.req.raw;
  const env = c.env as unknown as RemyIdEnv;
  const rawBody = await req.text();
  const db = env.DB;

  let actorEmail: string | null = "cli/hmac";
  const hasHmacHeaders = req.headers.has("x-remy-admin-ts") || req.headers.has("x-remy-admin-sig");
  if (hasHmacHeaders) {
    const { env: voidEnv } = await import("void/env");
    const secret = (
      (voidEnv as unknown as { BETTER_AUTH_SECRET?: string }).BETTER_AUTH_SECRET ??
      env.BETTER_AUTH_SECRET ??
      ""
    ).trim();
    const check = await verifyAdminSignature(req, rawBody, secret);
    if (!check.ok) {
      return Response.json({ error: "Invalid admin signature", reason: check.reason }, { status: 401 });
    }
  } else {
    const auth = await requireBrowserAdmin(req, env, true);
    if (auth.error) {
      return auth.error;
    }
    actorEmail = auth.email;
  }

  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = CreateClientSchema.safeParse(json);
  if (!parsed.success) {
    return Response.json({ error: "Invalid payload", issues: parsed.error.issues }, { status: 400 });
  }
  if (!db) {
    return Response.json({ error: "Database binding unavailable" }, { status: 500 });
  }

  return upsertClient(db, parsed.data, actorEmail);
});

export const PATCH = defineHandler(async (c) => {
  const req = c.req.raw;
  const env = c.env as unknown as RemyIdEnv;
  const auth = await requireBrowserAdmin(req, env, true);
  if (auth.error) {
    return auth.error;
  }
  const db = env.DB;
  if (!db) {
    return Response.json({ error: "Database binding unavailable" }, { status: 500 });
  }

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = PatchClientSchema.safeParse(json);
  if (!parsed.success) {
    return Response.json({ error: "Invalid payload", issues: parsed.error.issues }, { status: 400 });
  }

  const { clientId, name, disabled, skipConsent, redirectUris, postLogoutRedirectUris, scopes, rotate } =
    parsed.data;
  const existing = await db
    .prepare(
      "SELECT clientId, name, disabled, skipConsent, redirectUris, postLogoutRedirectUris, scopes, createdAt, updatedAt FROM oauthClient WHERE clientId = ?",
    )
    .bind(clientId)
    .first<OAuthClientRow>();

  if (!existing) {
    return Response.json({ error: `Client not found: ${clientId}` }, { status: 404 });
  }

  const nextName = name ?? (existing.name?.trim() || existing.clientId);
  const nextDisabled = disabled !== undefined ? (disabled ? 1 : 0) : existing.disabled ? 1 : 0;
  const nextSkipConsent = skipConsent !== undefined ? (skipConsent ? 1 : 0) : existing.skipConsent ? 1 : 0;
  const nextRedirectUris = redirectUris ?? safeParseStringArray(existing.redirectUris);
  const nextLogoutUris = postLogoutRedirectUris ?? safeParseStringArray(existing.postLogoutRedirectUris);
  const nextScopes = scopes ?? safeParseStringArray(existing.scopes);
  const now = Date.now();

  let newSecret: string | null = null;
  if (rotate) {
    newSecret = randomToken(32);
    const secretHash = await hashClientSecret(newSecret);
    await db
      .prepare(
        "UPDATE oauthClient SET name = ?, clientSecret = ?, disabled = ?, skipConsent = ?, redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?, updatedAt = ? WHERE clientId = ?",
      )
      .bind(
        nextName,
        secretHash,
        nextDisabled,
        nextSkipConsent,
        JSON.stringify(nextRedirectUris),
        JSON.stringify(nextLogoutUris),
        JSON.stringify(nextScopes),
        now,
        clientId,
      )
      .run();
    await logAudit(db, {
      action: "client.secret_rotated",
      actorEmail: auth.email,
      target: clientId,
      detail: `Rotated secret for ${nextName}`,
    });
  } else {
    await db
      .prepare(
        "UPDATE oauthClient SET name = ?, disabled = ?, skipConsent = ?, redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?, updatedAt = ? WHERE clientId = ?",
      )
      .bind(
        nextName,
        nextDisabled,
        nextSkipConsent,
        JSON.stringify(nextRedirectUris),
        JSON.stringify(nextLogoutUris),
        JSON.stringify(nextScopes),
        now,
        clientId,
      )
      .run();
    await logAudit(db, {
      action:
        disabled !== undefined
          ? nextDisabled
            ? "client.disabled"
            : "client.enabled"
          : "client.updated",
      actorEmail: auth.email,
      target: clientId,
      detail: `${nextName}`,
    });
  }

  return Response.json({
    client: serializeClient({
      clientId,
      name: nextName,
      disabled: nextDisabled,
      skipConsent: nextSkipConsent,
      redirectUris: JSON.stringify(nextRedirectUris),
      postLogoutRedirectUris: JSON.stringify(nextLogoutUris),
      scopes: JSON.stringify(nextScopes),
      createdAt: existing.createdAt,
      updatedAt: now,
    }),
    client_secret: newSecret,
  });
});
