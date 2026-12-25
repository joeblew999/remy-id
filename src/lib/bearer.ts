// What an OAuth access token presented to /api/mcp says, and whether /api/mcp takes it
// (plans/scopes.md step 9). The facts come from Better Auth's own token check (the server-only
// `remyVerifyBearer` endpoint in src/lib/bearer-plugin.ts: signature or database row, expiry,
// revocation, disabled client, ended session); these rules are Remy ID's:
//   - issued to the MCP connector's client (remy-id-mcp), no other app's token;
//   - for /api/mcp: its audience names its target's /api/mcp (requestSite), or it has none (an
//     opaque token asked for without `resource`);
//   - it acts with the Remy ID scopes it carries that remy-id-mcp is STILL registered for, so
//     `bun run setup mcp -- --revoke <scope>` takes effect at once, even on tokens issued before;
//   - with none left, the connector must sign in again and ask for them (401 with `scope=`).
// Staff (ADMIN_EMAILS) is checked by the caller on every request, like every other credential.
import { z } from "zod";
import { tokenScopes } from "./access";
import type { Credential } from "./access";
import { OIDC_SCOPES } from "./scopes";
import type { Scope } from "./scopes";
import { REMY_ID_MCP_CLIENT_ID, cliClientId } from "./setup-spec";
import type { RemyIdSite } from "./setup-spec";

export interface BearerFacts {
  clientId: string;
  userId: string;
  /** The user's email (Better Auth's user row), for the ADMIN_EMAILS check. */
  email: string;
  /** The token's `scope`, split. */
  scopes: Array<string>;
  /** The token's `aud` as a list (empty when it has none). */
  audiences: Array<string>;
}

const AudienceSchema = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((aud) => (aud === undefined ? [] : typeof aud === "string" ? [aud] : aud));

/** RFC 7662-style payload of an active token, as Better Auth's provider returns it. */
const ActivePayloadSchema = z.object({
  active: z.literal(true),
  client_id: z.string().min(1),
  sub: z.string().min(1),
  scope: z.string().optional(),
  aud: AudienceSchema,
});

/** The facts of an active token, or null when the payload isn't one (inactive, no user, ...). */
export function bearerFacts(
  payload: unknown,
  email: string | null | undefined,
): BearerFacts | null {
  const parsed = ActivePayloadSchema.safeParse(payload);
  if (!parsed.success || !email?.trim()) {
    return null;
  }
  return {
    clientId: parsed.data.client_id,
    userId: parsed.data.sub,
    email: email.trim(),
    scopes: (parsed.data.scope ?? "").split(" ").filter(Boolean),
    audiences: parsed.data.aud,
  };
}

export type McpBearerDecision =
  | { ok: true; credential: Extract<Credential, { kind: "user-token" }>; scopes: Array<Scope> }
  | { ok: false; description: string };

/**
 * Whether /api/mcp takes this token, as a `user-token` credential with its Remy ID scopes.
 * `registered`: the scopes remy-id-mcp is registered for right now. `resource`: the /api/mcp URL of
 * the target this Worker answers for (requestSite(request).mcpUrl, src/lib/worker-site.ts).
 */
export function mcpBearerDecision(
  facts: BearerFacts,
  registered: ReadonlyArray<string>,
  resource: string,
): McpBearerDecision {
  if (facts.clientId !== REMY_ID_MCP_CLIENT_ID) {
    return { ok: false, description: "This token was issued to another app." };
  }
  if (facts.audiences.length > 0 && !facts.audiences.includes(resource)) {
    return { ok: false, description: "This token is for another resource." };
  }
  const scopes = tokenScopes(facts.scopes).filter((scope) => registered.includes(scope));
  if (scopes.length === 0) {
    return {
      ok: false,
      description: "This token carries no Remy ID scopes: connect again to grant them.",
    };
  }
  return {
    ok: true,
    credential: {
      kind: "user-token",
      userId: facts.userId,
      email: facts.email,
      clientId: facts.clientId,
      scopes,
    },
    scopes,
  };
}

export type CliBearerDecision =
  | { ok: true; credential: Extract<Credential, { kind: "cli-token" }> }
  | { ok: false; description: string };

/**
 * Whether /api/rpc takes this token as a person's command-line sign-in (`bun run admin login`):
 * issued to the target's own command-line client (`<worker>-cli`, src/lib/setup-cli.ts) for no
 * resource (the CLI asks for none, so its access tokens are opaque and name no audience). The
 * person's staff scopes come from the staff check on every request (src/lib/access.ts).
 */
export function cliBearerDecision(facts: BearerFacts | null, site: RemyIdSite): CliBearerDecision {
  if (!facts) {
    return {
      ok: false,
      description: "This sign-in has expired or was revoked: sign in again.",
    };
  }
  if (facts.clientId !== cliClientId(site.target)) {
    return { ok: false, description: "This token was issued to another app." };
  }
  if (facts.audiences.length > 0) {
    return { ok: false, description: "This token is for another resource." };
  }
  return {
    ok: true,
    credential: {
      kind: "cli-token",
      userId: facts.userId,
      email: facts.email,
      clientId: facts.clientId,
    },
  };
}

/**
 * The scopes /api/mcp advertises and asks a connector to request: the OIDC scopes, plus the Remy
 * ID scopes the MCP client is registered for (what `bun run setup mcp` granted it).
 */
export function mcpScopesSupported(registered: ReadonlyArray<string>): Array<string> {
  return [...new Set([...OIDC_SCOPES, ...tokenScopes(registered)])];
}
