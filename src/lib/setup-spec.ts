// Single source of truth for Remy ID's canonical origins, vault folder, and provider callback URLs.
// Imported by the oRPC router (src/app/router.ts), auth config (src/auth.ts), and CLI setup scripts.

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
export const APPLE_TRUSTED_ORIGIN = "https://appleid.apple.com";

export const SOCIAL_PROVIDER_IDS = ["google", "apple"] as const;
export type SocialProviderId = (typeof SOCIAL_PROVIDER_IDS)[number];

export function providerDomains(): Array<string> {
  return REMY_ID_ORIGINS.map((origin) => new URL(origin).host);
}

export function providerRedirectUris(provider: SocialProviderId): Array<string> {
  return REMY_ID_ORIGINS.map((origin) => `${origin}/api/auth/callback/${provider}`);
}

export function providerSecretNames(provider: SocialProviderId): [string, string] {
  if (provider === "google") {
    return ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"];
  }
  return ["APPLE_CLIENT_ID", "APPLE_CLIENT_SECRET"];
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
