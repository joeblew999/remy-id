// Turnstile's keys, read back from Cloudflare (plans/product.md stage 3): the target's widget is
// named after its Worker (remy-id, remy-id-staging), and Cloudflare gives its secret to the token
// that may read it (`GET /accounts/{a}/challenges/widgets/{sitekey}`; the list leaves it out). So
// the keys need no copy in the secrets store: `bun run setup turnstile`, the doctor and the
// selftest read them from the widget each time.
//
// Installs from before keep working. A stored TURNSTILE_SITE_KEY is tolerated: when no widget has
// the target's name, the widget with that site key is the target's (an install pointed at a shared
// widget by hand keeps it, and remove leaves it alone, cli/setup-remove.ts), and a stored pair is
// used only when Cloudflare can't be asked. Nothing writes the keys to the store any more, and
// remove still takes a stored pair away. No Bun-only APIs: tests run it against the fake Cloudflare.
import { listAll, str } from "./cloudflare-api";
import type { CfApi } from "./cloudflare-api";

export interface TurnstileKeys {
  readonly sitekey: string;
  readonly secret: string;
}

export type WidgetRead =
  | (TurnstileKeys & {
      readonly kind: "widget";
      readonly name: string;
      /** Found by the target's name, or by the stored site key (an install from before). */
      readonly via: "name" | "stored-site-key";
    })
  | { readonly kind: "absent" }
  | { readonly kind: "unknown"; readonly reason: string; readonly refused: boolean };

const widgetsPath = (api: CfApi) =>
  `/accounts/${encodeURIComponent(api.account)}/challenges/widgets`;

/** Cloudflare refused for want of a permission (the reason starts "HTTP 401" or "HTTP 403"). */
function refusedReason(reason: string): boolean {
  return /^HTTP 40[13]\b/.test(reason);
}

/**
 * The target's widget with its secret: the one named `name`, else the one whose site key the store
 * holds (`storedSiteKey`), else absent; unknown when Cloudflare can't be asked.
 */
export async function readTurnstileWidget(
  api: CfApi,
  name: string,
  storedSiteKey?: string | null,
): Promise<WidgetRead> {
  const listed = await listAll(api, widgetsPath(api));
  if ("error" in listed) {
    return { kind: "unknown", reason: listed.error, refused: refusedReason(listed.error) };
  }
  const byName = listed.items.find((w) => str(w, "name") === name);
  const byKey = storedSiteKey
    ? listed.items.find((w) => str(w, "sitekey") === storedSiteKey)
    : undefined;
  const found = byName ?? byKey;
  if (!found) {
    return { kind: "absent" };
  }
  const sitekey = str(found, "sitekey");
  const res = await api.request("GET", `${widgetsPath(api)}/${encodeURIComponent(sitekey)}`);
  const secret = res.ok ? str(res.result, "secret") : "";
  if (!res.ok || !secret) {
    const reason = res.ok
      ? `Cloudflare gave no secret for the widget "${str(found, "name")}"`
      : `HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}`;
    return { kind: "unknown", reason, refused: refusedReason(reason) };
  }
  return {
    kind: "widget",
    sitekey,
    secret,
    name: str(found, "name"),
    via: byName ? "name" : "stored-site-key",
  };
}

/** A new managed widget named `name` for these hostnames, with its keys. */
export async function createTurnstileWidget(
  api: CfApi,
  name: string,
  domains: ReadonlyArray<string>,
): Promise<TurnstileKeys | { readonly error: string; readonly refused: boolean }> {
  const res = await api.request("POST", widgetsPath(api), {
    body: { name, domains, mode: "managed", region: "world" },
  });
  const keys = { sitekey: str(res.result, "sitekey"), secret: str(res.result, "secret") };
  if (!res.ok || !keys.sitekey || !keys.secret) {
    const reason = res.ok
      ? "Cloudflare's answer was missing the site key or the secret"
      : `HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}`;
    return { error: reason, refused: refusedReason(reason) };
  }
  return keys;
}

/** The keys a store holds, when it holds both. */
export function storedTurnstileKeys(
  env: Readonly<Record<string, string | undefined>>,
): TurnstileKeys | null {
  const sitekey = env.TURNSTILE_SITE_KEY?.trim();
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  return sitekey && secret ? { sitekey, secret } : null;
}
