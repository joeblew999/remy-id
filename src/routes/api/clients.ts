// Admin-only endpoint to register first-party OAuth 2.1 / OIDC clients (e.g., remy-workforce).
// Supports two auth modes:
//   1. Browser admin session (`getSession()` + `ADMIN_EMAILS`) via in-process `getAuth(c).api`.
//   2. HMAC-SHA256 signed CLI request (`x-remy-admin-ts` + `x-remy-admin-sig` signed with BETTER_AUTH_SECRET)
//      writing directly to D1 with the same SHA-256 base64url secret hashing used by @better-auth/oauth-provider.
import { defineHandler } from "void";
import { getAuth, getSession } from "void/auth";
import { z } from "zod";

const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

const CreateClientSchema = z.object({
  clientId: z.string().min(1).optional(),
  name: z.string().min(1),
  redirectUris: z.array(z.url()).min(1),
  scopes: z.array(z.string()).default(["openid", "profile", "email", "offline_access"]),
  skipConsent: z.boolean().default(true),
  rotate: z.boolean().default(false),
});

interface EnvWithDb {
  ADMIN_EMAILS?: string;
  BETTER_AUTH_SECRET?: string;
  DB?: {
    prepare(query: string): {
      bind(...values: unknown[]): {
        first<T = Record<string, unknown>>(): Promise<T | null>;
        run(): Promise<unknown>;
      };
    };
  };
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

async function verifyAdminSignature(req: Request, rawBody: string, secret: string): Promise<boolean> {
  const tsHeader = req.headers.get("x-remy-admin-ts");
  const sigHeader = req.headers.get("x-remy-admin-sig");
  if (!tsHeader || !sigHeader || !secret) {
    return false;
  }
  const ts = Number(tsHeader);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > MAX_CLOCK_SKEW_MS) {
    return false;
  }
  const sigBytes = fromBase64Url(sigHeader);
  if (!sigBytes) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const payload = new TextEncoder().encode(`${tsHeader}.${rawBody}`);
  return crypto.subtle.verify("HMAC", key, sigBytes, payload);
}

export const POST = defineHandler(async (c) => {
  const req = c.req.raw;
  const env = c.env as unknown as EnvWithDb;
  const rawBody = await req.text();

  const hasHmacHeaders = req.headers.has("x-remy-admin-ts") || req.headers.has("x-remy-admin-sig");
  if (hasHmacHeaders) {
    const ok = await verifyAdminSignature(req, rawBody, env.BETTER_AUTH_SECRET ?? "");
    if (!ok) {
      return Response.json({ error: "Invalid admin signature" }, { status: 401 });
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

    const db = env.DB;
    if (!db) {
      return Response.json({ error: "Database binding unavailable" }, { status: 500 });
    }

    const { clientId: requestedId, name, redirectUris, scopes, skipConsent, rotate } = parsed.data;
    const clientId = requestedId ?? randomToken(24);
    const now = Date.now();

    const existing = await db
      .prepare("SELECT id, clientId FROM oauthClient WHERE clientId = ?")
      .bind(clientId)
      .first<{ id: string; clientId: string }>();

    if (existing && !rotate) {
      await db
        .prepare(
          "UPDATE oauthClient SET name = ?, redirectUris = ?, scopes = ?, skipConsent = ?, updatedAt = ? WHERE clientId = ?",
        )
        .bind(name, JSON.stringify(redirectUris), JSON.stringify(scopes), skipConsent ? 1 : 0, now, clientId)
        .run();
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
          "UPDATE oauthClient SET name = ?, clientSecret = ?, redirectUris = ?, scopes = ?, skipConsent = ?, updatedAt = ? WHERE clientId = ?",
        )
        .bind(
          name,
          secretHash,
          JSON.stringify(redirectUris),
          JSON.stringify(scopes),
          skipConsent ? 1 : 0,
          now,
          clientId,
        )
        .run();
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
          redirectUris, tokenEndpointAuthMethod, applicationType, grantTypes,
          responseTypes, requirePKCE, dpopBoundAccessTokens
        ) VALUES (?, ?, ?, 0, ?, 1, ?, '[]', ?, ?, ?, ?, 'client_secret_basic', 'web', ?, '["code"]', 1, 0)`,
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
        JSON.stringify(["authorization_code", "refresh_token"]),
      )
      .run();

    return Response.json(
      {
        client_id: clientId,
        client_secret: clientSecret,
      },
      { status: 201 },
    );
  }

  // Browser admin session mode.
  const origin = req.headers.get("origin");
  const url = new URL(req.url);
  if (origin && origin !== url.origin) {
    return Response.json({ error: "Invalid origin" }, { status: 403 });
  }

  const session = getSession();
  const email = session?.user.email?.toLowerCase();
  if (!email) {
    return Response.json({ error: "Sign in required" }, { status: 401 });
  }

  const rawAllowlist = env.ADMIN_EMAILS ?? "";
  const allowlist = rawAllowlist
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (!allowlist.includes(email)) {
    return Response.json({ error: "Admin access required" }, { status: 403 });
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

  const { clientId, name, redirectUris, scopes, skipConsent } = parsed.data;
  const created = await getAuth(c).api.adminCreateOAuthClient({
    headers: req.headers,
    body: {
      ...(clientId ? { client_id: clientId } : {}),
      client_name: name,
      redirect_uris: redirectUris,
      scope: scopes.join(" "),
      skip_consent: skipConsent,
    },
  });

  return Response.json(created, { status: 201 });
});
