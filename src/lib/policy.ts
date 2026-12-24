// Lightweight per-client access policy stored outside Better Auth's oauthClient table: `clientPolicy`
// in @schema (created by the migrations). The gates' reads (staff-only, test sign-in, first party)
// go to the D1 primary (src/lib/primary-db.ts): a lagging replica must not let anyone through a gate
// just closed, nor send the `staff` claim to an app just marked as not first party.
// One read per request (src/lib/request-memo.ts): the staff-only and test sign-in gates run on the
// same /oauth2/authorize and /oauth2/token request and share the row; every write forgets it.
import { clientPolicy } from "@schema";
import { db, eq } from "void/db";
import { primaryDb } from "./primary-db";
import { requestMemo } from "./request-memo";

interface PolicyRow {
  staffOnly: boolean;
  testSignIn: boolean;
  firstParty: boolean;
}

const policyRows = requestMemo<PolicyRow>();

/** The client's policy row on the primary, read once per request. A failed read throws. */
function readPolicyRow(clientId: string): Promise<PolicyRow> {
  return policyRows.get(clientId, async () => {
    const row = await primaryDb()
      .select({
        staffOnly: clientPolicy.staffOnly,
        testSignIn: clientPolicy.testSignIn,
        firstParty: clientPolicy.firstParty,
      })
      .from(clientPolicy)
      .where(eq(clientPolicy.clientId, clientId))
      .get();
    return {
      staffOnly: Boolean(row?.staffOnly),
      testSignIn: Boolean(row?.testSignIn),
      firstParty: Boolean(row?.firstParty),
    };
  });
}

/** Every client's first-party flag (clients without a policy row are not first party). */
export async function getFirstPartyClients(): Promise<Set<string>> {
  const rows = await db
    .select({ clientId: clientPolicy.clientId })
    .from(clientPolicy)
    .where(eq(clientPolicy.firstParty, 1));
  return new Set(rows.map((row) => row.clientId));
}

export async function getClientPolicyMap(): Promise<Map<string, boolean>> {
  const rows = await db
    .select({ clientId: clientPolicy.clientId, staffOnly: clientPolicy.staffOnly })
    .from(clientPolicy);
  const map = new Map<string, boolean>();
  for (const row of rows) {
    map.set(row.clientId, Boolean(row.staffOnly));
  }
  return map;
}

// Test sign-in (plans/remy-sport-on-remy-id.md N2).

/** Clients with test sign-in on. A failed read lists none (the gate then refuses test identities). */
export async function getTestSignInClients(): Promise<Set<string>> {
  try {
    const rows = await db
      .select({ clientId: clientPolicy.clientId })
      .from(clientPolicy)
      .where(eq(clientPolicy.testSignIn, 1));
    return new Set(rows.map((row) => row.clientId));
  } catch {
    return new Set();
  }
}

/** Whether test identities may sign in to this client; false when it can't be read (fail closed). */
export async function readClientTestSignIn(clientId: string): Promise<boolean> {
  if (!clientId) {
    return false;
  }
  try {
    return (await readPolicyRow(clientId)).testSignIn;
  } catch {
    return false;
  }
}

export async function setClientTestSignIn(clientId: string, testSignIn: boolean): Promise<void> {
  const changed = { testSignIn: testSignIn ? 1 : 0, updatedAt: Date.now() };
  await db
    .insert(clientPolicy)
    .values({ clientId, staffOnly: 0, ...changed })
    .onConflictDoUpdate({ target: clientPolicy.clientId, set: changed });
  policyRows.forget(clientId);
}

/** Whether the client is staff-only. A failed read throws: access gates treat that as staff-only. */
export async function readClientStaffOnly(clientId: string): Promise<boolean> {
  return (await readPolicyRow(clientId)).staffOnly;
}

/** For display (admin pages, setup status): a failed read shows the client as open. */
export async function isClientStaffOnly(clientId: string): Promise<boolean> {
  if (!clientId) {
    return false;
  }
  try {
    return await readClientStaffOnly(clientId);
  } catch {
    return false;
  }
}

export async function setClientStaffOnly(clientId: string, staffOnly: boolean): Promise<void> {
  const changed = { staffOnly: staffOnly ? 1 : 0, updatedAt: Date.now() };
  await db
    .insert(clientPolicy)
    .values({ clientId, ...changed })
    .onConflictDoUpdate({ target: clientPolicy.clientId, set: changed });
  policyRows.forget(clientId);
}

// First party (plans/product.md stage 7): the operator's own apps, which get the `staff` claim.

/**
 * Whether the client is first party, so its ID tokens and userinfo carry `staff`. False when it
 * can't be read: an app never learns who is staff by accident (fail closed).
 */
export async function readClientFirstParty(clientId: string | null | undefined): Promise<boolean> {
  if (!clientId) {
    return false;
  }
  try {
    return (await readPolicyRow(clientId)).firstParty;
  } catch {
    return false;
  }
}

export async function setClientFirstParty(clientId: string, firstParty: boolean): Promise<void> {
  const changed = { firstParty: firstParty ? 1 : 0, updatedAt: Date.now() };
  await db
    .insert(clientPolicy)
    .values({ clientId, staffOnly: 0, ...changed })
    .onConflictDoUpdate({ target: clientPolicy.clientId, set: changed });
  policyRows.forget(clientId);
}

/** After deleting a client's policy row in the same request (clients.delete). */
export function forgetClientPolicy(clientId: string): void {
  policyRows.forget(clientId);
}
