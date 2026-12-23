// oRPC protocol door (/api/rpc/...) for the browser UI and CLI.
// Callers: the browser (session cookie), `bun run admin` after `login` (session cookie), and any
// CLI command run through fnox (requests signed with BETTER_AUTH_SECRET, see
// src/lib/admin-signature.ts), which act as the first ADMIN_EMAILS entry.
import { RPCHandler } from "@orpc/server/fetch";
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { router } from "../../../app/router";
import { hasAdminSignature, verifyAdminRequest } from "../../../lib/admin-signature";
import { readStringProp } from "../../../lib/setup-spec";

const handler = new RPCHandler(router);

/** Signed CLI request → the acting admin's email; a bad signature is refused outright. */
async function signedCaller(
  req: Request,
  env: unknown,
): Promise<
  { ok: true; email: string | null; request: Request } | { ok: false; response: Response }
> {
  const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
  const check = await verifyAdminRequest(
    readStringProp(env, "BETTER_AUTH_SECRET"),
    req.method,
    new URL(req.url).pathname,
    req.headers,
    body,
  );
  if (!check.ok) {
    return {
      ok: false,
      response: Response.json(
        { error: "Invalid admin signature", reason: check.reason },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
  const email = readStringProp(env, "ADMIN_EMAILS").split(",")[0]?.trim().toLowerCase() || null;
  // The body was read for the check: hand oRPC a fresh copy of the request.
  const request = new Request(req.url, {
    method: req.method,
    headers: req.headers,
    ...(body ? { body } : null),
  });
  return { ok: true, email, request };
}

const serve = defineHandler(async (c) => {
  let request = c.req.raw;
  let userEmail: string | null;
  if (hasAdminSignature(request.headers)) {
    const caller = await signedCaller(request, c.env);
    if (!caller.ok) {
      return caller.response;
    }
    ({ email: userEmail, request } = caller);
  } else {
    userEmail = getSession()?.user.email ?? null;
  }
  const { matched, response } = await handler.handle(request, {
    prefix: "/api/rpc",
    context: {
      userEmail,
      env: c.env,
      // Lets admin mutations apply the same Origin check and audit request meta as REST.
      request,
    },
  });
  if (!matched) {
    return c.notFound();
  }
  return response;
});

export const GET = serve;
export const POST = serve;
