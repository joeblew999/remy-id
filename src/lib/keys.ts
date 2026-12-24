// JWKS signing key lifecycle shared by REST (src/routes/api/keys.ts) and oRPC (src/app/routers/keys.ts),
// on Void's `db` (plans/typed-data.md) over Better Auth's `jwksTable` (@auth-schema).
// Metadata only — privateKey is never selected. Retiring uses Authflared's 25-hour grace period.
//
// Status words (plans/alignment.md D4) describe the key's lifecycle from `expiresAt` alone:
//   active   = no expiry scheduled          retiring = expires in the future
//   expired  = expiresAt has passed (no longer used to sign; `keys.prune` deletes it)
// `signing` is separate and mirrors Better Auth's jwt plugin (getLatestKey): new tokens are signed
// with the newest unexpired key — even while it is retiring. Once it expires, Better Auth mints a new
// key on the next sign, so retiring the newest key never leaves Remy ID without a signing key.
// Better Auth mints keys on its own session, so reads go to the D1 primary first
// (src/lib/primary-db.ts): a key minted a moment ago is listed, and can be retired.
//
// Private keys are stored encrypted with BETTER_AUTH_SECRET. A NEW secret (full core-secrets reset)
// can't read them, and Better Auth does not replace an unreadable key by itself: see
// expireKeysForNewSecret in cli/core-secrets-plan.ts. The timings live in src/lib/key-spec.ts.
import { jwksTable } from "@auth-schema";
import { and, db, desc, eq, isNotNull, isNull, lte } from "void/db";
import type { KeyList, KeyPruneResult, SigningKey } from "../contract/admin";
import { AdminError } from "./admin";
import { AUDIT_ACTIONS, KEY_RETIRE_GRACE_HOURS } from "./admin-catalog";
import { logAudit } from "./audit";
import type { RequestMeta } from "./audit";
import { primaryDb } from "./primary-db";

const GRACE_PERIOD_MS = KEY_RETIRE_GRACE_HOURS * 60 * 60 * 1000;

/** What serializeKeys reads of a jwks row: times as Drizzle returns them (Date) or milliseconds. */
export interface JwksRow {
  id: string;
  alg: string | null;
  crv: string | null;
  createdAt: Date | number;
  expiresAt: Date | number | null;
}

/** Every column but the key material. */
const KEY_COLUMNS = {
  id: jwksTable.id,
  alg: jwksTable.alg,
  crv: jwksTable.crv,
  createdAt: jwksTable.createdAt,
  expiresAt: jwksTable.expiresAt,
};

function toMs(raw: Date | number | null): number | null {
  if (raw === null) {
    return null;
  }
  const n = typeof raw === "number" ? raw : raw.getTime();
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

export async function listKeys(): Promise<KeyList> {
  const rows = await primaryDb()
    .select(KEY_COLUMNS)
    .from(jwksTable)
    .orderBy(desc(jwksTable.createdAt));
  return { keys: serializeKeys(rows) };
}

/**
 * Schedules retirement (expiresAt = now + 25h) of an ACTIVE key and returns the refreshed list.
 * Unknown key → 404. A retiring or expired key → 400 (re-retiring would push its expiry out again,
 * or even bring an expired key back to life).
 */
export async function retireKey(
  keyId: string,
  actorEmail: string | null,
  meta?: RequestMeta,
): Promise<KeyList> {
  const row = await primaryDb()
    .select({ id: jwksTable.id, expiresAt: jwksTable.expiresAt })
    .from(jwksTable)
    .where(eq(jwksTable.id, keyId))
    .get();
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
  await db
    .update(jwksTable)
    .set({ expiresAt: new Date(now + GRACE_PERIOD_MS) })
    .where(and(eq(jwksTable.id, keyId), isNull(jwksTable.expiresAt)));
  await logAudit({
    action: AUDIT_ACTIONS.keysRetired,
    actorEmail,
    target: keyId,
    detail: `Scheduled ${KEY_RETIRE_GRACE_HOURS}h grace-period retirement`,
    meta,
  });
  return listKeys();
}

/** Deletes keys whose expiresAt has passed; returns the refreshed list and how many were removed. */
export async function pruneKeys(
  actorEmail: string | null,
  meta?: RequestMeta,
): Promise<KeyPruneResult> {
  const removed = await db
    .delete(jwksTable)
    .where(and(isNotNull(jwksTable.expiresAt), lte(jwksTable.expiresAt, new Date())))
    .returning({ id: jwksTable.id });
  const pruned = removed.length;
  await logAudit({
    action: AUDIT_ACTIONS.keysPruned,
    actorEmail,
    target: "jwks",
    detail: `Removed ${pruned} expired signing ${pruned === 1 ? "key" : "keys"}`,
    meta,
  });
  return { ...(await listKeys()), pruned };
}
