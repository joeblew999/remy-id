// Lightweight per-client access policy stored outside Better Auth's oauthClient table: `clientPolicy`
// in @schema (created by the migrations). The gates' reads (staff-only, test sign-in) go to the D1
// primary (src/lib/primary-db.ts): a lagging replica must not let anyone through a gate just closed.
import { clientPolicy } from "@schema";
import { db, eq } from "void/db";
import { primaryDb } from "./primary-db";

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
    const row = await primaryDb()
      .select({ testSignIn: clientPolicy.testSignIn })
      .from(clientPolicy)
      .where(eq(clientPolicy.clientId, clientId))
      .get();
    return Boolean(row?.testSignIn);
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
}

/** Whether the client is staff-only. A failed read throws: access gates treat that as staff-only. */
export async function readClientStaffOnly(clientId: string): Promise<boolean> {
  const row = await primaryDb()
    .select({ staffOnly: clientPolicy.staffOnly })
    .from(clientPolicy)
    .where(eq(clientPolicy.clientId, clientId))
    .get();
  return Boolean(row?.staffOnly);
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
}
