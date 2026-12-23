// Public, non-secret launcher metadata for enabled Remy apps (src/routes/api/apps.ts → /account).
import { deriveLaunchUrl, safeParseStringArray } from "./admin";
import type { D1DatabaseLike } from "./admin";
import { getClientPolicyMap } from "./policy";

interface OAuthClientAppRow {
  clientId: string;
  name: string | null;
  applicationType: string | null;
  redirectUris: string | null;
  postLogoutRedirectUris: string | null;
  disabled: number | boolean | null;
}

export interface LauncherApp {
  clientId: string;
  name: string;
  launchUrl: string;
}

export interface LauncherViewer {
  /** Viewer's email is in ADMIN_EMAILS (same check as the staff-only gate on /oauth2/authorize). */
  isStaff: boolean;
}

/**
 * Enabled web clients with an http(s) launch URL (service and native clients drop out).
 * Staff-only clients are listed only for staff (plans/alignment.md D6): anyone else would get a
 * tile that ends in a 403 at /oauth2/authorize. Without a viewer, staff-only apps are hidden.
 */
export async function listLauncherApps(
  db: D1DatabaseLike,
  viewer: LauncherViewer = { isStaff: false },
): Promise<Array<LauncherApp>> {
  const [res, policyMap] = await Promise.all([
    db
      .prepare(
        "SELECT clientId, name, applicationType, redirectUris, postLogoutRedirectUris, disabled FROM oauthClient WHERE disabled = 0 OR disabled IS NULL ORDER BY name ASC",
      )
      .all<OAuthClientAppRow>(),
    viewer.isStaff ? null : getClientPolicyMap(db),
  ]);

  const apps: Array<LauncherApp> = [];
  for (const row of res.results ?? []) {
    // A native app is opened on the device, not at a URL: its loopback or https redirects are
    // no launch URL.
    if (policyMap?.get(row.clientId) || row.applicationType === "native") {
      continue;
    }
    const launchUrl = deriveLaunchUrl(
      safeParseStringArray(row.postLogoutRedirectUris),
      safeParseStringArray(row.redirectUris),
    );
    if (launchUrl) {
      apps.push({ clientId: row.clientId, name: row.name?.trim() || row.clientId, launchUrl });
    }
  }
  return apps;
}
