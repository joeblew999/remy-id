// When each signing key signs, and what the key job does next (pure: no database, no clock of its
// own), shared by src/lib/keys.ts (the job, keys.list, keys.revoke) and the pages.
//
// How Better Auth's jwt plugin picks the key (better-auth/dist/plugins/jwt/sign.mjs
// resolveSigningKey): the newest `createdAt` among the keys that haven't expired, and it mints one
// itself when none is left, on the first sign after that, in whichever isolate gets there first.
// /api/auth/jwks publishes every key until `expiresAt + jwks.gracePeriod`.
//
// Remy ID keeps that rule and only adds a start time: a key's `createdAt` is the moment it starts
// signing. The jwt plugin's documented `adapter.getJwks` hook (src/lib/jwt-keyring.ts) hands the
// signer only keys whose start has come, and /jwks every key. So the job can put the next key in
// JWKS with a start KEY_PREPUBLISH_HOURS ahead: apps fetch it while the current key still signs,
// and at the start every isolate switches at the same instant without anyone writing anything.
//
//   next     = starts in the future (published, not signing yet)
//   active   = started, no expiry scheduled
//   retiring = started, expires in the future
//   expired  = past expiresAt (published for JWKS_GRACE_DAYS more, then the job deletes it)
// `signing` = the newest started key that hasn't expired: the one the jwt plugin signs with.
import type { KeyTimings } from "./key-spec";

/** What the schedule reads of a `jwks` row: times in milliseconds. */
export interface KeyTimes {
  id: string;
  /** When it starts signing (Better Auth's `createdAt`). */
  createdAt: number;
  expiresAt: number | null;
}

export type KeyPhase = "next" | "active" | "retiring" | "expired";

function live(key: KeyTimes, now: number): boolean {
  return key.expiresAt === null || key.expiresAt > now;
}

function started(key: KeyTimes, now: number): boolean {
  return key.createdAt <= now;
}

/** Oldest first; ties by id, so every run (and every isolate) orders them the same way. */
function byStart(a: KeyTimes, b: KeyTimes): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function keyPhase(key: KeyTimes, now: number): KeyPhase {
  if (!live(key, now)) {
    return "expired";
  }
  if (!started(key, now)) {
    return "next";
  }
  return key.expiresAt === null ? "active" : "retiring";
}

/** The key the jwt plugin signs with now (newest started, unexpired), or null: it would mint one. */
export function signingKeyOf<K extends KeyTimes>(keys: ReadonlyArray<K>, now: number): K | null {
  const candidates = keys.filter((key) => live(key, now) && started(key, now)).sort(byStart);
  return candidates.at(-1) ?? null;
}

/** Whether /api/auth/jwks still publishes the key (the jwt plugin's rule). */
export function isPublished(key: KeyTimes, now: number, timings: KeyTimings): boolean {
  return key.expiresAt === null || key.expiresAt + timings.graceMs > now;
}

/** What one run of the key job does. Every step is idempotent: the same keys give the same plan. */
export interface KeyPlan {
  /** Mint a key that starts signing at this time (`now`: at once). */
  mint: { signsFrom: number } | null;
  /** Move a waiting key's start (no key signs now, or the signer expires before it starts). */
  reschedule: { id: string; signsFrom: number } | null;
  /** Keys a newer key replaced: they expire when their successor started (published for the grace). */
  retire: Array<{ id: string; expiresAt: number }>;
  /** Keys no longer in JWKS, or that never signed and never will: deleted. */
  prune: Array<string>;
}

function plannedStart(signer: KeyTimes, now: number, timings: KeyTimings): number {
  const due = signer.createdAt + timings.rotationMs;
  const start = Math.max(due, now + timings.prepublishMs);
  // A key retired by hand (keys.retire) stops at its expiry: its successor starts then, even if
  // that leaves less than the full prepublish window.
  return signer.expiresAt === null ? start : Math.max(now, Math.min(signer.expiresAt, start));
}

/**
 * The key job's next steps for these keys at `now`:
 * - no key signs → start the earliest waiting key now, or mint one that signs at once;
 * - the signer is due within KEY_PREPUBLISH_HOURS (or retires sooner) and nothing waits → mint the
 *   next key, starting when the signer is due but never sooner than the prepublish window allows;
 * - a waiting key would start after the signer expires → start it when the signer expires;
 * - older started keys still without an expiry → expire them when their successor started;
 * - keys past expiry + grace, never-used expired keys and extra waiting keys → delete.
 */
export function planKeyRotation(
  keys: ReadonlyArray<KeyTimes>,
  now: number,
  timings: KeyTimings,
): KeyPlan {
  const plan: KeyPlan = { mint: null, reschedule: null, retire: [], prune: [] };
  for (const key of keys) {
    const neverSigned = key.expiresAt !== null && key.expiresAt <= key.createdAt;
    if (key.expiresAt !== null && key.expiresAt <= now) {
      if (neverSigned || !isPublished(key, now, timings)) {
        plan.prune.push(key.id);
      }
    }
  }
  const waiting = keys.filter((key) => live(key, now) && !started(key, now)).sort(byStart);
  const [next, ...extra] = waiting;
  // Two runs racing (a cron can arrive twice) may both mint: keep the earliest, drop the rest.
  plan.prune.push(...extra.map((key) => key.id));

  const signer = signingKeyOf(keys, now);
  if (!signer) {
    if (next) {
      plan.reschedule = { id: next.id, signsFrom: now };
    } else {
      plan.mint = { signsFrom: now };
    }
    return plan;
  }

  const startedLive = keys.filter((key) => live(key, now) && started(key, now)).sort(byStart);
  for (let i = 0; i < startedLive.length - 1; i++) {
    const key = startedLive[i];
    const successor = startedLive[i + 1];
    if (key && successor && key.expiresAt === null) {
      plan.retire.push({ id: key.id, expiresAt: successor.createdAt });
    }
  }

  if (next) {
    if (signer.expiresAt !== null && next.createdAt > signer.expiresAt) {
      plan.reschedule = { id: next.id, signsFrom: Math.max(now, signer.expiresAt) };
    }
    return plan;
  }
  const deadline = Math.min(
    signer.createdAt + timings.rotationMs,
    signer.expiresAt ?? Number.POSITIVE_INFINITY,
  );
  if (now >= deadline - timings.prepublishMs) {
    plan.mint = { signsFrom: plannedStart(signer, now, timings) };
  }
  return plan;
}

/** True when the plan changes nothing. */
export function isEmptyPlan(plan: KeyPlan): boolean {
  return (
    plan.mint === null &&
    plan.reschedule === null &&
    plan.retire.length === 0 &&
    plan.prune.length === 0
  );
}
