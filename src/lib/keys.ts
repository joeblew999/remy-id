// JWKS signing key lifecycle shared by REST (src/routes/api/keys.ts) and oRPC (src/app/routers/keys.ts).
// Metadata only — privateKey is never selected. Retiring uses Authflared's 25-hour grace period.
//
// Status words (plans/alignment.md D4) describe the key's lifecycle from `expiresAt` alone:
//   active   = no expiry scheduled          retiring = expires in the future
//   expired  = expiresAt has passed (no longer used to sign; `keys.prune` deletes it)
// `signing` is separate and mirrors Better Auth's jwt plugin (getLatestKey): new tokens are signed
// with the newest unexpired key — even while it is retiring. Once it expires, Better Auth mints a new
// key on the next sign, so retiring the newest key never leaves Remy ID without a signing key.
//
// Private keys are stored encrypted with BETTER_AUTH_SECRET. A NEW secret (full core-secrets reset)
// can't read them, and Better Auth does not replace an unreadable key by itself: see
// expireKeysForNewSecret below.
import type { KeyList, KeyPruneResult, SigningKey } from "../contract/admin";
import { AdminError } from "./admin";
import type { D1DatabaseLike } from "./admin";
import { AUDIT_ACTIONS, KEY_RETIRE_GRACE_HOURS } from "./admin-catalog";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";

const GRACE_PERIOD_MS = KEY_RETIRE_GRACE_HOURS * 60 * 60 * 1000;

/**
 * How long /api/auth/jwks keeps publishing a key's public half after it expired (src/auth.ts passes
 * it to the jwt plugin as `jwks.gracePeriod`), so tokens signed before then still verify in other
 * Remy apps. Longer than any token Remy ID signs (id_token 10 h, JWT access token 1 h).
 */
export const JWKS_GRACE_DAYS = 30;
export const JWKS_GRACE_SECONDS = JWKS_GRACE_DAYS * 24 * 60 * 60;

/** Audit detail for expireKeysForNewSecret. */
export const NEW_SECRET_KEYS_DETAIL =
  "Expired every signing key at once: a new BETTER_AUTH_SECRET can't decrypt their private keys";

interface JwksRow {
  id: string;
  alg: string | null;
  crv: string | null;
  createdAt: number | string;
  expiresAt: number | string | null;
}

function toMs(raw: number | string | null): number | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function keyStatus(expiresAt: number | null, now: number): SigningKey["status"] {
  if (expiresAt === null) {
    return "active";
  }
  return expiresAt <= now ? "expired" : "retiring";
}

/** Newest first; status from expiresAt; `signing` on the newest unexpired key (see header). */
export function serializeKeys(rows: Array<JwksRow>, now = Date.now()): Array<SigningKey> {
  const sorted = [...rows].sort((a, b) => (toMs(b.createdAt) ?? 0) - (toMs(a.createdAt) ?? 0));
  let foundSigning = false;
  return sorted.map((row) => {
    const createdAt = toMs(row.createdAt) ?? 0;
    const expiresAt = toMs(row.expiresAt);
    const status = keyStatus(expiresAt, now);
    const signing = !foundSigning && status !== "expired";
    if (signing) {
      foundSigning = true;
    }
    return {
      id: row.id,
      alg: row.alg ?? "EdDSA",
      crv: row.crv ?? null,
      createdAt,
      expiresAt,
      status,
      signing,
    };
  });
}

export async function listKeys(db: D1DatabaseLike): Promise<KeyList> {
  const res = await db
    .prepare("SELECT id, alg, crv, createdAt, expiresAt FROM jwks ORDER BY createdAt DESC")
    .all<JwksRow>();
  return { keys: serializeKeys(res.results ?? []) };
}

/**
 * Schedules retirement (expiresAt = now + 25h) of an ACTIVE key and returns the refreshed list.
 * Unknown key → 404. A retiring or expired key → 400 (re-retiring would push its expiry out again,
 * or even bring an expired key back to life).
 */
export async function retireKey(
  db: D1DatabaseLike,
  keyId: string,
  actorEmail: string | null,
  meta?: RequestMeta,
): Promise<KeyList> {
  const row = await db
    .prepare("SELECT id, expiresAt FROM jwks WHERE id = ?")
    .bind(keyId)
    .first<{ id: string; expiresAt: number | string | null }>();
  if (!row) {
    throw new AdminError(404, `Signing key not found: ${keyId}`);
  }
  const now = Date.now();
  const currentExpiry = toMs(row.expiresAt);
  const status = keyStatus(currentExpiry, now);
  if (status === "expired") {
    throw new AdminError(400, `Signing key ${keyId} has already expired.`);
  }
  if (status === "retiring" && currentExpiry !== null) {
    throw new AdminError(
      400,
      `Signing key ${keyId} is already retiring (expires ${new Date(currentExpiry).toISOString()}).`,
    );
  }
  const expiresAt = now + GRACE_PERIOD_MS;
  await db
    .prepare("UPDATE jwks SET expiresAt = ? WHERE id = ? AND expiresAt IS NULL")
    .bind(expiresAt, keyId)
    .run();
  await logAudit(db, {
    action: AUDIT_ACTIONS.keysRetired,
    actorEmail,
    target: keyId,
    detail: `Scheduled ${KEY_RETIRE_GRACE_HOURS}h grace-period retirement`,
    meta,
  });
  return listKeys(db);
}

/** Deletes keys whose expiresAt has passed; returns the refreshed list and how many were removed. */
export async function pruneKeys(
  db: D1DatabaseLike,
  actorEmail: string | null,
  meta?: RequestMeta,
): Promise<KeyPruneResult> {
  const removed = await db
    .prepare("DELETE FROM jwks WHERE expiresAt IS NOT NULL AND expiresAt <= ? RETURNING id")
    .bind(Date.now())
    .all<{ id: string }>();
  const pruned = removed.results?.length ?? 0;
  await logAudit(db, {
    action: AUDIT_ACTIONS.keysPruned,
    actorEmail,
    target: "jwks",
    detail: `Removed ${pruned} expired signing ${pruned === 1 ? "key" : "keys"}`,
    meta,
  });
  return { ...(await listKeys(db)), pruned };
}

/**
 * Expires every key that can still sign (expiresAt unset or in the future) as of `now`, for a NEW
 * BETTER_AUTH_SECRET: `bun run setup secrets` runs it on D1 before the new secret goes live (after a
 * full `-- --remove`). Returns the ids it expired; logs one audit event when there were any.
 *
 * Why: Better Auth's jwt plugin keeps signing with the newest unexpired key, decrypting its private
 * half with BETTER_AUTH_SECRET. Under a new secret that fails ("Failed to decrypt private key") and
 * it does NOT mint a replacement, so every code exchange and refresh in every Remy app answers 500.
 * Once no key is live it mints a fresh one under the new secret on the next token. The expired keys
 * stay in the table, so /api/auth/jwks keeps publishing their public halves for JWKS_GRACE_DAYS and
 * tokens other apps already hold keep verifying. Keys that had already expired keep their expiry.
 */
export async function expireKeysForNewSecret(
  db: D1DatabaseLike,
  actorEmail: string | null,
  now = Date.now(),
): Promise<Array<string>> {
  const expired = await db
    .prepare("UPDATE jwks SET expiresAt = ? WHERE expiresAt IS NULL OR expiresAt > ? RETURNING id")
    .bind(now, now)
    .all<{ id: string }>();
  const ids = (expired.results ?? []).map((row) => row.id);
  if (ids.length > 0) {
    await logAudit(db, {
      action: AUDIT_ACTIONS.keysRetired,
      actorEmail,
      target: "jwks",
      detail: `${NEW_SECRET_KEYS_DETAIL} (${ids.length})`,
    });
  }
  return ids;
}
