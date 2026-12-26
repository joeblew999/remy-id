import { createRemyAuth } from "@joeblew999/remy-id-client/void";
import type { RemyAuth } from "@joeblew999/remy-id-client/void";
import { appTarget } from "../targets";

const cache = new Map<string, RemyAuth>();

export function readBinding(env: unknown, key: string): string | undefined {
  if (typeof env !== "object" || env === null) {
    return undefined;
  }
  const value: unknown = Object.entries(env).find(([k]) => k === key)?.[1];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function getAuth(env?: unknown): RemyAuth {
  const fallback = appTarget(readBinding(env, "REMY_APP_TARGET"));
  const issuer = readBinding(env, "REMY_ID_ISSUER") ?? fallback.issuer;
  const audience = readBinding(env, "REMY_ID_AUDIENCE") ?? fallback.audience;
  const clientId = readBinding(env, "REMY_ID_CLIENT_ID") ?? fallback.clientId;
  const key = `${issuer}|${audience}|${clientId}`;
  let auth = cache.get(key);
  if (!auth) {
    auth = createRemyAuth({ issuer, audience, clientId });
    cache.set(key, auth);
  }
  return auth;
}
