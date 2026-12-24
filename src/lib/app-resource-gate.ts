// Only an app's own clients get tokens for its resource (src/lib/app-resource.ts): another app's
// client, or the MCP connector, asking for `api://<app>` is refused with invalid_target. Otherwise
// any client could get a token the app's API accepts, since the API checks `aud`, not who asked.
//
// The rule is oauth-provider's own per-client resource check (`oauthClientResource` links, which
// apps.add writes for the app's web and native clients), applied to app resources only:
// `enforcePerClientResources` stays off in src/auth.ts so /api/mcp's resource keeps working as it
// is. src/auth.ts runs this in hooks.before at the two places a resource is bound:
// - /oauth2/authorize (and what re-enters it: the resume after sign-in, consent, continue): the code
//   carries the resource to the token request, which then needs none;
// - /oauth2/token: a resource added to a code's redemption, a refresh, or the token exchange.
// Links are read on the D1 primary: apps.add writes them a moment before the app's first sign-in.
import { oauthClientResourceTable } from "@auth-schema";
import type { GenericEndpointContext } from "better-auth";
import { APIError } from "better-auth/api";
import { and, eq, inArray } from "void/db";
import { appIdOfResource } from "./app-resource";
import { primaryDb } from "./primary-db";
import { isRegisteredRedirectUri, stringField, wantsJson } from "./staff-gate";
import type { FetchRedirect } from "./staff-gate";

/** The `resource` values (one, or repeated) of a request query or form body. */
function resourcesIn(source: unknown): Array<string> {
  if (typeof source !== "object" || source === null) {
    return [];
  }
  const value: unknown = Object.getOwnPropertyDescriptor(source, "resource")?.value;
  if (typeof value === "string") {
    return [value];
  }
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** The client a request names: `client_id` in the query or form, else HTTP Basic (RFC 6749 §2.3.1). */
function requestClientId(ctx: GenericEndpointContext): string | null {
  const named = (stringField(ctx.query, "client_id") ?? stringField(ctx.body, "client_id"))?.trim();
  if (named) {
    return named;
  }
  const basic = /^Basic\s+(\S+)$/i.exec(ctx.headers?.get("authorization")?.trim() ?? "");
  if (!basic) {
    return null;
  }
  try {
    const decoded = atob(basic[1]);
    const colon = decoded.indexOf(":");
    return colon > 0 ? decodeURIComponent(decoded.slice(0, colon).replaceAll("+", " ")) : null;
  } catch {
    return null;
  }
}

/** The app's redirect_uri with an RFC 8707 invalid_target error (and RFC 9207 iss). */
function invalidTargetUrl(
  redirectUri: string,
  state: string | undefined,
  issuer: string,
  description: string,
): string {
  const url = new URL(redirectUri);
  url.searchParams.set("error", "invalid_target");
  url.searchParams.set("error_description", description);
  if (state) {
    url.searchParams.set("state", state);
  }
  url.searchParams.set("iss", issuer);
  return url.toString();
}

/**
 * Refuses (invalid_target) a request for an app resource the client isn't linked to: at
 * /oauth2/authorize back to the client's registered redirect_uri (as the provider refuses a bad
 * resource), else a 400. Same contract as the other gates in src/auth.ts's hooks.before: undefined
 * means go on.
 */
export async function enforceAppResources(
  ctx: GenericEndpointContext,
): Promise<FetchRedirect | undefined> {
  if (ctx.path !== "/oauth2/authorize" && ctx.path !== "/oauth2/token") {
    return undefined;
  }
  const requested = [...new Set([...resourcesIn(ctx.query), ...resourcesIn(ctx.body)])].filter(
    (resource) => appIdOfResource(resource) !== null,
  );
  if (requested.length === 0) {
    return undefined;
  }
  const clientId = requestClientId(ctx);
  const linked = clientId
    ? await primaryDb()
        .select({ resourceId: oauthClientResourceTable.resourceId })
        .from(oauthClientResourceTable)
        .where(
          and(
            eq(oauthClientResourceTable.clientId, clientId),
            inArray(oauthClientResourceTable.resourceId, requested),
          ),
        )
    : [];
  const allowed = new Set(linked.map((link) => link.resourceId));
  const refused = requested.filter((resource) => !allowed.has(resource));
  if (refused.length === 0) {
    return undefined;
  }
  const description = `${refused.join(", ")}: only that app's own clients may ask for it.`;
  const redirectUri =
    ctx.path === "/oauth2/authorize"
      ? (stringField(ctx.query, "redirect_uri") ?? stringField(ctx.body, "redirect_uri"))
      : undefined;
  if (clientId && redirectUri && (await isRegisteredRedirectUri(ctx, clientId, redirectUri))) {
    const state = stringField(ctx.query, "state") ?? stringField(ctx.body, "state");
    const url = invalidTargetUrl(redirectUri, state, ctx.context.baseURL, description);
    if (wantsJson(ctx)) {
      return { redirect: true, url };
    }
    throw ctx.redirect(url);
  }
  throw new APIError("BAD_REQUEST", { error: "invalid_target", error_description: description });
}
