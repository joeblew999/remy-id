// fate's server data views for the fate GUI prototype (plans/fate-gui.md), derived from the oRPC
// contract's output schemas so the field lists can never drift from it: a contract field added or
// removed changes the data view, the generated client and every client view's types at once.
//
// No database code and no router here: the fate Vite plugin imports this file (through
// src/fate/server.ts) in Node to generate the client, and pages import its types (tests/layers.test.ts).
import { dataView, list, reference } from "@nkzw/fate/server";
import type { Entity } from "@nkzw/fate/server";
import { z } from "zod";
import { AccountMeSchema } from "../contract/account";
import { AdminUserSchema, RevokeSessionsResultSchema, UserListSchema } from "../contract/admin";
import { UserDisableResultSchema, UserEnableResultSchema } from "../contract/identity";

/** `{ field: true }` for every key of an object schema: the selection fate's data views take. */
type AllFields<S extends z.ZodObject> = { readonly [K in keyof S["shape"]]-?: true };

/**
 * Every field of a contract output, selectable through fate. The zod shape is the only list; it is
 * read, never copied (plans/fate-gui.md "Masking without copied field lists").
 */
export function fieldsOf<S extends z.ZodObject>(schema: S): AllFields<S> {
  const fields: Record<string, true> = {};
  for (const key of Object.keys(schema.shape)) {
    fields[key] = true;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- built from the same keys above
  return fields as AllFields<S>;
}

// ---------------------------------------------------------------------------------------------
// Entities (normalized in fate's cache by type + id)
// ---------------------------------------------------------------------------------------------

/** One row of `users.list` (contract AdminUserSchema). */
export type AdminUserRow = z.output<typeof AdminUserSchema>;
export const adminUserDataView = dataView<AdminUserRow>("AdminUser")(fieldsOf(AdminUserSchema));
export type AdminUser = Entity<typeof adminUserDataView, "AdminUser">;

/** The staff user list, as a root list (`users.list`, newest first). */
export const adminUsersList = list(adminUserDataView, {
  orderBy: [{ createdAt: "desc" }, { id: "desc" }],
});

/**
 * The counts above the list for one search (`users.list` → matched + summary). Its id is the
 * search text, so each search keeps its own counts in the cache.
 */
export const UserDirectorySchema = UserListSchema.pick({ matched: true, summary: true }).extend({
  id: z.string(),
  search: z.string(),
});
export type UserDirectoryRow = z.output<typeof UserDirectorySchema>;
export const userDirectoryDataView = dataView<UserDirectoryRow>("UserDirectory")(
  fieldsOf(UserDirectorySchema),
);
export type UserDirectory = Entity<typeof userDirectoryDataView, "UserDirectory">;

/** Who is looking (`account.me`): pages hide what the viewer's scopes can't do. */
export const ViewerSchema = AccountMeSchema.extend({ id: z.string() });
export type ViewerRow = z.output<typeof ViewerSchema>;
export const viewerDataView = dataView<ViewerRow>("Viewer")(fieldsOf(ViewerSchema));
export type Viewer = Entity<typeof viewerDataView, "Viewer">;

// ---------------------------------------------------------------------------------------------
// Procedure results as entities: what a write returned (counts, apps told), plus a reference to the
// user it changed, so one mutation answer both fills the feedback line and refreshes the row.
// ---------------------------------------------------------------------------------------------

const userRef = reference(adminUserDataView, { from: "userId" });

/** `users.revokeSessions`' answer, keyed by the user. */
export type SessionRevocationRow = z.output<typeof RevokeSessionsResultSchema> & { id: string };
export const sessionRevocationDataView = dataView<SessionRevocationRow>("SessionRevocation")({
  ...fieldsOf(RevokeSessionsResultSchema),
  id: true,
  user: userRef,
});
export type SessionRevocation = Entity<
  typeof sessionRevocationDataView,
  "SessionRevocation",
  { user: AdminUser | null }
>;

/** `users.disable`'s answer, keyed by the user. */
export type UserDisabledRow = z.output<typeof UserDisableResultSchema> & { id: string };
export const userDisabledDataView = dataView<UserDisabledRow>("UserDisabled")({
  ...fieldsOf(UserDisableResultSchema),
  id: true,
  user: userRef,
});
export type UserDisabled = Entity<
  typeof userDisabledDataView,
  "UserDisabled",
  { user: AdminUser | null }
>;

/** `users.enable`'s answer, keyed by the user. */
export type UserEnabledRow = z.output<typeof UserEnableResultSchema> & { id: string };
export const userEnabledDataView = dataView<UserEnabledRow>("UserEnabled")({
  ...fieldsOf(UserEnableResultSchema),
  id: true,
  user: userRef,
});
export type UserEnabled = Entity<
  typeof userEnabledDataView,
  "UserEnabled",
  { user: AdminUser | null }
>;
