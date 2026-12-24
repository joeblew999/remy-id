// JWKS signing key lifecycle shared by oRPC (src/app/routers/keys.ts) and the key job
// (src/crons/signing-keys.ts), on Void's `db` (plans/typed-data.md) over Better Auth's `jwksTable`
// (@auth-schema). Metadata only: privateKey is never selected.
//
// When each key signs is src/lib/key-schedule.ts (a key's `createdAt` is when it starts signing;
// the jwt plugin's keyring hook in src/lib/jwt-keyring.ts keeps keys out of signing until then):
//   next     = published in JWKS, starts signing later (the key job put it there ahead)
//   active   = no expiry scheduled          retiring = expires in the future
//   expired  = expiresAt has passed (no longer used to sign; still in JWKS for JWKS_GRACE_DAYS)
// `signing` mirrors Better Auth's jwt plugin: new tokens are signed with the newest started key
// that hasn't expired, even while it is retiring.
//
// - The key job (rotateSigningKeys, hourly) publishes the next key KEY_PREPUBLISH_HOURS before it
//   signs, retires the one it replaces and deletes keys out of JWKS, so keys rotate every
//   KEY_ROTATION_DAYS and Better Auth never has to mint one lazily mid-request.
// - keys.retire schedules a key's end (25-hour grace); the job publishes its successor, which
//   starts at that moment.
// - keys.revoke (compromise) deletes a key at once: it leaves JWKS, and every token it signed stops
//   verifying. Revoking the signer starts a brand-new key at once.
// Better Auth mints keys on its own session, so reads go to the D1 primary first
// (src/lib/primary-db.ts): a key minted a moment ago is listed, and can be retired.
//
// Private keys are stored encrypted with BETTER_AUTH_SECRET. A NEW secret (full core-secrets reset)
// can't read them, and Better Auth does not replace an unreadable key by itself: see
// expireKeysForNewSecret in cli/core-secrets-plan.ts. The timings live in src/lib/key-spec.ts.
import { jwksTable } from "@auth-schema";
import type { GenericEndpointContext } from "better-auth";
import { createJwk } from "better-auth/plugins";
import { and, db, desc, eq, inArray, isNotNull, isNull, lte } from "void/db";
import { env } from "void/env";
import type { KeyList, KeyPruneResult, SigningKey } from "../contract/admin";
import { AdminError } from "./admin";
import { AUDIT_ACTIONS, KEY_RETIRE_GRACE_HOURS } from "./admin-catalog";
import { logAudit, recordAudit } from "./audit";
import type { AuditNote, RequestMeta } from "./audit";
import { SIGNING_JWKS } from "./jwt-keyring";
import { isEmptyPlan, keyPhase, planKeyRotation, signingKeyOf } from "./key-schedule";
import type { KeyTimes } from "./key-schedule";
import { KEY_TIMINGS } from "./key-spec";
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

function timesOf(row: JwksRow): KeyTimes {
  return { id: row.id, createdAt: toMs(row.createdAt) ?? 0, expiresAt: toMs(row.expiresAt) };
}

/** Newest first; status from the schedule; `signing` on the key the jwt plugin signs with (see header). */
export function serializeKeys(rows: Array<JwksRow>, now = Date.now()): Array<SigningKey> {
  const times = rows.map(timesOf);
  const signer = signingKeyOf(times, now);
  return rows
    .map((row, i) => ({ row, times: times[i] ?? timesOf(row) }))
    .sort((a, b) => b.times.createdAt - a.times.createdAt)
    .map(({ row, times: key }) => ({
      id: row.id,
      alg: row.alg ?? "EdDSA",
      crv: row.crv ?? null,
      createdAt: key.createdAt,
      expiresAt: key.expiresAt,
      status: keyPhase(key, now),
      signing: signer?.id === row.id,
    }));
}

function readKeys(): Promise<Array<JwksRow>> {
  return primaryDb().select(KEY_COLUMNS).from(jwksTable).orderBy(desc(jwksTable.createdAt));
}

export async function listKeys(): Promise<KeyList> {
  return { keys: serializeKeys(await readKeys()) };
}

// ---------------------------------------------------------------------------------------------
// Minting: Better Auth's createJwk, stored by Remy ID with its start time
// ---------------------------------------------------------------------------------------------

/**
 * What createJwk reads of an endpoint context when the plugin's `adapter.createJwk` stores the
 * key: only `context.secretConfig`, the secret it encrypts the private key with (a plain string
 * when only BETTER_AUTH_SECRET is set, as on Remy ID).
 */
function isMintingContext(value: unknown): value is GenericEndpointContext {
  if (typeof value !== "object" || value === null || !("context" in value)) {
    return false;
  }
  const context: unknown = value.context;
  return typeof context === "object" && context !== null && "secretConfig" in context;
}

type JwksInsert = typeof jwksTable.$inferInsert;

/**
 * A new key pair exactly as the jwt plugin makes one (createJwk: key type, curve, private key
 * encrypted with BETTER_AUTH_SECRET), as a row that starts signing at `signsFrom`. Not stored yet:
 * the caller writes it in the same batch as the rest of its change.
 */
async function newKeyRow(signsFrom: number): Promise<JwksInsert> {
  const secret = env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new AdminError(
      500,
      "BETTER_AUTH_SECRET is not set, so no signing key can be made (bun run setup secrets -- --sync).",
    );
  }
  const ctx: unknown = { context: { secretConfig: secret } };
  if (!isMintingContext(ctx)) {
    throw new Error("remy-id: could not build the key-minting context");
  }
  const made = await createJwk(ctx, {
    jwks: SIGNING_JWKS,
    adapter: { createJwk: async (data) => ({ ...data, id: crypto.randomUUID() }) },
  });
  return {
    id: made.id,
    publicKey: made.publicKey,
    privateKey: made.privateKey,
    createdAt: new Date(signsFrom),
    expiresAt: null,
    alg: made.alg ?? null,
    crv: made.crv ?? null,
  };
}

type BatchStatement = Parameters<typeof db.batch>[0][number];

async function runBatch(statements: Array<BatchStatement>): Promise<void> {
  const [first, ...rest] = statements;
  if (first !== undefined) {
    await db.batch([first, ...rest]);
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

// ---------------------------------------------------------------------------------------------
// The key job
// ---------------------------------------------------------------------------------------------

/** What one run of the key job changed (ids only). */
export interface KeyJobResult {
  minted: string | null;
  rescheduled: string | null;
  retired: Array<string>;
  pruned: Array<string>;
}

/**
 * One run of the key job (src/crons/signing-keys.ts): reads every key on the primary, plans
 * (src/lib/key-schedule.ts) and applies the plan in one batch, then audits what changed. Running
 * it twice in a row changes nothing the second time.
 */
export async function rotateSigningKeys(now = Date.now()): Promise<KeyJobResult> {
  const plan = planKeyRotation((await readKeys()).map(timesOf), now, KEY_TIMINGS);
  const result: KeyJobResult = {
    minted: null,
    rescheduled: plan.reschedule?.id ?? null,
    retired: plan.retire.map((r) => r.id),
    pruned: plan.prune,
  };
  if (isEmptyPlan(plan)) {
    return result;
  }
  const minted = plan.mint ? await newKeyRow(plan.mint.signsFrom) : null;
  result.minted = minted?.id ?? null;
  const statements: Array<BatchStatement> = [];
  if (plan.prune.length > 0) {
    statements.push(db.delete(jwksTable).where(inArray(jwksTable.id, plan.prune)));
  }
  for (const retire of plan.retire) {
    statements.push(
      db
        .update(jwksTable)
        .set({ expiresAt: new Date(retire.expiresAt) })
        .where(and(eq(jwksTable.id, retire.id), isNull(jwksTable.expiresAt))),
    );
  }
  if (plan.reschedule) {
    statements.push(
      db
        .update(jwksTable)
        .set({ createdAt: new Date(plan.reschedule.signsFrom) })
        .where(eq(jwksTable.id, plan.reschedule.id)),
    );
  }
  if (minted) {
    statements.push(db.insert(jwksTable).values(minted));
  }
  await runBatch(statements);

  if (minted && plan.mint) {
    const at = plan.mint.signsFrom;
    await logAudit({
      action: AUDIT_ACTIONS.keysPublished,
      target: minted.id,
      detail:
        at <= now
          ? "Key job: no key was signing, so a new signing key signs from now"
          : `Key job: published the next signing key; it signs from ${iso(at)}`,
    });
  }
  if (plan.reschedule) {
    await logAudit({
      action: AUDIT_ACTIONS.keysPublished,
      target: plan.reschedule.id,
      detail: `Key job: the next signing key now signs from ${iso(plan.reschedule.signsFrom)}`,
    });
  }
  for (const retire of plan.retire) {
    await logAudit({
      action: AUDIT_ACTIONS.keysRetired,
      target: retire.id,
      detail: `Key job: replaced by a newer key; stopped signing ${iso(retire.expiresAt)}`,
    });
  }
  if (plan.prune.length > 0) {
    const n = plan.prune.length;
    await logAudit({
      action: AUDIT_ACTIONS.keysPruned,
      target: "jwks",
      detail: `Key job: removed ${n} signing ${n === 1 ? "key" : "keys"} no longer in JWKS`,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Staff actions
// ---------------------------------------------------------------------------------------------

/**
 * Schedules retirement (expiresAt = now + 25h) of an ACTIVE key and returns the refreshed list.
 * Unknown key → 404. A retiring or expired key → 400 (re-retiring would push its expiry out again,
 * or even bring an expired key back to life). The key job publishes its successor.
 */
export async function retireKey(
  keyId: string,
  actorEmail: string | null,
  meta?: RequestMeta,
  note?: AuditNote,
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
  if (currentExpiry !== null && currentExpiry <= now) {
    throw new AdminError(400, `Signing key ${keyId} has already expired.`);
  }
  if (currentExpiry !== null) {
    throw new AdminError(
      400,
      `Signing key ${keyId} is already retiring (expires ${iso(currentExpiry)}).`,
    );
  }
  await db
    .update(jwksTable)
    .set({ expiresAt: new Date(now + GRACE_PERIOD_MS) })
    .where(and(eq(jwksTable.id, keyId), isNull(jwksTable.expiresAt)));
  await recordAudit(note, {
    action: AUDIT_ACTIONS.keysRetired,
    actorEmail,
    target: keyId,
    detail: `Scheduled ${KEY_RETIRE_GRACE_HOURS}h grace-period retirement`,
    meta,
  });
  return listKeys();
}

/**
 * Revokes a key at once (a compromised key): its row is deleted, private half included, so
 * /api/auth/jwks stops publishing it on the next request and every token it signed stops
 * verifying. Revoking the key that signs starts a brand-new key now (and drops a key waiting to
 * start, made alongside it), so Remy ID never signs with a key from before the revoke and never
 * waits for Better Auth's lazy mint. Unknown key → 404.
 */
export async function revokeKey(
  keyId: string,
  actorEmail: string | null,
  meta?: RequestMeta,
  note?: AuditNote,
): Promise<KeyList> {
  const now = Date.now();
  const keys = (await readKeys()).map(timesOf);
  if (!keys.some((key) => key.id === keyId)) {
    throw new AdminError(404, `Signing key not found: ${keyId}`);
  }
  const wasSigning = signingKeyOf(keys, now)?.id === keyId;
  const remaining = keys.filter((key) => key.id !== keyId);
  const replace = wasSigning || signingKeyOf(remaining, now) === null;
  const waiting = replace
    ? remaining.filter((key) => keyPhase(key, now) === "next").map((key) => key.id)
    : [];
  const fresh = replace ? await newKeyRow(now) : null;
  const statements: Array<BatchStatement> = [
    db.delete(jwksTable).where(inArray(jwksTable.id, [keyId, ...waiting])),
  ];
  if (fresh) {
    statements.push(db.insert(jwksTable).values(fresh));
  }
  await runBatch(statements);
  const words = [`Revoked signing key ${keyId}: removed from JWKS at once`];
  if (fresh) {
    words.push(`new signing key ${fresh.id} signs from now`);
  }
  if (waiting.length > 0) {
    words.push(`dropped the next key ${waiting.join(", ")}`);
  }
  await recordAudit(note, {
    action: AUDIT_ACTIONS.keysRevoked,
    actorEmail,
    target: keyId,
    detail: words.join("; "),
    meta,
  });
  return listKeys();
}

/** Deletes keys whose expiresAt has passed; returns the refreshed list and how many were removed. */
export async function pruneKeys(
  actorEmail: string | null,
  meta?: RequestMeta,
  note?: AuditNote,
): Promise<KeyPruneResult> {
  const removed = await db
    .delete(jwksTable)
    .where(and(isNotNull(jwksTable.expiresAt), lte(jwksTable.expiresAt, new Date())))
    .returning({ id: jwksTable.id });
  const pruned = removed.length;
  await recordAudit(note, {
    action: AUDIT_ACTIONS.keysPruned,
    actorEmail,
    target: "jwks",
    detail: `Removed ${pruned} expired signing ${pruned === 1 ? "key" : "keys"}`,
    meta,
  });
  return { ...(await listKeys()), pruned };
}
