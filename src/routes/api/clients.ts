// Admin-only endpoint to register first-party OAuth 2.1 / OIDC clients (e.g., remy-workforce).
// Guarded by ADMIN_EMAILS (comma-separated) + same-origin check + authenticated session.
import { defineHandler } from "void";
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

  // Check current session via Better Auth's mounted endpoint using the caller's cookies/headers.
  const sessionRes = await fetch(new URL("/api/auth/get-session", url.origin), {
    headers: req.headers,
  });
  const session = sessionRes.ok
    ? ((await sessionRes.json()) as { user?: { email?: string } } | null)
    : null;
  const email = session?.user?.email?.toLowerCase();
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
  const createRes = await fetch(new URL("/api/auth/admin/oauth2/create-client", url.origin), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: req.headers.get("cookie") ?? "",
      origin: url.origin,
    },
    body: JSON.stringify({
      ...(clientId ? { client_id: clientId } : {}),
      client_name: name,
      redirect_uris: redirectUris,
      scope: scopes.join(" "),
      skip_consent: skipConsent,
    }),
  });

  const body = await createRes.text();
  return new Response(body, {
    status: createRes.status,
    headers: { "content-type": "application/json" },
  });
});
