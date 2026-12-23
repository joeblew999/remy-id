// Live Turnstile checks shared by `bun run doctor`, `bun run setup turnstile`, its `-- --remove`
// and `bun run setup:selftest`: is the widget really working, not just "the keys are set"?
//   - the site key the live /sign-in uses (public, from `public.config`, cli/live-config.ts);
//   - whether Cloudflare still accepts a secret key (siteverify with a dummy token: a live key gets
//     "invalid-input-response", a deleted widget's key "invalid-input-secret" — though Cloudflare
//     kept accepting a just-deleted widget's secret for over 30s, so a fresh deletion can lag).
// Never prints a key: callers only see the verdicts.
import { REMY_ID_ORIGINS } from "../src/lib/setup-spec";
import { readLiveConfig } from "./live-config";

export const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type TurnstileSecretProbe = "valid" | "invalid" | "unknown";

/** Cloudflare's verdict on a secret key, from siteverify's error codes for a dummy token. */
export function classifyTurnstileSiteverify(body: unknown): TurnstileSecretProbe {
  const codes =
    typeof body === "object" && body !== null && "error-codes" in body ? body["error-codes"] : null;
  if (!Array.isArray(codes)) {
    return "unknown";
  }
  if (codes.includes("invalid-input-secret") || codes.includes("missing-input-secret")) {
    return "invalid";
  }
  // The secret passed; only the (dummy) token was refused.
  return codes.includes("invalid-input-response") ? "valid" : "unknown";
}

/** Asks Cloudflare whether `secret` belongs to a live Turnstile widget. */
export async function probeTurnstileSecret(secret: string): Promise<TurnstileSecretProbe> {
  try {
    const res = await fetch(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      body: new URLSearchParams({ secret, response: "remy-id-setup-probe" }),
      signal: AbortSignal.timeout(10_000),
    });
    return classifyTurnstileSiteverify(await res.json());
  } catch {
    return "unknown";
  }
}

/** The site key the live /sign-in renders (public.config): null when off, undefined if unreachable. */
export async function liveTurnstileSiteKey(
  origin: string = REMY_ID_ORIGINS[0],
): Promise<string | null | undefined> {
  const live = await readLiveConfig(origin);
  if (!live.ok) {
    return undefined;
  }
  return live.config.turnstileSiteKey || null;
}

/** Polls public.config until `want` holds for the live site key (secret changes take a few seconds). */
export async function waitForLiveTurnstile(
  want: (siteKey: string | null | undefined) => boolean,
  origin: string = REMY_ID_ORIGINS[0],
  attempts = 20,
): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (want(await liveTurnstileSiteKey(origin))) {
      return true;
    }
    await Bun.sleep(3000);
  }
  return false;
}

/** A site key shortened for logs (site keys are public, but long). */
export function shortSiteKey(siteKey: string): string {
  return siteKey.length > 12 ? `${siteKey.slice(0, 12)}…` : siteKey;
}
