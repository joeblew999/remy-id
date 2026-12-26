// Staff-only OAuth clients (client_policy.staffOnly, set in /admin/clients): only staff (src/lib/staff.ts
// isStaff: ADMIN_EMAILS or added in /admin/users) get an authorization code or tokens for them. src/auth.ts runs this gate first in
// hooks.before, at the two places every user token passes through:
// - /oauth2/authorize. Every path that issues a code goes through it: a request that already has a
//   session (prompt=none too), the resume right after sign-in, /oauth2/consent and /oauth2/continue
//   (@better-auth/oauth-provider re-enters /oauth2/authorize through the hook pipeline for those).
//   Non-staff go back to the app with error=access_denied, never with a code.
// - /oauth2/token, for authorization_code and refresh_token grants: a code issued before someone
//   lost staff, or a refresh token they still hold, gets invalid_grant.
// hooks.before runs before the endpoint loads the session, so the gate resolves it itself. The
// staff-only flag is read from the D1 primary (src/lib/policy.ts readClientStaffOnly): a lagging
// replica must not let anyone through a client just made staff-only.
// The three gates (identity, staff-only, test sign-in) run on the same request: the grant's owner and
// that person's email are read once per request and shared (src/lib/request-memo.ts).
import type { GenericEndpointContext } from "better-auth";
import { APIError, getSessionFromCtx } from "better-auth/api";
import { z } from "zod";
import { isLocalRemyId, safeParseStringArray } from "./admin";
import type { RemyIdEnv } from "./admin";
import { extractRequestMeta, logAudit } from "./audit";
import { readClientStaffOnly } from "./policy";
import { requestMemo } from "../shared/request-memo";
import { isStaff } from "./staff";

export const STAFF_ONLY_MESSAGE = "This application is restricted to Remy staff accounts.";
/** Audit action for every refusal (an existing action name: audit history and filters keep matching). */
export const STAFF_ONLY_DENIED_ACTION = "auth.access_denied";

export interface StaffGateDeps {
  env: RemyIdEnv | undefined;
}

/** What a browser fetch gets instead of a 302 (the oauth-provider client then navigates there). */
export interface FetchRedirect {
  redirect: true;
  url: string;
}

/** An own string field of a request query/body or a parsed JSON object, else undefined. */
export function stringField(source: unknown, key: string): string | undefined {
  if (typeof source !== "object" || source === null) {
    return undefined;
  }
  const value: unknown = Object.getOwnPropertyDescriptor(source, key)?.value;
  return typeof value === "string" ? value : undefined;
}

/** The value @better-auth/oauth-provider stores for codes and tokens (storeTokens "hashed"). */
export async function storedTokenHash(token: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );
  let binary = "";
  for (const byte of digest) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** The app's redirect_uri with an RFC 6749 access_denied error (and RFC 9207 iss). */
export function accessDeniedUrl(
  redirectUri: string,
  state: string | undefined,
  issuer: string,
  description: string = STAFF_ONLY_MESSAGE,
): string {
  const url = new URL(redirectUri);
  url.searchParams.set("error", "access_denied");
  url.searchParams.set("error_description", description);
  if (state) {
    url.searchParams.set("state", state);
  }
  url.searchParams.set("iss", issuer);
  return url.toString();
}

/** Staff-only, failing closed: a policy table that can't be read counts as staff-only. */
async function isStaffOnly(clientId: string): Promise<boolean> {
  try {
    return await readClientStaffOnly(clientId);
  } catch {
    return true;
  }
}

async function audit(
  ctx: GenericEndpointContext,
  actorEmail: string | null,
  clientId: string,
  detail: string,
): Promise<void> {
  await logAudit({
    action: STAFF_ONLY_DENIED_ACTION,
    actorEmail,
    target: clientId,
    detail,
    meta: extractRequestMeta(ctx.headers ?? null),
  });
}

/** An http loopback URL without its port (RFC 8252 §7.3: a native app's port varies), else null. */
function loopbackWithoutPort(uri: string): string | null {
  if (!isLocalRemyId(uri)) {
    return null;
  }
  const parsed = new URL(uri);
  parsed.port = "";
  return parsed.toString();
}

/**
 * Only a redirect_uri registered for the client gets the error (else it would be an open redirect).
 * A native client's http loopback redirect matches on any port, as @better-auth/oauth-provider
 * matches it at sign-in (the command line's `http://127.0.0.1/callback`, src/lib/setup-cli.ts).
 */
export async function isRegisteredRedirectUri(
  ctx: GenericEndpointContext,
  clientId: string,
  redirectUri: string,
): Promise<boolean> {
  const client = await ctx.context.adapter.findOne<{
    redirectUris?: unknown;
    applicationType?: unknown;
  }>({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
  });
  const registered = safeParseStringArray(client?.redirectUris);
  if (registered.includes(redirectUri)) {
    return true;
  }
  const bare = client?.applicationType === "native" ? loopbackWithoutPort(redirectUri) : null;
  return bare !== null && registered.some((uri) => loopbackWithoutPort(uri) === bare);
}

/** Same test as oauth-provider's handleRedirect: a browser fetch gets JSON, a navigation a 302. */
export function wantsJson(ctx: GenericEndpointContext): boolean {
  return (
    ctx.request?.headers.get("sec-fetch-mode") === "cors" ||
    (ctx.headers?.get("accept") ?? "").includes("application/json")
  );
}

async function authorizeGate(
  ctx: GenericEndpointContext,
  deps: StaffGateDeps,
): Promise<FetchRedirect | undefined> {
  const clientId = (
    stringField(ctx.query, "client_id") ?? stringField(ctx.body, "client_id")
  )?.trim();
  if (!clientId || !(await isStaffOnly(clientId))) {
    return undefined;
  }
  const session = ctx.context.session ?? (await getSessionFromCtx(ctx));
  if (!session) {
    // Not signed in: the endpoint sends them to /sign-in, and the resume comes back through here.
    return undefined;
  }
  const email = session.user.email.toLowerCase();
  if (await isStaff(email, deps.env)) {
    return undefined;
  }
  await audit(ctx, email, clientId, "Blocked non-staff access to staff-only OAuth client");
  const redirectUri = stringField(ctx.query, "redirect_uri");
  if (!redirectUri || !(await isRegisteredRedirectUri(ctx, clientId, redirectUri))) {
    throw new APIError("FORBIDDEN", {
      error: "access_denied",
      error_description: STAFF_ONLY_MESSAGE,
      message: STAFF_ONLY_MESSAGE,
    });
  }
  const url = accessDeniedUrl(redirectUri, stringField(ctx.query, "state"), ctx.context.baseURL);
  if (wantsJson(ctx)) {
    return { redirect: true, url };
  }
  throw ctx.redirect(url);
}

/** The part of oauth-provider's stored authorization code (verification.value) the gate reads. */
const AuthorizationCodeValue = z.object({
  type: z.literal("authorization_code"),
  userId: z.string(),
  query: z.object({ client_id: z.string() }),
});

/** Who a stored authorization code was issued to, or null if it isn't one. */
function codeOwner(text: string | undefined): { clientId: string; userId: string } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text ?? "null");
  } catch {
    return null;
  }
  const parsed = AuthorizationCodeValue.safeParse(raw);
  return parsed.success
    ? { clientId: parsed.data.query.client_id, userId: parsed.data.userId }
    : null;
}

export interface GrantOwner {
  clientId: string;
  userId: string;
  grant: string;
}

const grantOwners = requestMemo<GrantOwner | null>();
const ownerEmails = requestMemo<string | null>();

/**
 * The client and user an authorization code or refresh token was issued to, if it exists. Read once
 * per request: every gate on /oauth2/token asks for the same grant.
 */
export function grantOwner(ctx: GenericEndpointContext): Promise<GrantOwner | null> {
  const grant = stringField(ctx.body, "grant_type") ?? "";
  const secret =
    grant === "refresh_token"
      ? stringField(ctx.body, "refresh_token")
      : grant === "authorization_code"
        ? stringField(ctx.body, "code")
        : null;
  if (!secret) {
    return Promise.resolve(null);
  }
  return grantOwners.get(`${grant}:${secret}`, () => readGrantOwner(ctx));
}

/** The grant owner's email, lower-cased (null when the user is gone), read once per request. */
export function grantOwnerEmail(
  ctx: GenericEndpointContext,
  userId: string,
): Promise<string | null> {
  return ownerEmails.get(userId, async () => {
    const user = await ctx.context.internalAdapter.findUserById(userId);
    return user?.email.toLowerCase() ?? null;
  });
}

async function readGrantOwner(ctx: GenericEndpointContext): Promise<GrantOwner | null> {
  const grant = stringField(ctx.body, "grant_type");
  if (grant === "refresh_token") {
    const token = stringField(ctx.body, "refresh_token");
    if (!token) {
      return null;
    }
    const row = await ctx.context.adapter.findOne<{ clientId?: unknown; userId?: unknown }>({
      model: "oauthRefreshToken",
      where: [{ field: "token", value: await storedTokenHash(token) }],
    });
    return typeof row?.clientId === "string" && typeof row.userId === "string"
      ? { clientId: row.clientId, userId: row.userId, grant }
      : null;
  }
  if (grant === "authorization_code") {
    const code = stringField(ctx.body, "code");
    if (!code) {
      return null;
    }
    const verification = await ctx.context.internalAdapter.findVerificationValue(
      await storedTokenHash(code),
    );
    const owner = codeOwner(verification?.value);
    return owner ? { ...owner, grant } : null;
  }
  return null;
}

async function tokenGate(ctx: GenericEndpointContext, deps: StaffGateDeps): Promise<void> {
  const owner = await grantOwner(ctx);
  if (!owner || !(await isStaffOnly(owner.clientId))) {
    return;
  }
  const email = await grantOwnerEmail(ctx, owner.userId);
  if (await isStaff(email, deps.env)) {
    return;
  }
  await audit(
    ctx,
    email,
    owner.clientId,
    owner.grant === "refresh_token"
      ? "Refused to refresh tokens: user is not staff, client is staff-only"
      : "Refused to redeem an authorization code: user is not staff, client is staff-only",
  );
  throw new APIError("BAD_REQUEST", {
    error: "invalid_grant",
    error_description: STAFF_ONLY_MESSAGE,
  });
}

/**
 * The staff-only gate, run first in hooks.before. Returns what to answer a browser fetch with,
 * throws the access_denied redirect or an OAuth error, or returns undefined to carry on.
 */
export async function enforceStaffOnlyClients(
  ctx: GenericEndpointContext,
  deps: StaffGateDeps,
): Promise<FetchRedirect | undefined> {
  if (ctx.path === "/oauth2/authorize") {
    return authorizeGate(ctx, deps);
  }
  if (ctx.path === "/oauth2/token") {
    await tokenGate(ctx, deps);
  }
  return undefined;
}
