// Public, non-secret launcher metadata for enabled Remy apps (account.apps → /account), on Void's
// `db`. Better Auth's `oauthClient` is read from the primary: its writes never move the request's
// bookmark (src/lib/primary-db.ts).
import { oauthClientTable } from "@auth-schema";
import { asc, eq, isNull, or } from "void/db";
import { deriveLaunchUrl, safeParseStringArray } from "./admin";
import { getClientPolicyMap } from "./policy";
import { primaryDb } from "./primary-db";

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
  viewer: LauncherViewer = { isStaff: false },
): Promise<Array<LauncherApp>> {
  const [rows, policyMap] = await Promise.all([
    primaryDb()
      .select({
        clientId: oauthClientTable.clientId,
        name: oauthClientTable.name,
        applicationType: oauthClientTable.applicationType,
        redirectUris: oauthClientTable.redirectUris,
        postLogoutRedirectUris: oauthClientTable.postLogoutRedirectUris,
      })
      .from(oauthClientTable)
      .where(or(eq(oauthClientTable.disabled, false), isNull(oauthClientTable.disabled)))
      .orderBy(asc(oauthClientTable.name)),
    viewer.isStaff ? null : getClientPolicyMap(),
  ]);

  const apps: Array<LauncherApp> = [];
  for (const row of rows) {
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
