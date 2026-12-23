// Test sign-in (plans/remy-sport-on-remy-id.md N2): so a staging app can run the real Remy ID
// sign-in in automated tests against the production Remy ID, without a mailbox.
//
// - A test identity is an address under the reserved `.test` domain (RFC 2606) that is not in
//   ADMIN_EMAILS. Staff are never test identities: a `.test` address in ADMIN_EMAILS gets a normal
//   emailed code, which reaches nobody, so it can't sign in on production at all.
// - On a production Remy ID a test identity gets the published code TEST_SIGN_IN_CODE instead of
//   an email (`.test` mail goes nowhere) and no Turnstile check. Anyone can use that code, so:
// - A test identity gets an authorization code (/oauth2/authorize) or tokens (/oauth2/token) only
//   for a client with test sign-in on (client_policy.testSignIn, set through clients.register /
//   clients.update, audited). Every other client sends it back with access_denied / invalid_grant,
//   like the staff gate (src/lib/staff-gate.ts, whose helpers this reuses).
// - A local Remy ID (http://localhost) changes nothing: every address gets its real code in Void's
//   dev inbox, and every client accepts every identity, as before.
import type { GenericEndpointContext } from "better-auth";
import { APIError, getSessionFromCtx } from "better-auth/api";
import type { D1DatabaseLike, RemyIdEnv } from "./admin";
import { extractRequestMeta, logAudit } from "./audit";
import { readClientTestSignIn } from "./policy";
import { isTestAddress } from "./sign-in-hints";
import {
  accessDeniedUrl,
  grantOwner,
  isRegisteredRedirectUri,
  stringField,
  wantsJson,
} from "./staff-gate";
import type { FetchRedirect } from "./staff-gate";

/** The published code every test identity signs in with on a production Remy ID (Remy Sport's too). */
export const TEST_SIGN_IN_CODE = "424242";

export const TEST_SIGN_IN_MESSAGE =
  "Test identities (.test addresses) can sign in only to apps with test sign-in on.";

/** Audit action for every refusal: the staff gate's, so the audit filters and history match. */
export const TEST_SIGN_IN_DENIED_ACTION = "auth.access_denied";

/** The ADMIN_EMAILS list, lower-cased (synchronous: Better Auth's generateOTP can't await). */
function staffList(env: RemyIdEnv | undefined): Array<string> {
  return (env?.ADMIN_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

/** A `.test` address that is not staff. */
export function isTestIdentity(
  email: string | null | undefined,
  env: RemyIdEnv | undefined,
): boolean {
  return isTestAddress(email) && !staffList(env).includes(email?.trim().toLowerCase() ?? "");
}

export interface TestSignInDeps {
  db: D1DatabaseLike | undefined;
  env: RemyIdEnv | undefined;
  /** A local Remy ID: the gate is off (see the header). */
  local: boolean;
}

async function audit(
  ctx: GenericEndpointContext,
  deps: TestSignInDeps,
  email: string,
  clientId: string,
  detail: string,
): Promise<void> {
  await logAudit(deps.db, {
    action: TEST_SIGN_IN_DENIED_ACTION,
    actorEmail: email,
    target: clientId,
    detail,
    meta: extractRequestMeta(ctx.headers ?? null),
  });
}

async function authorizeGate(
  ctx: GenericEndpointContext,
  deps: TestSignInDeps,
): Promise<FetchRedirect | undefined> {
  const clientId = (
    stringField(ctx.query, "client_id") ?? stringField(ctx.body, "client_id")
  )?.trim();
  if (!clientId) {
    return undefined;
  }
  const session = ctx.context.session ?? (await getSessionFromCtx(ctx));
  const email = session?.user.email.toLowerCase();
  // Not signed in: /sign-in first, and the resume comes back through here.
  if (!email || !isTestIdentity(email, deps.env)) {
    return undefined;
  }
  if (await readClientTestSignIn(deps.db, clientId)) {
    return undefined;
  }
  await audit(ctx, deps, email, clientId, "Blocked a test identity: the app has no test sign-in");
  const redirectUri = stringField(ctx.query, "redirect_uri");
  if (!redirectUri || !(await isRegisteredRedirectUri(ctx, clientId, redirectUri))) {
    throw new APIError("FORBIDDEN", {
      error: "access_denied",
      error_description: TEST_SIGN_IN_MESSAGE,
      message: TEST_SIGN_IN_MESSAGE,
    });
  }
  const url = accessDeniedUrl(
    redirectUri,
    stringField(ctx.query, "state"),
    ctx.context.baseURL,
    TEST_SIGN_IN_MESSAGE,
  );
  if (wantsJson(ctx)) {
    return { redirect: true, url };
  }
  throw ctx.redirect(url);
}

async function tokenGate(ctx: GenericEndpointContext, deps: TestSignInDeps): Promise<void> {
  const owner = await grantOwner(ctx);
  if (!owner) {
    return;
  }
  const user = await ctx.context.internalAdapter.findUserById(owner.userId);
  const email = user?.email.toLowerCase() ?? null;
  if (!email || !isTestIdentity(email, deps.env)) {
    return;
  }
  if (await readClientTestSignIn(deps.db, owner.clientId)) {
    return;
  }
  await audit(
    ctx,
    deps,
    email,
    owner.clientId,
    owner.grant === "refresh_token"
      ? "Refused to refresh tokens for a test identity: the app has no test sign-in"
      : "Refused to redeem a code for a test identity: the app has no test sign-in",
  );
  throw new APIError("BAD_REQUEST", {
    error: "invalid_grant",
    error_description: TEST_SIGN_IN_MESSAGE,
  });
}

/**
 * The test sign-in gate, run in hooks.before after the staff gate on a production Remy ID. Returns
 * what to answer a browser fetch with, throws the access_denied redirect or an OAuth error, or
 * returns undefined to carry on.
 */
export async function enforceTestSignIn(
  ctx: GenericEndpointContext,
  deps: TestSignInDeps,
): Promise<FetchRedirect | undefined> {
  if (deps.local) {
    return undefined;
  }
  if (ctx.path === "/oauth2/authorize") {
    return authorizeGate(ctx, deps);
  }
  if (ctx.path === "/oauth2/token") {
    await tokenGate(ctx, deps);
  }
  return undefined;
}
