// Admin-only endpoint to register first-party OAuth 2.1 / OIDC clients (e.g., remy-workforce).
// Guarded by ADMIN_EMAILS (comma-separated) + same-origin check + authenticated session.
import { z } from "zod";
import { createAuth } from "../../auth";

const CreateClientSchema = z.object({
  clientId: z.string().min(1).optional(),
  name: z.string().min(1),
  redirectUris: z.array(z.url()).min(1),
  scopes: z.array(z.string()).default(["openid", "profile", "email", "offline_access"]),
  skipConsent: z.boolean().default(true),
});

export async function POST(request: Request, env: Env & { ADMIN_EMAILS?: string }): Promise<Response> {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) {
    return Response.json({ error: "Invalid origin" }, { status: 403 });
  }

  const auth = createAuth(env);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user.email) {
    return Response.json({ error: "Sign in required" }, { status: 401 });
  }

  const allowlist = (env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (!allowlist.includes(session.user.email.toLowerCase())) {
    return Response.json({ error: "Admin access required" }, { status: 403 });
  }

  const parsed = CreateClientSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: "Invalid payload", issues: parsed.error.issues }, { status: 400 });
  }

  const { clientId, name, redirectUris, scopes, skipConsent } = parsed.data;
  const created = await auth.api.adminCreateOAuthClient({
    headers: request.headers,
    body: {
      ...(clientId ? { client_id: clientId } : {}),
      client_name: name,
      redirect_uris: redirectUris,
      scope: scopes.join(" "),
      skip_consent: skipConsent,
    },
  });

  return Response.json(created, { status: 201 });
}
