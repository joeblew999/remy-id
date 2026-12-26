// Fixture instances (server/lib/instance.ts), for tests that must hold for any Remy ID, not only ours:
// expectations come from the fixture's derived names, never from our hostnames. Only
// tests/instance.test.ts pins our own instance's names (so our live deploy can't drift).
//
//   ACME  another operator's Remy ID: its own service, a domain inside a parent zone, its own
//         workers.dev subdomain, sender name and Sigillo; the same environment names as ours
//         (production protected, staging not), so CLI tests read as they do for us.
//   ODD   names that say nothing: a protected "live" first, then an unprotected "production", and
//         no workers.dev subdomain, Sigillo or privacy policy. Nothing may lean on a name.
import { defaultTargetOf, instanceTargets } from "../server/lib/setup/deploy-targets";
import type { DeployTarget } from "../server/lib/setup/deploy-targets";
import { parseInstance } from "../server/lib/setup/instance";

export const ACME = parseInstance(
  {
    service: "acme-id",
    domain: "id.example.com",
    zone: "example.com",
    environments: [
      { name: "production", protected: true },
      { name: "staging", protected: false },
    ],
    workersDevSubdomain: "acme",
    secretsOrigin: "https://secrets.example.com",
    privacyUrl: "https://example.com/privacy",
    senderName: "Acme ID",
  },
  "tests/_instance.ts (ACME)",
);

export const ODD = parseInstance(
  {
    service: "odd",
    domain: "odd.test",
    environments: [
      { name: "live", protected: true },
      { name: "production", protected: false },
    ],
  },
  "tests/_instance.ts (ODD)",
);

function targetOf(targets: Readonly<Record<string, DeployTarget>>, name: string): DeployTarget {
  const target = targets[name];
  if (!target) {
    throw new Error(`the fixture has no environment ${name}`);
  }
  return target;
}

export const ACME_TARGETS = instanceTargets(ACME);
export const ACME_PRODUCTION = defaultTargetOf(ACME_TARGETS);
export const ACME_STAGING = targetOf(ACME_TARGETS, "staging");

export const ODD_TARGETS = instanceTargets(ODD);
export const ODD_LIVE = defaultTargetOf(ODD_TARGETS);
export const ODD_PRODUCTION = targetOf(ODD_TARGETS, "production");
