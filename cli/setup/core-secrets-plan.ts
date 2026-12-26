// Pure parts of the core-secrets wizard (no Bun, no subprocesses), so tests can load them:
// what a NEW BETTER_AUTH_SECRET changes, when setup makes one, and the SQL text `void db execute`
// needs to reach D1 while the Worker refuses every request (cli/core-secrets.ts runs it).
import type { D1DatabaseLike } from "../cloudflare/d1";
import { AUDIT_ACTIONS } from "../../server/lib/admin/admin-catalog";
import { JWKS_GRACE_DAYS, NEW_SECRET_KEYS_DETAIL } from "../../server/lib/auth/key-spec";

/**
 * What a NEW BETTER_AUTH_SECRET does, printed by `-- --remove` (full) and when setup makes one.
 * The core-secrets removeNote in src/lib/setup-checklist.ts tells Web and MCP the same.
 */
export const NEW_SECRET_EFFECTS = [
  "Everyone is signed out of Remy ID (sessions are signed with the secret) and signs in again.",
  `Every signing key is expired before the new secret goes live, because their private keys are encrypted with the old one: new tokens get a new key (kid), and /jwks keeps the old public keys for ${JWKS_GRACE_DAYS} days, so tokens apps already hold still verify.`,
  "OAuth clients keep working: client secrets and app access/refresh tokens are stored as hashes, not with the secret, so no app (remy-workforce, the MCP connector...) needs a new client secret.",
] as const;

/** What `bun run setup secrets` does with BETTER_AUTH_SECRET. */
export type AuthSecretStep =
  /** NodeWarden and the Worker both have it: nothing to do. */
  | { kind: "keep" }
  /** Push NodeWarden's value (same secret: sessions, signing keys and tokens survive). */
  | { kind: "sync" }
  /**
   * NodeWarden has none: make a NEW secret, expiring every signing key first. `replacesLive`: the
   * Worker still signs with an old one, so keys it makes while the new one rolls out need a second
   * pass once the new one answers.
   */
  | { kind: "new"; replacesLive: boolean };

export function authSecretStep(state: {
  inVault: boolean;
  onWorker: boolean;
  forceSync: boolean;
}): AuthSecretStep {
  if (!state.inVault) {
    return { kind: "new", replacesLive: state.onWorker };
  }
  return state.onWorker && !state.forceSync ? { kind: "keep" } : { kind: "sync" };
}

/** Comma-separated emails, trimmed and lower-cased; null if any entry isn't an email. */
export function parseAdminEmails(raw: string): string | null {
  const emails = raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (emails.length === 0 || emails.some((e) => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(e))) {
    return null;
  }
  return emails.join(",");
}

/** `text` as one "- " bullet, wrapped at `width` under `indent`. */
export function bulletLines(text: string, indent: string, width = 96): Array<string> {
  const lines: Array<string> = [];
  let line = `${indent}- `;
  for (const word of text.split(" ")) {
    if (line.length + word.length > width && line.trim() !== "-") {
      lines.push(line.trimEnd());
      line = `${indent}  `;
    }
    line += `${word} `;
  }
  lines.push(line.trimEnd());
  return lines;
}

/** One bound value as an SQL literal: `void db execute` takes SQL text, not parameters. */
export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "boolean") {
    return value ? "1" : "0";
  }
  if (typeof value === "string") {
    return `'${value.replaceAll("'", "''")}'`;
  }
  throw new Error(`Can't write a ${typeof value} as an SQL literal`);
}

/**
 * `query` with each `?` replaced by the next value as a literal. Only for remy-id's own statements,
 * which never have a `?` inside a quoted string.
 */
export function inlineSql(query: string, values: ReadonlyArray<unknown>): string {
  let next = 0;
  const sql = query.replaceAll("?", () => {
    if (next >= values.length) {
      throw new Error(`More ? than values in: ${query}`);
    }
    const literal = sqlLiteral(values[next]);
    next += 1;
    return literal;
  });
  if (next !== values.length) {
    throw new Error(`Fewer ? than values in: ${query}`);
  }
  return sql;
}

/** Rows of the first statement in `void db execute --json` output. */
export function firstStatementRows(stdout: string): Array<unknown> {
  const parsed: unknown = JSON.parse(stdout);
  const first: unknown = Array.isArray(parsed) ? parsed[0] : undefined;
  return typeof first === "object" &&
    first !== null &&
    "results" in first &&
    Array.isArray(first.results)
    ? first.results
    : [];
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
    // The Worker refuses requests meanwhile, so the audit row is written here too.
    await db
      .prepare(
        "INSERT INTO audit_log (id, action, actorEmail, target, detail, createdAt) VALUES (?, ?, ?, 'jwks', ?, ?)",
      )
      .bind(
        crypto.randomUUID(),
        AUDIT_ACTIONS.keysRetired,
        actorEmail,
        `${NEW_SECRET_KEYS_DETAIL} (${ids.length})`,
        now,
      )
      .run();
  }
  return ids;
}
