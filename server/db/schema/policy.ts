import { integer, sqliteTable, text } from "void/schema-d1";

/** Lightweight per-client access policy (e.g. restricting internal apps to ADMIN_EMAILS). */
export const clientPolicy = sqliteTable("client_policy", {
  clientId: text("clientId").primaryKey(),
  staffOnly: integer("staffOnly").notNull().default(0),
  /**
   * Test sign-in (plans/remy-sport-on-remy-id.md N2): 1 lets test identities (`.test` addresses,
   * never staff) that signed in with the published test code get codes and tokens for this client
   * on a production Remy ID. 0 (the default) refuses them.
   */
  testSignIn: integer("testSignIn").notNull().default(0),
  /**
   * First party (plans/product.md stage 7): an app the operator runs itself, which receives the
   * `staff` claim (whether the person is on this Remy ID's staff list). 0 (the default) for new
   * registrations unless staff say otherwise; clients registered before the flag existed were
   * marked 1 by its migration, so no existing app changed.
   */
  firstParty: integer("firstParty").notNull().default(0),
  updatedAt: integer("updatedAt").notNull(),
});
