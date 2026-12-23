// Single source of truth for Remy ID's canonical origins, vault folder, and provider callback URLs.
// Imported by the oRPC router (src/app/router.ts) and CLI setup scripts (cli/*.ts) so nothing drifts.

export const REMY_ID_VAULT_FOLDER = "Projects/remy-id";
export const REMY_ID_APP_NAME = "Remy ID";
export const REMY_ID_CLIENT_NAME = "remy-id";
export const REMY_ID_PRIMARY_HOST = "remy-id.ubuntusoftware.net";
export const REMY_ID_WORKERS_HOST = "remy-id.gedw99.workers.dev";
export const REMY_ID_ORIGINS = [
  `https://${REMY_ID_PRIMARY_HOST}`,
  `https://${REMY_ID_WORKERS_HOST}`,
] as const;
export const REMY_ID_ISSUER = `${REMY_ID_ORIGINS[0]}/api/auth`;

export function providerRedirectUris(provider: "google" | "apple"): Array<string> {
  return REMY_ID_ORIGINS.map((origin) => `${origin}/api/auth/callback/${provider}`);
}

export function readStringProp(obj: unknown, key: string): string {
  if (typeof obj !== "object" || obj === null || !(key in obj)) {
    return "";
  }
  const value = Reflect.get(obj, key);
  return typeof value === "string" ? value.trim() : "";
}

export function hasNonEmptyStringProp(obj: unknown, key: string): boolean {
  return readStringProp(obj, key).length > 0;
}
