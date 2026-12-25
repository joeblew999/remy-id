// The alert webhook's Worker side (rules in src/lib/alert-webhook-spec.ts): the health job
// (src/lib/health.ts) hands each new alert here beside the staff email.
//
// The first attempt is made at once, in the job. A failure goes on the `notices` queue
// (src/queues/notices.ts), told apart from the notices to apps by its `alert` field, and is retried
// after each ALERT_RETRY_DELAYS_S step. The `notices` queue, not `sign-in-codes`: it is the queue for
// pushes to other people's HTTP endpoints, with their timeouts and backoff, so a slow receiver
// never holds up a person's sign-in code. Each retry reads the URL and secret again: a removed
// webhook stops its retries, a new secret signs them. The last failure is audited
// (`health.alert_webhook_failed`), so staff can see the alert did not arrive.
import type { QueueMessage } from "void";
import { env } from "void/env";
import { logger } from "void/log";
import { AUDIT_ACTIONS } from "./admin-catalog";
import {
  ALERT_RETRY_DELAYS_S,
  ALERT_WEBHOOK_NAMES,
  alertWebhookHost,
  alertWebhookUrlProblem,
  postAlert,
} from "./alert-webhook-spec";
import type { AlertFetch, AlertPayload } from "./alert-webhook-spec";
import { logAudit } from "./audit";
import { queueProducer } from "./queue-producer";
import { readStringProp } from "./setup-spec";

/** A queued retry of one alert, on the `notices` queue (told apart by `alert`). */
export interface AlertWebhookMessage {
  alert: AlertPayload;
  /** Attempts made before the queue (the first, in the health job). */
  attempts: number;
}

/** A message on the `notices` queue that is an alert, not a notice to an app. */
export function isAlertMessage(body: unknown): body is AlertWebhookMessage {
  return typeof body === "object" && body !== null && "alert" in body;
}

/** The webhook as the Worker holds it, or null while it isn't set up (or its URL is unusable). */
export function alertWebhookConfig(
  workerEnv: unknown = env,
): { url: string; secret: string } | null {
  const [urlName, secretName] = ALERT_WEBHOOK_NAMES;
  const url = readStringProp(workerEnv, urlName);
  const secret = readStringProp(workerEnv, secretName);
  if (!url || !secret || alertWebhookUrlProblem(url) !== null) {
    return null;
  }
  return { url, secret };
}

/** What happened to one alert's webhook: sent, queued for a retry, failed for good, or not set up. */
export type AlertWebhookOutcome =
  | { kind: "sent" }
  | { kind: "queued"; error: string }
  | { kind: "failed"; error: string }
  | { kind: "off" };

export interface AlertDeliveryOptions {
  fetch?: AlertFetch;
  now?: number;
  /** The Worker env to read the webhook from (void/env by default). */
  env?: unknown;
}

/** The first attempt, from the health job; a failure goes on the queue. Never throws. */
export async function deliverAlertWebhook(
  payload: AlertPayload,
  options: AlertDeliveryOptions = {},
): Promise<AlertWebhookOutcome> {
  const config = alertWebhookConfig(options.env);
  if (!config) {
    return { kind: "off" };
  }
  const attempt = await postAlert(config, payload, options);
  if (attempt.ok) {
    return { kind: "sent" };
  }
  const queue = queueProducer("notices");
  if (queue) {
    try {
      const message: AlertWebhookMessage = { alert: payload, attempts: 1 };
      await queue.send(message, { delaySeconds: ALERT_RETRY_DELAYS_S[0] });
      return { kind: "queued", error: attempt.error };
    } catch (error) {
      logger.error("remy-id: the notices queue refused an alert webhook retry", { error });
    }
  }
  return { kind: "failed", error: attempt.error };
}

/** Words for the `health.alert` audit row. */
export function alertWebhookDetail(outcome: AlertWebhookOutcome): string {
  switch (outcome.kind) {
    case "sent":
      return "Webhook accepted it.";
    case "queued":
      return `Webhook failed (${outcome.error}): retrying.`;
    case "failed":
      return `Webhook not sent: ${outcome.error}.`;
    case "off":
      return "";
  }
}

export interface AlertRetryRun {
  sent: number;
  retrying: number;
  failed: number;
  dropped: number;
}

/**
 * The `notices` queue's alerts: each sent again with the webhook the Worker holds now. Accepted:
 * done. A failure with a step left: retried after the next ALERT_RETRY_DELAYS_S step. Otherwise:
 * audited as given up. A webhook removed meanwhile: dropped (logged).
 */
export async function retryAlertWebhooks(
  messages: ReadonlyArray<QueueMessage<AlertWebhookMessage>>,
  options: AlertDeliveryOptions = {},
): Promise<AlertRetryRun> {
  const run: AlertRetryRun = { sent: 0, retrying: 0, failed: 0, dropped: 0 };
  for (const message of messages) {
    const { alert } = message.body;
    // The job made `attempts`; this delivery is the queue's `message.attempts`th.
    const attempt = message.body.attempts + message.attempts;
    try {
      const config = alertWebhookConfig(options.env);
      if (!config) {
        run.dropped++;
        logger.warn("remy-id: alert webhook removed; dropping a queued retry", { attempt });
        message.ack();
        continue;
      }
      const result = await postAlert(config, alert, options);
      if (result.ok) {
        run.sent++;
        message.ack();
        continue;
      }
      const delay = ALERT_RETRY_DELAYS_S[message.attempts];
      if (delay !== undefined) {
        run.retrying++;
        logger.warn("remy-id: alert webhook retry failed", { attempt, error: result.error });
        message.retry({ delaySeconds: delay });
        continue;
      }
      run.failed++;
      await logAudit({
        action: AUDIT_ACTIONS.healthAlertWebhookFailed,
        actorEmail: null,
        target: alert.checks.map((check) => check.id).join(","),
        detail: `Gave up sending a health alert to ${alertWebhookHost(config.url)} after ${attempt} attempts (${result.error})`,
      });
      message.ack();
    } catch (error) {
      // The runtime failed: try again shortly; the queue's maxRetries bounds this.
      logger.error("remy-id: an alert webhook retry failed to run", { error });
      message.retry({ delaySeconds: ALERT_RETRY_DELAYS_S[0] });
    }
  }
  return run;
}
