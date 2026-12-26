// Claude Code's loopback callbacks belong to the MCP connector's client only (plans/native-apps.md,
// "Redirects for web clients"). @better-auth/oauth-provider's allowInsecureRedirectUri sees the URL
// but not the client, so on a production Remy ID src/auth.ts lets those two http URLs through for
// every web client, and this hook (hooks.before on /oauth2/authorize, which sign-in resume, consent
// and continue all re-enter) refuses them for any web client other than remy-id-mcp. Registration
// refuses them too (src/lib/admin.ts validateRedirectUri); this covers clients stored before that.
// Native clients are untouched: their loopback redirects never reach allowInsecureRedirectUri.
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import { MCP_LOOPBACK_REDIRECT_URIS } from "./admin";
import { REMY_ID_MCP_CLIENT_ID } from "../setup/setup-spec";
import { stringField } from "./staff-gate";

export const MCP_CALLBACK_REFUSAL =
  "Redirect URI must use HTTPS: http://localhost callbacks are for remy-id-mcp only on this Remy ID";

/** Throws invalid_request for a web client other than remy-id-mcp asking for an MCP callback. */
export async function refuseForeignMcpCallback(
  ctx: GenericEndpointContext,
  local: boolean,
): Promise<void> {
  if (local) {
    return;
  }
  const redirectUri = stringField(ctx.query, "redirect_uri");
  const clientId = stringField(ctx.query, "client_id")?.trim();
  if (
    !redirectUri ||
    !clientId ||
    clientId === REMY_ID_MCP_CLIENT_ID ||
    !MCP_LOOPBACK_REDIRECT_URIS.includes(redirectUri)
  ) {
    return;
  }
  const client = await ctx.context.adapter.findOne<{ applicationType?: unknown }>({
    model: "oauthClient",
    where: [{ field: "clientId", value: clientId }],
  });
  if (client?.applicationType !== "web") {
    return;
  }
  throw new APIError("BAD_REQUEST", {
    error: "invalid_request",
    error_description: MCP_CALLBACK_REFUSAL,
    message: MCP_CALLBACK_REFUSAL,
  });
}
