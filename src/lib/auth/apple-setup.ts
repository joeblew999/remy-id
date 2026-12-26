// Sign in with Apple as the setup checklist sees it: which of its values are set, whether Apple
// accepts them, and the words /admin/setup, the setup_status MCP tool and `bun run doctor` show.
// The Worker (setup.status, from its secrets) and the CLI (from NodeWarden through fnox) both call
// this, so a row reads the same everywhere. Never returns the key, only its thumbprint.
import {
  APPLE_ENV,
  appleKeyThumbprint,
  appleSettingsProblems,
  checkApplePrivateKey,
  probeAppleBundleId,
  probeAppleSetup,
  readAppleSettings,
} from "./apple-protocol";
import type { AppleFetch, AppleSettings } from "./apple-protocol";
import { readStringProp } from "../setup/setup-spec";

/** The values Sign in with Apple needs, in the order setup asks for them. */
export const APPLE_REQUIRED_NAMES = [
  APPLE_ENV.servicesId,
  APPLE_ENV.teamId,
  APPLE_ENV.keyId,
  APPLE_ENV.privateKey,
] as const;

export interface AppleSetupFacts {
  state: "enabled" | "partial" | "not_configured";
  configuredKeys: Array<string>;
  missingKeys: Array<string>;
  /** All four values, when present (holds the key: never send it anywhere but Apple). */
  settings: AppleSettings | null;
  /** Bundle IDs with native Sign in with Apple on (the "add app" registry), checked with the key. */
  bundleIds: Array<string>;
  /** Format problems found without asking Apple (wrong-length IDs, a key that isn't P-256). */
  problems: Array<string>;
  /** RFC 7638 thumbprint of the key's public half (safe to show), or null. */
  thumbprint: string | null;
}

/**
 * What is set, from a Worker env or process.env; no network. `bundleIds`: the registry's
 * (src/lib/app-registry.ts registryAppleBundleIds on the Worker, apps.list from the CLI).
 */
export async function appleSetupFacts(
  env: unknown,
  bundleIds: ReadonlyArray<string> = [],
): Promise<AppleSetupFacts> {
  const configuredKeys = APPLE_REQUIRED_NAMES.filter((name) => readStringProp(env, name));
  const missingKeys = APPLE_REQUIRED_NAMES.filter((name) => !readStringProp(env, name));
  const settings = readAppleSettings(env);
  const problems = settings ? appleSettingsProblems(settings) : [];
  const keyProblem = settings ? await checkApplePrivateKey(settings.privateKeyPem) : null;
  if (keyProblem && !problems.includes(keyProblem)) {
    problems.push(keyProblem);
  }
  return {
    state: settings ? "enabled" : configuredKeys.length > 0 ? "partial" : "not_configured",
    configuredKeys,
    missingKeys,
    settings,
    bundleIds: [...bundleIds],
    problems,
    thumbprint: settings ? await appleKeyThumbprint(settings.privateKeyPem) : null,
  };
}

/** Short form for one line: the first 12 characters identify a key well enough to compare. */
export function shortThumbprint(thumbprint: string): string {
  return `${thumbprint.slice(0, 12)}…`;
}

export interface AppleSetupHealth {
  /** e.g. "key a1B2c3D4e5F6… · 1 app": shown next to "ready". */
  detail: string | null;
  /** Set when sign-in can't work as configured (or Apple couldn't be asked). */
  warning: string | null;
  /** Each value Apple was asked about, with its answer, for the CLI's longer report. */
  checks: Array<{ subject: string; ok: boolean; message: string }>;
}

/**
 * Asks Apple whether sign-in can work: the Services ID and return URL (authorize page), a client
 * secret minted from the key, and one for each bundle ID. `probe: false` (anonymous callers)
 * skips Apple and reports only what is set.
 */
export async function appleSetupHealth(
  facts: AppleSetupFacts,
  options: { redirectUri: string; probe: boolean; fetch?: AppleFetch; now?: number },
): Promise<AppleSetupHealth> {
  const { settings } = facts;
  if (!settings) {
    return { detail: null, warning: null, checks: [] };
  }
  const apps =
    facts.bundleIds.length === 0
      ? null
      : `${facts.bundleIds.length} app${facts.bundleIds.length === 1 ? "" : "s"}`;
  const detail =
    [facts.thumbprint ? `key ${shortThumbprint(facts.thumbprint)}` : null, apps]
      .filter(Boolean)
      .join(" · ") || null;
  if (facts.problems.length > 0) {
    return { detail, warning: facts.problems.join(" "), checks: [] };
  }
  if (!options.probe) {
    return { detail, warning: null, checks: [] };
  }
  const probe = await probeAppleSetup(
    { settings, redirectUri: options.redirectUri, now: options.now },
    { fetch: options.fetch },
  );
  const checks: AppleSetupHealth["checks"] = [
    {
      subject: settings.servicesId,
      ok: probe.warning === null,
      message:
        probe.warning ??
        `Apple accepts the Services ID, ${options.redirectUri} and the client secret`,
    },
  ];
  for (const bundleId of facts.bundleIds) {
    const result = await probeAppleBundleId(settings, bundleId, {
      fetch: options.fetch,
      now: options.now,
    });
    checks.push({
      subject: bundleId,
      ok: result === "valid",
      message:
        result === "valid"
          ? "Apple accepts a client secret for this app"
          : result === "invalid_client"
            ? `Apple refuses ${bundleId} (invalid_client): turn on Sign in with Apple for its App ID, grouped with Remy ID's primary App ID.`
            : `Apple couldn't be asked about ${bundleId}; try again.`,
    });
  }
  const failed = checks.filter((check) => !check.ok);
  return {
    detail: failed.length === 0 ? [detail, "Apple accepts it"].filter(Boolean).join(" · ") : detail,
    warning: failed.length === 0 ? null : failed.map((check) => check.message).join(" "),
    checks,
  };
}
