// Admin-only endpoint to register first-party OAuth 2.1 / OIDC clients (e.g., remy-workforce).
// Uses Void's in-process getSession() + getAuth(c).api (no self-fetch / no Cloudflare error 1042).
import { defineHandler } from "void";
import { getAuth, getSession } from "void/auth";
import { z } from "zod";

const CreateClientSchema = z.object({
  clientId: z.string().min(1).optional(),
  name: z.string().min(1),
  redirectUris: z.array(z.url()).min(1),
  scopes: z.array(z.string()).default(["openid", "profile", "email", "offline_access"]),
  skipConsent: z.boolean().default(true),
});

export const POST = defineHandler(async (c) => {
  const req = c.req.raw;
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

  const rawAllowlist = (c.env as unknown as { ADMIN_EMAILS?: string }).ADMIN_EMAILS ?? "";
  const allowlist = rawAllowlist
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (!allowlist.includes(email)) {
    return Response.json({ error: "Admin access required" }, { status: 403 });
  }

  const parsed = CreateClientSchema.safeParse(await req.json());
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
