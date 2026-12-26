// Every 5 minutes (with the notice job): Remy ID's health checks (src/lib/health-spec.ts), and an
// email to staff (ADMIN_EMAILS) for each check newly tripped, at most one per check per hour
// (src/lib/health.ts). Reads D1 on indexes, counts bounded: the same cost at any traffic.
import { defineScheduled } from "void";
import { logger } from "void/log";
import { checkHealthAndAlert } from "../lib/setup/health";

export const cron = "*/5 * * * *";

export default defineScheduled(async (controller) => {
  const run = await checkHealthAndAlert(controller.scheduledTime);
  if (run.report.tripped > 0) {
    logger.warn("remy-id: health", {
      tripped: run.report.checks.filter((check) => check.tripped).map((check) => check.id),
      alerted: run.alerted,
      unsent: run.unsent,
    });
  }
});
