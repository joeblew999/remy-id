// Registration credentials (plans/product.md stage 7): what an app's setup script sends on
// POST /api/clients instead of an HMAC of BETTER_AUTH_SECRET, the secret that signs every session.
//
//   Staff: clients.credentials.issue { clientId, label } → the token, shown once (Web, CLI)
//   App:   POST /api/clients  Authorization: Bearer <token>  { clientId, name, redirectUris, … }
//   Staff: clients.credentials.revoke { credentialId }       → it stops working at once
//
// A credential is good for one client id, which need not be registered yet. Through it the REST
// face (src/app/rest-face.ts) calls `clients.register` as `registration/<id>`, and registerClient
// (src/lib/clients.ts) keeps it to that client and away from staff's settings (registrationRule
// below). Only the token's SHA-256 is stored; lookups go to the D1 primary, so a revoked credential
// fails on the very next request. Deleting the client revokes its credentials (deleteClient).
import { oauthClientTable } from "@auth-schema";
import { registrationCredential } from "@schema";
import { and, db, eq, isNull } from "void/db";
import type {
  IssueRegistrationCredentialResult,
  RegistrationCredential,
  RegistrationCredentialList,
} from "../contract/admin";
import { AdminError, safeParseStringArray } from "./admin";
import {
  AUDIT_ACTIONS,
  MCP_CONNECTOR_CLIENT_ID,
  REGISTRATION_CLIENT_ID_PATTERN,
} from "./admin-catalog";
import { recordAudit } from "./audit";
import type { AuditNote, RequestMeta } from "./audit";
import { keyset, pageLimit } from "./keyset";
import { primaryDb } from "./primary-db";
import { OIDC_SCOPES } from "./scopes";

/** Every token starts with this, so secret scanners and people can tell what it is. */
export const REGISTRATION_TOKEN_PREFIX = "remyid_reg_";

/** Who a registration credential lets in: the one client it is for, and which credential it was. */
export interface RegistrationGrant {
  credentialId: string;
  clientId: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function randomPart(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

/** The lookup key: base64url SHA-256 of the whole token. */
export async function hashRegistrationToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return toBase64Url(new Uint8Array(digest));
}

const COLUMNS = {
  id: registrationCredential.id,
  clientId: registrationCredential.clientId,
  label: registrationCredential.label,
  createdAt: registrationCredential.createdAt,
  createdBy: registrationCredential.createdBy,
  lastUsedAt: registrationCredential.lastUsedAt,
  revokedAt: registrationCredential.revokedAt,
  revokedBy: registrationCredential.revokedBy,
};

type Row = Pick<typeof registrationCredential.$inferSelect, keyof typeof COLUMNS>;

function shown(row: Row): RegistrationCredential {
  return { ...row, status: row.revokedAt === null ? "active" : "revoked" };
}

/**
 * Why a credential can't be issued for, or used on, this client: the MCP connector's own client
 * (setup owns it, and it holds staff's scopes), or a client registered for any scope beyond the
 * OpenID Connect ones. Null when it may.
 */
export function registrationBlocker(
  clientId: string,
  storedScopes: ReadonlyArray<string> | null,
): string | null {
  if (clientId === MCP_CONNECTOR_CLIENT_ID) {
    return `${MCP_CONNECTOR_CLIENT_ID} is the MCP connector's client: only staff manage it, through setup.`;
  }
  const oidc: ReadonlyArray<string> = OIDC_SCOPES;
  const beyond = (storedScopes ?? []).filter((scope) => !oidc.includes(scope));
  if (beyond.length > 0) {
    return `${clientId} is registered for Remy ID's own scopes (${beyond.join(", ")}), so only staff can change it.`;
  }
  return null;
}

/** clients.credentials.issue: a new credential for `clientId`, the token shown once. */
export async function issueRegistrationCredential(
  input: { clientId: string; label?: string },
  actorEmail: string,
  meta: RequestMeta,
  note?: AuditNote,
): Promise<IssueRegistrationCredentialResult> {
  const clientId = input.clientId.trim();
  if (!REGISTRATION_CLIENT_ID_PATTERN.test(clientId)) {
    throw new AdminError(400, "Use 1 to 128 letters, digits, dots, dashes or underscores.");
  }
  const existing = await primaryDb()
    .select({ scopes: oauthClientTable.scopes })
    .from(oauthClientTable)
    .where(eq(oauthClientTable.clientId, clientId))
    .get();
  const blocker = registrationBlocker(
    clientId,
    existing ? safeParseStringArray(existing.scopes) : null,
  );
  if (blocker) {
    throw new AdminError(400, blocker);
  }
  const token = `${REGISTRATION_TOKEN_PREFIX}${randomPart(32)}`;
  const row: Row = {
    id: `rc_${randomPart(9)}`,
    clientId,
    label: input.label?.trim() || null,
    createdAt: Date.now(),
    createdBy: actorEmail,
    lastUsedAt: null,
    revokedAt: null,
    revokedBy: null,
  };
  await db
    .insert(registrationCredential)
    .values({ ...row, tokenHash: await hashRegistrationToken(token) });
  await recordAudit(note, {
    action: AUDIT_ACTIONS.credentialIssued,
    actorEmail,
    target: clientId,
    detail: `Issued registration credential ${row.id} for ${clientId}${row.label ? ` (${row.label})` : ""}${existing ? "" : ", which isn't registered yet"}`,
    meta,
  });
  return { credential: shown(row), token };
}

/** Newest first; the same millisecond by id (indexes ..._createdAt_id_idx, ..._clientId_createdAt_id_idx). */
const ORDER = keyset<{ createdAt: number; id: string }>("registration-credentials", [
  {
    key: registrationCredential.createdAt,
    order: "desc",
    kind: "number",
    of: (row) => row.createdAt,
  },
  { key: registrationCredential.id, order: "desc", kind: "string", of: (row) => row.id },
]);

/** clients.credentials.list: one page, every credential or one client's. Never a token or hash. */
export async function listRegistrationCredentials(opts: {
  cursor?: string | null;
  limit?: number | null;
  clientId?: string | null;
}): Promise<RegistrationCredentialList> {
  const limit = pageLimit(opts.limit);
  const only = opts.clientId ? eq(registrationCredential.clientId, opts.clientId) : undefined;
  const rows = await db
    .select(COLUMNS)
    .from(registrationCredential)
    .where(and(only, ORDER.after(opts.cursor)))
    .orderBy(...ORDER.orderBy)
    .limit(limit + 1);
  const page = ORDER.page(rows, limit);
  return { items: page.items.map(shown), nextCursor: page.nextCursor };
}

/** clients.credentials.revoke: it stops working at once. A revoked one stays listed, as revoked. */
export async function revokeRegistrationCredential(
  credentialId: string,
  actorEmail: string,
  meta: RequestMeta,
  note?: AuditNote,
): Promise<RegistrationCredential> {
  const row = await primaryDb()
    .select(COLUMNS)
    .from(registrationCredential)
    .where(eq(registrationCredential.id, credentialId))
    .get();
  if (!row) {
    throw new AdminError(404, `Registration credential not found: ${credentialId}`);
  }
  if (row.revokedAt !== null) {
    throw new AdminError(400, `Registration credential ${credentialId} is already revoked.`);
  }
  const revoked = { revokedAt: Date.now(), revokedBy: actorEmail };
  await db
    .update(registrationCredential)
    .set(revoked)
    .where(
      and(eq(registrationCredential.id, credentialId), isNull(registrationCredential.revokedAt)),
    );
  await recordAudit(note, {
    action: AUDIT_ACTIONS.credentialRevoked,
    actorEmail,
    target: row.clientId,
    detail: `Revoked registration credential ${credentialId} for ${row.clientId}${row.label ? ` (${row.label})` : ""}`,
    meta,
  });
  return shown({ ...row, ...revoked });
}

/**
 * The REST face's check of `Authorization: Bearer <token>`: the active credential it names, or null
 * (unknown, malformed or revoked). Read from the primary: a credential revoked a moment ago fails.
 * Records when it was last used.
 */
export async function verifyRegistrationToken(token: string): Promise<RegistrationGrant | null> {
  if (!token.startsWith(REGISTRATION_TOKEN_PREFIX) || token.length > 200) {
    return null;
  }
  const tokenHash = await hashRegistrationToken(token);
  const row = await primaryDb()
    .select({ id: registrationCredential.id, clientId: registrationCredential.clientId })
    .from(registrationCredential)
    .where(
      and(
        eq(registrationCredential.tokenHash, tokenHash),
        isNull(registrationCredential.revokedAt),
      ),
    )
    .get();
  if (!row) {
    return null;
  }
  await db
    .update(registrationCredential)
    .set({ lastUsedAt: Date.now() })
    .where(eq(registrationCredential.id, row.id));
  return { credentialId: row.id, clientId: row.clientId };
}

/**
 * The statement that revokes every active credential of a deleted client, for deleteClient's batch
 * (src/lib/clients.ts): the app comes back only through staff.
 */
export function revokeClientCredentials(clientId: string, actorEmail: string | null, now: number) {
  return db
    .update(registrationCredential)
    .set({ revokedAt: now, revokedBy: actorEmail })
    .where(
      and(eq(registrationCredential.clientId, clientId), isNull(registrationCredential.revokedAt)),
    );
}

/** The policy fields only staff set; a registration credential may send them only unchanged. */
export const STAFF_ONLY_FIELDS = ["skipConsent", "staffOnly", "testSignIn", "firstParty"] as const;
export type StaffOnlyField = (typeof STAFF_ONLY_FIELDS)[number];

/**
 * What a registration credential may do in clients.register, checked once the stored client is
 * known (registerClient): register or update its own client only, with OpenID Connect scopes, as a
 * web or native client, and send staff's policy fields only with the values they already have.
 * Throws AdminError 403 with what it can't do.
 */
export function registrationRule(check: {
  grant: RegistrationGrant;
  clientId: string;
  applicationType: string;
  scopes: ReadonlyArray<string> | undefined;
  storedScopes: ReadonlyArray<string> | null;
  sent: Partial<Record<StaffOnlyField, boolean>>;
  current: Record<StaffOnlyField, boolean>;
}): void {
  const { grant } = check;
  if (check.clientId !== grant.clientId) {
    throw new AdminError(403, `This registration credential is for ${grant.clientId} only.`);
  }
  const blocker = registrationBlocker(check.clientId, check.storedScopes);
  if (blocker) {
    throw new AdminError(403, blocker);
  }
  if (check.applicationType === "service") {
    throw new AdminError(
      403,
      "Service clients are registered by staff, not with a registration credential.",
    );
  }
  const oidc: ReadonlyArray<string> = OIDC_SCOPES;
  const beyond = (check.scopes ?? []).filter((scope) => !oidc.includes(scope));
  if (beyond.length > 0) {
    throw new AdminError(
      403,
      `A registration credential can register only the OpenID Connect scopes (${OIDC_SCOPES.join(", ")}), not ${beyond.join(", ")}.`,
    );
  }
  const changed = STAFF_ONLY_FIELDS.filter(
    (field) => check.sent[field] !== undefined && check.sent[field] !== check.current[field],
  );
  if (changed.length > 0) {
    throw new AdminError(
      403,
      `Only staff can change ${changed.join(", ")}. Leave ${changed.length === 1 ? "it" : "them"} out, or ask the staff of this Remy ID.`,
    );
  }
}
