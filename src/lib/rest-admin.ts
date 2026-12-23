// Shared guard + helpers for the legacy admin REST routes (src/routes/api/*.ts).
// Same ADMIN_EMAILS check and messages as the oRPC admin middleware (src/app/routers/_admin.ts).
import { getSession } from "void/auth";
import { ADMIN_MESSAGES, isAdminEmail } from "./admin";
import type { RemyIdEnv } from "./admin";

export const NO_STORE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function isRemyIdEnv(env: unknown): env is RemyIdEnv {
  return typeof env === "object" && env !== null;
}

/** Narrows the Worker env (`c.env`) to the bindings remy-id's admin code reads. */
export function remyIdEnv(env: unknown): RemyIdEnv {
  return isRemyIdEnv(env) ? env : {};
}

/** True when the request has no Origin header or it matches the request's own origin. */
export function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  return !origin || origin === new URL(req.url).origin;
}

/**
 * Browser-session admin gate: optional same-origin check, then signed-in, then ADMIN_EMAILS.
 * Returns the lower-cased admin email, or the ready-to-send error Response.
 */
export async function requireRestAdmin(
  req: Request,
  env: RemyIdEnv,
  options: { checkOrigin: boolean },
): Promise<{ error: Response; email: null } | { error: null; email: string }> {
  if (options.checkOrigin && !isSameOrigin(req)) {
    return {
      error: Response.json({ error: ADMIN_MESSAGES.invalidOrigin }, { status: 403 }),
      email: null,
    };
  }
  const session = getSession();
  const email = session?.user?.email?.toLowerCase();
  if (!email) {
    return {
      error: Response.json({ error: ADMIN_MESSAGES.signInRequired }, { status: 401 }),
      email: null,
    };
  }
  if (!(await isAdminEmail(email, env))) {
    return {
      error: Response.json({ error: ADMIN_MESSAGES.adminRequired }, { status: 403 }),
      email: null,
    };
  }
  return { error: null, email };
}

/** Parses a JSON request body; null means "Invalid JSON". */
export async function readJson(
  req: Request,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    const value: unknown = await req.json();
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

export function invalidJsonResponse(): Response {
  return Response.json({ error: ADMIN_MESSAGES.invalidJson }, { status: 400 });
}

export function invalidPayloadResponse(issues: unknown): Response {
  return Response.json({ error: ADMIN_MESSAGES.invalidPayload, issues }, { status: 400 });
}

export function dbUnavailableResponse(): Response {
  return Response.json({ error: ADMIN_MESSAGES.dbUnavailable }, { status: 500 });
}
