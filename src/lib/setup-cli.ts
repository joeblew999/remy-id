// The command line's own OAuth client (setup item `cli`; plans/product.md stage 8): `<worker>-cli`,
// a public (native) client with a loopback redirect and PKCE (RFC 8252), staff-only, so
// `bun run admin login` signs a person in and the CLI acts as that person (src/app/callers.ts).
// Its readiness for setup.status, and what setup.restore and setup.remove do for it, all here, so the
// Web button, the MCP tools and `bun run setup cli [-- --remove]` do the same thing.
//
// Nothing of it lives in the secrets store: a public client has no secret, and a person's tokens stay
// on their own machine (cli/sign-in.ts).
import { oauthClientTable } from "@auth-schema";
import { eq } from "void/db";
import { safeParseStringArray } from "./admin";
import type { RedirectContext } from "./admin";
import { AUDIT_ACTIONS } from "./admin-catalog";
import { recordAudit } from "./audit";
import type { AuditNote, RequestMeta } from "./audit";
import { deleteClient, registerClient } from "./clients";
import { isClientStaffOnly } from "./policy";
import { primaryDb } from "./primary-db";
import {
  REMY_ID_CLI_CLIENT_NAME,
  REMY_ID_CLI_REDIRECT_URI,
  REMY_ID_CLI_SCOPES,
  cliClientId,
} from "./setup-spec";
import type { CliClientState, RemyIdSite } from "./setup-spec";

/** The client's row, from the D1 primary (Better Auth writes oauthClient on its own session). */
async function cliClientRow(clientId: string) {
  const row = await primaryDb()
    .select({
      disabled: oauthClientTable.disabled,
      applicationType: oauthClientTable.applicationType,
      redirectUris: oauthClientTable.redirectUris,
      scopes: oauthClientTable.scopes,
    })
    .from(oauthClientTable)
    .where(eq(oauthClientTable.clientId, clientId))
    .get();
  return row ?? null;
}

/** Whether a stored list holds exactly `want` (any order). */
function sameList(stored: unknown, want: ReadonlyArray<string>): boolean {
  const have = [...new Set(safeParseStringArray(stored))].sort();
  return have.join(" ") === [...want].sort().join(" ");
}

export async function cliClientState(site: RemyIdSite): Promise<CliClientState> {
  const clientId = cliClientId(site.target);
  try {
    const row = await cliClientRow(clientId);
    if (!row) {
      return "missing";
    }
    if (row.disabled) {
      return "disabled";
    }
    if (
      row.applicationType !== "native" ||
      !sameList(row.redirectUris, [REMY_ID_CLI_REDIRECT_URI]) ||
      !sameList(row.scopes, REMY_ID_CLI_SCOPES)
    ) {
      return "drifted";
    }
    return (await isClientStaffOnly(clientId)) ? "ok" : "open";
  } catch {
    return "missing";
  }
}

export interface CliClientChange {
  clientId: string;
  /** created: registered now · updated: brought back to its shape · unchanged: it already was. */
  outcome: "created" | "updated" | "unchanged";
}

/**
 * setup.restore for `cli`: registers `<worker>-cli` as setup leaves it, or brings it back to that
 * shape (another type is deleted first: setup owns this client). Safe to run again.
 */
export async function ensureCliClient(
  site: RemyIdSite,
  actorEmail: string,
  meta: RequestMeta,
  redirects: RedirectContext,
  note?: AuditNote,
): Promise<CliClientChange> {
  const clientId = cliClientId(site.target);
  const before = await cliClientState(site);
  if (before === "ok") {
    await recordAudit(note, {
      action: AUDIT_ACTIONS.cliClientRegistered,
      actorEmail,
      target: clientId,
      detail: `${clientId} is already registered as setup leaves it`,
    });
    return { clientId, outcome: "unchanged" };
  }
  const row = await cliClientRow(clientId);
  if (row && row.applicationType !== "native") {
    // A client of another type under this id can't become a public one in place.
    await deleteClient(
      clientId,
      actorEmail,
      meta,
      `Removed ${clientId} to register it again as a public client`,
      note,
    );
  }
  const result = await registerClient(
    {
      clientId,
      name: REMY_ID_CLI_CLIENT_NAME,
      applicationType: "native",
      redirectUris: [REMY_ID_CLI_REDIRECT_URI],
      scopes: [...REMY_ID_CLI_SCOPES],
      // A loopback redirect can't prove which program is listening (RFC 8252 §8.6): the person
      // confirms once, then Remy ID remembers it.
      skipConsent: false,
      staffOnly: true,
      firstParty: false,
      rotate: false,
    },
    actorEmail,
    meta,
    redirects,
    note,
  );
  if (row?.disabled) {
    await primaryDb()
      .update(oauthClientTable)
      .set({ disabled: false, updatedAt: new Date() })
      .where(eq(oauthClientTable.clientId, clientId));
  }
  const outcome = result.outcome === "created" ? "created" : "updated";
  await recordAudit(note, {
    action: AUDIT_ACTIONS.cliClientRegistered,
    actorEmail,
    target: clientId,
    detail:
      outcome === "created"
        ? `Registered ${clientId}, the command line's sign-in client (staff-only, public, loopback)`
        : `Registered ${clientId} again as setup leaves it (was ${before})`,
  });
  return { clientId, outcome };
}

/**
 * setup.remove for `cli`: deletes `<worker>-cli` with its consents and tokens, so everyone signed in
 * with `bun run admin login` is signed out. False when there was nothing to delete.
 */
export async function deleteCliClient(
  site: RemyIdSite,
  actorEmail: string,
  meta: RequestMeta,
  note?: AuditNote,
): Promise<boolean> {
  const clientId = cliClientId(site.target);
  const removed = await deleteClient(
    clientId,
    actorEmail,
    meta,
    "Removed the command line's sign-in client (setup remove)",
    note,
  );
  if (removed) {
    await recordAudit(note, {
      action: AUDIT_ACTIONS.cliClientRemoved,
      actorEmail,
      target: clientId,
      detail: `Removed ${clientId}: everyone signed in with bun run admin login is signed out`,
    });
  }
  return removed !== null;
}
