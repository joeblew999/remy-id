// Admin-only endpoint to list, register, update, and rotate first-party OAuth 2.1 / OIDC clients.
// Supports two auth modes:
//   1. Browser admin session (`getSession()` + `ADMIN_EMAILS`).
//   2. HMAC-SHA256 signed CLI request (`x-remy-admin-ts` + `x-remy-admin-sig` signed with BETTER_AUTH_SECRET)
//      on POST for automated zero-copy-paste client registration (`bun run register:client`).
// Supports web (confidential), native (public PKCE, RFC 8252 reverse-DNS redirects), and
// service (narrow client_credentials M2M) clients, plus per-client staffOnly gating.
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { z } from "zod";
import {
  deriveLaunchUrl,
  isAdminEmail,
  safeParseStringArray,
  validateClientCredentialsScopes,
  validateRedirectUri,
} from "../../lib/admin";
import type { AppClientType, D1DatabaseLike, RemyIdEnv } from "../../lib/admin";
import { extractRequestMeta, logAudit } from "../../lib/audit";
import type { RequestMeta } from "../../lib/audit";
import { getClientPolicyMap, isClientStaffOnly, setClientStaffOnly } from "../../lib/policy";

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const AppClientTypeSchema = z.enum(["web", "native", "service"]);

const CreateClientSchema = z.object({
  clientId: z.string().min(1).optional(),
  name: z.string().min(1),
  applicationType: AppClientTypeSchema.default("web"),
  redirectUris: z.array(z.string().min(1)).default([]),
  postLogoutRedirectUris: z.array(z.string().min(1)).optional(),
  scopes: z.array(z.string()).default(["openid", "profile", "email", "offline_access"]),
  clientCredentialsScopes: z.array(z.string()).default([]),
  skipConsent: z.boolean().default(true),
  staffOnly: z.boolean().default(false),
  rotate: z.boolean().default(false),
});

const PatchClientSchema = z.object({
  clientId: z.string().min(1),
  name: z.string().min(1).optional(),
  disabled: z.boolean().optional(),
  skipConsent: z.boolean().optional(),
  staffOnly: z.boolean().optional(),
  redirectUris: z.array(z.string().min(1)).optional(),
  postLogoutRedirectUris: z.array(z.string().min(1)).optional(),
  scopes: z.array(z.string()).min(1).optional(),
  clientCredentialsScopes: z.array(z.string()).optional(),
  rotate: z.boolean().optional(),
});

interface OAuthClientRow {
  clientId: string;
  name: string | null;
  disabled: number | boolean | null;
  skipConsent: number | boolean | null;
  applicationType: string | null;
  grantTypes: string | null;
  redirectUris: string | null;
  postLogoutRedirectUris: string | null;
  scopes: string | null;
  clientCredentialsScopes: string | null;
  createdAt: number | string | null;
  updatedAt: number | string | null;
}

function normalizeClientType(
  raw: string | null | undefined,
  grantTypes: Array<string>,
): AppClientType {
  if (raw === "native") {
    return "native";
  }
  if (raw === "service" || (grantTypes.length === 1 && grantTypes[0] === "client_credentials")) {
    return "service";
  }
  return "web";
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const padded = value
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(value.length / 4) * 4, "=");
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
    return {
      error: Response.json({ error: "Admin access required" }, { status: 403 }),
      email: null,
    };
  }
  return { error: null, email };
}

function validateUriList(
  uris: Array<string>,
  applicationType: AppClientType,
): { ok: true; uris: Array<string> } | { ok: false; reason: string } {
  const validated: Array<string> = [];
  for (const raw of uris) {
    const check = validateRedirectUri(raw, applicationType);
    if (!check.ok) {
      return check;
    }
    validated.push(check.uri);
  }
  return { ok: true, uris: [...new Set(validated)] };
}

function defaultPostLogoutUris(redirectUris: Array<string>): Array<string> {
  const origins: Array<string> = [];
  for (const uri of redirectUris) {
    try {
      const parsed = new URL(uri);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        origins.push(`${parsed.origin}/`);
      }
    } catch {
      // Skip non-URL values.
    }
  }
  return [...new Set(origins)];
}

function serializeClient(row: OAuthClientRow, staffOnly: boolean) {
  const redirectUris = safeParseStringArray(row.redirectUris);
  const postLogoutRedirectUris = safeParseStringArray(row.postLogoutRedirectUris);
  const scopes = safeParseStringArray(row.scopes);
  const grantTypes = safeParseStringArray(row.grantTypes);
  const clientCredentialsScopes = safeParseStringArray(row.clientCredentialsScopes);
  const applicationType = normalizeClientType(row.applicationType, grantTypes);
  return {
    clientId: row.clientId,
    name: row.name?.trim() || row.clientId,
    applicationType,
    disabled: Boolean(row.disabled),
    skipConsent: Boolean(row.skipConsent),
    staffOnly: applicationType === "service" ? false : staffOnly,
    redirectUris,
    postLogoutRedirectUris,
    scopes,
    clientCredentialsScopes,
    grantTypes,
    launchUrl:
      applicationType === "service" ? null : deriveLaunchUrl(postLogoutRedirectUris, redirectUris),
    createdAt: row.createdAt ? Number(row.createdAt) : null,
    updatedAt: row.updatedAt ? Number(row.updatedAt) : null,
  };
}

async function upsertClient(
  db: D1DatabaseLike,
  input: z.infer<typeof CreateClientSchema>,
  actorEmail: string | null,
  meta: RequestMeta,
) {
  const {
    clientId: requestedId,
    name,
    applicationType,
    redirectUris: rawRedirectUris,
    postLogoutRedirectUris: requestedLogoutUris,
    scopes: requestedScopes,
    clientCredentialsScopes: rawM2mScopes,
    skipConsent,
    staffOnly,
    rotate,
  } = input;

  let redirectUris: Array<string> = [];
  let postLogoutRedirectUris: Array<string> = [];
  let scopes: Array<string> = [];
  let clientCredentialsScopes: Array<string> = [];
  let grantTypes: Array<string>;
  let responseTypes: Array<string>;
  let requirePKCE: number;
  let tokenEndpointAuthMethod: string;
  let dbApplicationType: string;

  if (applicationType === "service") {
    const scopeCheck = validateClientCredentialsScopes(rawM2mScopes);
    if (!scopeCheck.ok) {
      return Response.json({ error: scopeCheck.reason }, { status: 400 });
    }
    clientCredentialsScopes = scopeCheck.scopes;
    scopes = scopeCheck.scopes;
    grantTypes = ["client_credentials"];
    responseTypes = [];
    requirePKCE = 0;
    tokenEndpointAuthMethod = "client_secret_basic";
    dbApplicationType = "service";
  } else {
    if (rawRedirectUris.length === 0) {
      return Response.json({ error: "At least one redirect URI is required." }, { status: 400 });
    }
    const redirectCheck = validateUriList(rawRedirectUris, applicationType);
    if (!redirectCheck.ok) {
      return Response.json({ error: redirectCheck.reason }, { status: 400 });
    }
    redirectUris = redirectCheck.uris;

    if (requestedLogoutUris && requestedLogoutUris.length > 0) {
      const logoutCheck = validateUriList(requestedLogoutUris, applicationType);
      if (!logoutCheck.ok) {
        return Response.json({ error: logoutCheck.reason }, { status: 400 });
      }
      postLogoutRedirectUris = logoutCheck.uris;
    } else {
      postLogoutRedirectUris = defaultPostLogoutUris(redirectUris);
    }

    scopes =
      requestedScopes.length > 0
        ? requestedScopes
        : ["openid", "profile", "email", "offline_access"];
    grantTypes = ["authorization_code", "refresh_token"];
    responseTypes = ["code"];
    requirePKCE = 1;
    tokenEndpointAuthMethod = applicationType === "native" ? "none" : "client_secret_basic";
    dbApplicationType = applicationType;
  }

  const clientId = requestedId ?? randomToken(24);
  const now = Date.now();
  const existing = await db
    .prepare("SELECT id, clientId FROM oauthClient WHERE clientId = ?")
    .bind(clientId)
    .first<{ id: string; clientId: string }>();

  const isPublicClient = applicationType === "native";

  if (existing && !rotate) {
    await db
      .prepare(
        `UPDATE oauthClient
         SET name = ?, redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?,
             clientCredentialsScopes = ?, skipConsent = ?, applicationType = ?,
             grantTypes = ?, responseTypes = ?, requirePKCE = ?, tokenEndpointAuthMethod = ?,
             updatedAt = ?
         WHERE clientId = ?`,
      )
      .bind(
        name,
        JSON.stringify(redirectUris),
        JSON.stringify(postLogoutRedirectUris),
        JSON.stringify(scopes),
        JSON.stringify(clientCredentialsScopes),
        skipConsent ? 1 : 0,
        dbApplicationType,
        JSON.stringify(grantTypes),
        JSON.stringify(responseTypes),
        requirePKCE,
        tokenEndpointAuthMethod,
        now,
        clientId,
      )
      .run();
    if (applicationType !== "service") {
      await setClientStaffOnly(db, clientId, staffOnly);
    }
    await logAudit(db, {
      action: "client.updated",
      actorEmail,
      target: clientId,
      detail: `Synced ${applicationType} metadata for ${name}`,
      meta,
    });
    return Response.json({
      client_id: clientId,
      client_secret: null,
      already_exists: true,
    });
  }

  const clientSecret = isPublicClient ? null : randomToken(32);
  const secretHash = clientSecret ? await hashClientSecret(clientSecret) : null;

  if (existing && rotate) {
    if (isPublicClient) {
      return Response.json(
        { error: "Native public PKCE clients do not use a client secret." },
        { status: 400 },
      );
    }
    await db
      .prepare(
        `UPDATE oauthClient
         SET name = ?, clientSecret = ?, redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?,
             clientCredentialsScopes = ?, skipConsent = ?, applicationType = ?,
             grantTypes = ?, responseTypes = ?, requirePKCE = ?, tokenEndpointAuthMethod = ?,
             updatedAt = ?
         WHERE clientId = ?`,
      )
      .bind(
        name,
        secretHash,
        JSON.stringify(redirectUris),
        JSON.stringify(postLogoutRedirectUris),
        JSON.stringify(scopes),
        JSON.stringify(clientCredentialsScopes),
        skipConsent ? 1 : 0,
        dbApplicationType,
        JSON.stringify(grantTypes),
        JSON.stringify(responseTypes),
        requirePKCE,
        tokenEndpointAuthMethod,
        now,
        clientId,
      )
      .run();
    await logAudit(db, {
      action: "client.secret_rotated",
      actorEmail,
      target: clientId,
      detail: `Rotated secret for ${name}`,
      meta,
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
      ) VALUES (?, ?, ?, 0, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    )
    .bind(
      crypto.randomUUID(),
      clientId,
      secretHash,
      skipConsent ? 1 : 0,
      JSON.stringify(scopes),
      JSON.stringify(clientCredentialsScopes),
      now,
      now,
      name,
      JSON.stringify(redirectUris),
      JSON.stringify(postLogoutRedirectUris),
      tokenEndpointAuthMethod,
      dbApplicationType,
      JSON.stringify(grantTypes),
      JSON.stringify(responseTypes),
      requirePKCE,
    )
    .run();

  if (applicationType !== "service" && staffOnly) {
    await setClientStaffOnly(db, clientId, true);
  }

  await logAudit(db, {
    action: "client.created",
    actorEmail,
    target: clientId,
    detail: `Registered ${applicationType} client ${name}${staffOnly && applicationType !== "service" ? " (staff only)" : ""}`,
    meta,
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
  const [res, policyMap] = await Promise.all([
    db
      .prepare(
        `SELECT clientId, name, disabled, skipConsent, applicationType, grantTypes,
                redirectUris, postLogoutRedirectUris, scopes, clientCredentialsScopes,
                createdAt, updatedAt
         FROM oauthClient
         ORDER BY name ASC, createdAt DESC`,
      )
      .all<OAuthClientRow>(),
    getClientPolicyMap(db),
  ]);
  return Response.json(
    {
      clients: (res.results ?? []).map((row) =>
        serializeClient(row, policyMap.get(row.clientId) ?? false),
      ),
    },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
});

export const POST = defineHandler(async (c) => {
  const req = c.req.raw;
  const env = c.env as unknown as RemyIdEnv;
  const meta = extractRequestMeta(req);
  const rawBody = await req.text();
  const db = env.DB;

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
    return Response.json(
      { error: "Invalid payload", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  if (!db) {
    return Response.json({ error: "Database binding unavailable" }, { status: 500 });
  }

  return upsertClient(db, parsed.data, actorEmail, meta);
});

export const PATCH = defineHandler(async (c) => {
  const req = c.req.raw;
  const env = c.env as unknown as RemyIdEnv;
  const meta = extractRequestMeta(req);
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
    return Response.json(
      { error: "Invalid payload", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const {
    clientId,
    name,
    disabled,
    skipConsent,
    staffOnly,
    redirectUris,
    postLogoutRedirectUris,
    scopes,
    clientCredentialsScopes,
    rotate,
  } = parsed.data;
  const existing = await db
    .prepare(
      `SELECT clientId, name, disabled, skipConsent, applicationType, grantTypes,
              redirectUris, postLogoutRedirectUris, scopes, clientCredentialsScopes,
              createdAt, updatedAt
       FROM oauthClient
       WHERE clientId = ?`,
    )
    .bind(clientId)
    .first<OAuthClientRow>();

  if (!existing) {
    return Response.json({ error: `Client not found: ${clientId}` }, { status: 404 });
  }

  const existingGrantTypes = safeParseStringArray(existing.grantTypes);
  const applicationType = normalizeClientType(existing.applicationType, existingGrantTypes);

  if (rotate && applicationType === "native") {
    return Response.json(
      { error: "Native public PKCE clients do not use a client secret." },
      { status: 400 },
    );
  }

  let nextRedirectUris = safeParseStringArray(existing.redirectUris);
  if (redirectUris !== undefined) {
    if (applicationType !== "service") {
      if (redirectUris.length === 0) {
        return Response.json({ error: "At least one redirect URI is required." }, { status: 400 });
      }
      const check = validateUriList(redirectUris, applicationType);
      if (!check.ok) {
        return Response.json({ error: check.reason }, { status: 400 });
      }
      nextRedirectUris = check.uris;
    } else {
      nextRedirectUris = [];
    }
  }

  let nextLogoutUris = safeParseStringArray(existing.postLogoutRedirectUris);
  if (postLogoutRedirectUris !== undefined) {
    if (applicationType !== "service") {
      const check = validateUriList(postLogoutRedirectUris, applicationType);
      if (!check.ok) {
        return Response.json({ error: check.reason }, { status: 400 });
      }
      nextLogoutUris = check.uris;
    } else {
      nextLogoutUris = [];
    }
  }

  let nextM2mScopes = safeParseStringArray(existing.clientCredentialsScopes);
  let nextScopes = scopes ?? safeParseStringArray(existing.scopes);
  if (clientCredentialsScopes !== undefined) {
    if (applicationType !== "service") {
      return Response.json(
        { error: "clientCredentialsScopes can only be set on service clients." },
        { status: 400 },
      );
    }
    const scopeCheck = validateClientCredentialsScopes(clientCredentialsScopes);
    if (!scopeCheck.ok) {
      return Response.json({ error: scopeCheck.reason }, { status: 400 });
    }
    nextM2mScopes = scopeCheck.scopes;
    nextScopes = scopeCheck.scopes;
  }

  const nextName = name ?? (existing.name?.trim() || existing.clientId);
  const nextDisabled = disabled !== undefined ? (disabled ? 1 : 0) : existing.disabled ? 1 : 0;
  const nextSkipConsent =
    skipConsent !== undefined ? (skipConsent ? 1 : 0) : existing.skipConsent ? 1 : 0;
  const currentStaffOnly = await isClientStaffOnly(db, clientId);
  const nextStaffOnly = applicationType === "service" ? false : (staffOnly ?? currentStaffOnly);
  const now = Date.now();

  let newSecret: string | null = null;
  if (rotate) {
    newSecret = randomToken(32);
    const secretHash = await hashClientSecret(newSecret);
    await db
      .prepare(
        `UPDATE oauthClient
         SET name = ?, clientSecret = ?, disabled = ?, skipConsent = ?,
             redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?,
             clientCredentialsScopes = ?, updatedAt = ?
         WHERE clientId = ?`,
      )
      .bind(
        nextName,
        secretHash,
        nextDisabled,
        nextSkipConsent,
        JSON.stringify(nextRedirectUris),
        JSON.stringify(nextLogoutUris),
        JSON.stringify(nextScopes),
        JSON.stringify(nextM2mScopes),
        now,
        clientId,
      )
      .run();
    await logAudit(db, {
      action: "client.secret_rotated",
      actorEmail: auth.email,
      target: clientId,
      detail: `Rotated secret for ${nextName}`,
      meta,
    });
  } else {
    await db
      .prepare(
        `UPDATE oauthClient
         SET name = ?, disabled = ?, skipConsent = ?,
             redirectUris = ?, postLogoutRedirectUris = ?, scopes = ?,
             clientCredentialsScopes = ?, updatedAt = ?
         WHERE clientId = ?`,
      )
      .bind(
        nextName,
        nextDisabled,
        nextSkipConsent,
        JSON.stringify(nextRedirectUris),
        JSON.stringify(nextLogoutUris),
        JSON.stringify(nextScopes),
        JSON.stringify(nextM2mScopes),
        now,
        clientId,
      )
      .run();
    if (staffOnly !== undefined && applicationType !== "service") {
      await setClientStaffOnly(db, clientId, nextStaffOnly);
    }
    await logAudit(db, {
      action:
        disabled !== undefined
          ? nextDisabled
            ? "client.disabled"
            : "client.enabled"
          : staffOnly !== undefined
            ? "client.policy_updated"
            : "client.updated",
      actorEmail: auth.email,
      target: clientId,
      detail:
        staffOnly !== undefined
          ? `${nextName} set to ${nextStaffOnly ? "staff only" : "open to all"}`
          : `${nextName}`,
      meta,
    });
  }

  return Response.json(
    {
      client: serializeClient(
        {
          clientId,
          name: nextName,
          disabled: nextDisabled,
          skipConsent: nextSkipConsent,
          applicationType: existing.applicationType,
          grantTypes: existing.grantTypes,
          redirectUris: JSON.stringify(nextRedirectUris),
          postLogoutRedirectUris: JSON.stringify(nextLogoutUris),
          scopes: JSON.stringify(nextScopes),
          clientCredentialsScopes: JSON.stringify(nextM2mScopes),
          createdAt: existing.createdAt,
          updatedAt: now,
        },
        nextStaffOnly,
      ),
      client_secret: newSecret,
    },
    { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
});
