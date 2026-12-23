// Returns public, non-secret metadata for enabled Remy apps (used by the /account app launcher).
// Staff-only apps are included only when the signed-in user is staff (ADMIN_EMAILS), so the answer
// depends on the session and must never be cached by a shared cache.
import { defineHandler } from "void";
import { getSession } from "void/auth";
import { isAdminEmail } from "../../lib/admin";
import { listLauncherApps } from "../../lib/apps";
import { NO_STORE_HEADERS, remyIdEnv } from "../../lib/rest-admin";

export const GET = defineHandler(async (c) => {
  const env = remyIdEnv(c.env);
  const db = env.DB;
  if (!db) {
    return Response.json({ apps: [] }, { headers: NO_STORE_HEADERS });
  }
  const isStaff = await isAdminEmail(getSession()?.user?.email, env);
  return Response.json(
    { apps: await listLauncherApps(db, { isStaff }) },
    { headers: NO_STORE_HEADERS },
  );
});
