// /health: whether the Worker answers, and which release it runs (smoke and uptime monitors).
import { defineHandler } from "void";
import { REMY_ID_COMMIT, REMY_ID_VERSION } from "../lib/setup/version";

export const GET = defineHandler(() =>
  Response.json({
    ok: true,
    service: "remy-id",
    version: REMY_ID_VERSION,
    commit: REMY_ID_COMMIT,
  }),
);
