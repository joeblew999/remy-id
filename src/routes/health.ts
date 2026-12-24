// Simple liveness endpoint for deploy checks and monitoring, with the version and commit this
// Worker was built from (src/lib/version.ts).
import { defineHandler } from "void";
import { REMY_ID_COMMIT, REMY_ID_VERSION } from "../lib/version";

export const GET = defineHandler(() =>
  Response.json({ ok: true, service: "remy-id", version: REMY_ID_VERSION, commit: REMY_ID_COMMIT }),
);
