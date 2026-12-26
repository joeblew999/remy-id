// Once a day: delete expired sessions, sign-in codes and app tokens, and audit rows older than 30
// days (src/lib/retention.ts), in batches through the time indexes. A run that hits its budget
// leaves the rest for the next day.
// Void starts every `db` operation of a job on the D1 primary. Global middleware doesn't run for
// jobs (guide/jobs.md), so the timing is logged here.
// Local dev: POST /__void/scheduled with {"cron":"17 3 * * *"} and the x-void-dev-trigger header.
import { defineScheduled } from "void";
import { logJob } from "../lib/shared/log";
import { runCleanup } from "../lib/admin/retention";

/** 03:17 UTC, away from the hour when other schedules run. */
export const cron = "17 3 * * *";

/** One `cron.cleanup` line per run (src/lib/log.ts): rows deleted per table, finished or not. */
export default defineScheduled(() =>
  logJob("cleanup", async () => {
    const run = await runCleanup();
    const total = Object.values(run.deleted).reduce((sum, n) => sum + n, 0);
    return { ...run.deleted, total, finished: run.finished, statements: run.statements };
  }),
);
