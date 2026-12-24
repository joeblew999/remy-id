// A Drizzle client whose first read goes to the D1 primary (Void's guide/database/d1.md "Avoid stale
// reads with a primary-first session"). For reads where a lagging replica's answer is a hole: a
// disabled identity, the staff gate, grants and consents, single-use tokens, revocations, and any
// read of Better Auth's tables right after Better Auth wrote them (its writes never move the
// request's bookmark). Everything else uses Void's shared `db`.
import { createDb } from "void/db";
import { env } from "void/env";

function isD1(value: unknown): value is D1Database {
  return (
    typeof value === "object" &&
    value !== null &&
    "prepare" in value &&
    typeof value.prepare === "function" &&
    "withSession" in value &&
    typeof value.withSession === "function"
  );
}

export function primaryDb() {
  // `void/env` types the vars in src/env.ts; the D1 binding comes from void.config.ts.
  const binding: unknown = env.DB;
  if (!isD1(binding)) {
    throw new Error("remy-id: no D1 binding named DB in this request");
  }
  return createDb(binding, { session: "first-primary" });
}
