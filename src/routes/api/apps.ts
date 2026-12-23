// Returns public, non-secret metadata for enabled Remy apps (used by the /account app launcher).
import { defineHandler } from "void";
import { deriveLaunchUrl, safeParseStringArray } from "../../lib/admin";
import type { RemyIdEnv } from "../../lib/admin";

interface OAuthClientAppRow {
  clientId: string;
  name: string | null;
  redirectUris: string | null;
  postLogoutRedirectUris: string | null;
  disabled: number | boolean | null;
}

export const GET = defineHandler(async (c) => {
  const env = c.env as unknown as RemyIdEnv;
  const db = env.DB;
  if (!db) {
    return Response.json({ apps: [] });
  }
  const res = await db
    .prepare(
      "SELECT clientId, name, redirectUris, postLogoutRedirectUris, disabled FROM oauthClient WHERE disabled = 0 OR disabled IS NULL ORDER BY name ASC",
    )
    .all<OAuthClientAppRow>();

  const rows = res.results ?? [];
  const apps = rows
    .map((row) => {
      const redirectUris = safeParseStringArray(row.redirectUris);
      const postLogoutRedirectUris = safeParseStringArray(row.postLogoutRedirectUris);
      return {
        clientId: row.clientId,
        name: row.name?.trim() || row.clientId,
        launchUrl: deriveLaunchUrl(postLogoutRedirectUris, redirectUris),
      };
    })
    .filter((app) => Boolean(app.launchUrl));

  return Response.json({ apps });
});
