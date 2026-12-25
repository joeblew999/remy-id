// A person's passkeys (oRPC account.passkeys.*; plans/product.md stage 8). Better Auth's passkey
// plugin runs the WebAuthn ceremonies under /api/auth (src/auth.ts): adding one from /account
// (a fresh sign-in, at most PASSKEY_LIMIT) and signing in with one on /sign-in. Listing, naming and
// removing are here, behind the contract, like the other sign-in methods (src/lib/account-methods.ts):
//
// - A passkey is a way in: disconnecting the last provider is allowed while one is left, and the
//   last passkey can't be removed while it is the only way in (no link, email codes unusable).
// - Removing one needs a fresh sign-in (FRESH_SIGN_IN_HOURS), as disconnecting a method does;
//   naming one doesn't.
// - The person is told by email when one is added (src/auth.ts's after hook) or removed
//   (src/lib/account-notices.ts), and each change is audited.
//
// Reads go to the D1 primary (primaryDb): Better Auth writes passkeys on its own session, and a
// stale list could let the last way in go. Every query is on the passkey table's userId or
// credentialID index; one person's list is bounded (PASSKEYS_READ_MAX).
import { passkeyTable, userTable } from "@auth-schema";
import { getAuthenticatorName } from "@better-auth/passkey";
import { APIError } from "better-auth/api";
import { and, asc, db, eq } from "void/db";
import { logger } from "void/log";
import { canRemovePasskey, passkeyCount, waysIn } from "./account-methods";
import { noticeLocale, tellPerson } from "./account-notices";
import { AccountRefusal } from "./account-refusal";
import type { RemyIdEnv } from "./admin";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { logAudit, recordAudit } from "./audit";
import type { AuditNote, RequestMeta } from "./audit";
import { FRESH_SIGN_IN_HOURS, isFreshSignIn } from "./identity-lifecycle";
import { PASSKEY_ERROR, PASSKEY_LIMIT, PASSKEYS_READ_MAX } from "./passkey-types";
import type { PasskeyBlocker } from "./passkey-types";
import { primaryDb } from "./primary-db";

// ---------------------------------------------------------------------------------------------
// The server's words (/account words each case in the person's language)
// ---------------------------------------------------------------------------------------------

export const PASSKEY_MESSAGES = {
  stale_sign_in: `For your safety, sign in again before removing a passkey: this device signed in more than ${FRESH_SIGN_IN_HOURS} hours ago.`,
  last_way_in: "This passkey is your only way into your account: add another sign-in method first.",
  not_found: "That passkey isn't on your account.",
  limit: `You can have at most ${PASSKEY_LIMIT} passkeys. Remove one before you add another.`,
} as const;

// ---------------------------------------------------------------------------------------------
// The add ceremony's checks and notice (src/auth.ts hooks)
// ---------------------------------------------------------------------------------------------

/**
 * Refuses a new passkey for a person who already has PASSKEY_LIMIT (Better Auth's APIError; the
 * page words its code, PASSKEY_LIMIT, in the person's language).
 */
export async function refusePasskeyLimit(userId: string): Promise<void> {
  if ((await passkeyCount(primaryDb(), userId)) < PASSKEY_LIMIT) {
    return;
  }
  throw new APIError("BAD_REQUEST", { code: PASSKEY_ERROR.limit, message: PASSKEY_MESSAGES.limit });
}

/**
 * After a passkey was added (Better Auth's verify-registration answered): the person is told by
 * email and it is audited. Never throws: the passkey is already there.
 */
export async function noticePasskeyAdded(
  env: unknown,
  added: { userId: string; email: string; name: string | null; meta: RequestMeta },
): Promise<void> {
  try {
    tellPerson({ env }, await noticeLocale(added.userId), [
      { kind: "passkey-added", to: added.email, email: added.email },
    ]);
    await logAudit({
      action: AUDIT_ACTIONS.passkeyAdded,
      actorEmail: added.email.toLowerCase(),
      target: "passkey",
      detail: `Added a passkey${added.name ? ` named "${added.name}"` : ""} to ${added.email}`,
      meta: added.meta,
    });
  } catch (error) {
    logger.error("remy-id: could not record an added passkey", { error });
  }
}

/** Whose passkey a credential id is (a failed passkey sign-in's audit row), or null. */
export async function passkeyOwnerEmail(credentialId: string | null): Promise<string | null> {
  if (!credentialId) {
    return null;
  }
  try {
    const row = await db
      .select({ email: userTable.email })
      .from(passkeyTable)
      .innerJoin(userTable, eq(userTable.id, passkeyTable.userId))
      .where(eq(passkeyTable.credentialID, credentialId))
      .limit(1)
      .get();
    return row?.email.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/** The userId owning a passkey credential id, or null. */
export async function passkeyOwnerId(credentialId: string | null): Promise<string | null> {
  if (!credentialId) {
    return null;
  }
  try {
    const row = await primaryDb()
      .select({ userId: passkeyTable.userId })
      .from(passkeyTable)
      .where(eq(passkeyTable.credentialID, credentialId))
      .limit(1)
      .get();
    return row?.userId ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// account.passkeys.*
// ---------------------------------------------------------------------------------------------

export interface PasskeyItem {
  id: string;
  /** The name the person gave it, if any. */
  name: string | null;
  /** The password manager or device that holds it, when its model is known ("iCloud Keychain"). */
  authenticator: string | null;
  /** Synced across the person's devices (a passkey in a password manager), not one device only. */
  backedUp: boolean;
  /** When it was added (ms); null for a row without a time. */
  createdAt: number | null;
  canRemove: boolean;
  blockedReason?: PasskeyBlocker;
}

export interface PasskeyList {
  passkeys: Array<PasskeyItem>;
  /** The most a person may have (adding one more is refused). */
  limit: number;
  /** This device signed in within FRESH_SIGN_IN_HOURS (adding and removing need it). */
  signInFresh: boolean;
}

const PASSKEY_COLUMNS = {
  id: passkeyTable.id,
  name: passkeyTable.name,
  aaguid: passkeyTable.aaguid,
  backedUp: passkeyTable.backedUp,
  createdAt: passkeyTable.createdAt,
};

type PasskeyRow = Pick<
  typeof passkeyTable.$inferSelect,
  "id" | "name" | "aaguid" | "backedUp" | "createdAt"
>;

async function readPasskeys(userId: string): Promise<Array<PasskeyRow>> {
  return primaryDb()
    .select(PASSKEY_COLUMNS)
    .from(passkeyTable)
    .where(eq(passkeyTable.userId, userId))
    .orderBy(asc(passkeyTable.createdAt), asc(passkeyTable.id))
    .limit(PASSKEYS_READ_MAX);
}

function itemOf(row: PasskeyRow, removable: boolean): PasskeyItem {
  return {
    id: row.id,
    name: row.name?.trim() || null,
    authenticator: getAuthenticatorName(row.aaguid) ?? null,
    backedUp: row.backedUp,
    createdAt: row.createdAt ? row.createdAt.getTime() : null,
    canRemove: removable,
    ...(removable ? null : { blockedReason: "last_way_in" as const }),
  };
}

/** account.passkeys.list: oldest first. */
export async function listOwnPasskeys(input: {
  userId: string;
  sessionCreatedAt: number;
  now?: number;
}): Promise<PasskeyList> {
  const [rows, ways] = await Promise.all([readPasskeys(input.userId), waysIn(input.userId)]);
  const removable = canRemovePasskey(ways);
  return {
    passkeys: rows.map((row) => itemOf(row, removable)),
    limit: PASSKEY_LIMIT,
    signInFresh: isFreshSignIn(input.sessionCreatedAt, input.now),
  };
}

/** account.export: the person's passkeys as stored (never the key or the credential id). */
export async function passkeysForExport(
  userId: string,
): Promise<Array<Omit<PasskeyItem, "canRemove" | "blockedReason">>> {
  const rows = await readPasskeys(userId);
  return rows.map((row) => {
    const item = itemOf(row, true);
    return {
      id: item.id,
      name: item.name,
      authenticator: item.authenticator,
      backedUp: item.backedUp,
      createdAt: item.createdAt,
    };
  });
}

export interface PasskeyDeps {
  env: RemyIdEnv | undefined;
  meta: RequestMeta;
  /** The procedure's audit note (src/app/rpc.ts recordAudit). */
  audit?: AuditNote;
  now?: number;
}

async function ownPasskey(userId: string, passkeyId: string): Promise<PasskeyRow> {
  const row = await primaryDb()
    .select(PASSKEY_COLUMNS)
    .from(passkeyTable)
    .where(and(eq(passkeyTable.id, passkeyId), eq(passkeyTable.userId, userId)))
    .get();
  if (!row) {
    throw new AccountRefusal("not_found", 404, PASSKEY_MESSAGES.not_found);
  }
  return row;
}

async function ownerEmail(userId: string): Promise<string> {
  const row = await primaryDb()
    .select({ email: userTable.email })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .get();
  if (!row) {
    throw new AccountRefusal("not_found", 404, "Account not found");
  }
  return row.email;
}

/** account.passkeys.rename: a new name for one of the caller's passkeys (audited). */
export async function renameOwnPasskey(
  deps: PasskeyDeps,
  input: { userId: string; passkeyId: string; name: string },
): Promise<{ ok: true; passkeyId: string; name: string }> {
  const before = await ownPasskey(input.userId, input.passkeyId);
  const email = await ownerEmail(input.userId);
  await db
    .update(passkeyTable)
    .set({ name: input.name })
    .where(and(eq(passkeyTable.id, before.id), eq(passkeyTable.userId, input.userId)));
  await recordAudit(deps.audit, {
    action: AUDIT_ACTIONS.passkeyRenamed,
    actorEmail: email,
    target: "passkey",
    detail: `Renamed a passkey of ${email}${before.name ? ` from "${before.name}"` : ""} to "${input.name}"`,
    meta: deps.meta,
  });
  return { ok: true, passkeyId: before.id, name: input.name };
}

/**
 * account.passkeys.remove: a fresh sign-in, and never the last way in. The person is told by
 * email, after the response; audited.
 */
export async function removeOwnPasskey(
  deps: PasskeyDeps,
  input: { userId: string; passkeyId: string; sessionCreatedAt: number },
): Promise<{ ok: true; passkeyId: string }> {
  const passkey = await ownPasskey(input.userId, input.passkeyId);
  if (!isFreshSignIn(input.sessionCreatedAt, deps.now)) {
    throw new AccountRefusal("stale_sign_in", 403, PASSKEY_MESSAGES.stale_sign_in);
  }
  if (!canRemovePasskey(await waysIn(input.userId))) {
    throw new AccountRefusal("last_way_in", 400, PASSKEY_MESSAGES.last_way_in);
  }
  const email = await ownerEmail(input.userId);
  await db
    .delete(passkeyTable)
    .where(and(eq(passkeyTable.id, passkey.id), eq(passkeyTable.userId, input.userId)));
  tellPerson({ env: deps.env, now: deps.now }, await noticeLocale(input.userId), [
    { kind: "passkey-removed", to: email, email },
  ]);
  await recordAudit(deps.audit, {
    action: AUDIT_ACTIONS.passkeyRemoved,
    actorEmail: email,
    target: "passkey",
    detail: `Removed a passkey${passkey.name ? ` named "${passkey.name}"` : ""} from ${email}`,
    meta: deps.meta,
  });
  return { ok: true, passkeyId: passkey.id };
}
