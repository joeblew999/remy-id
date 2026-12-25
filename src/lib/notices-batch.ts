// What the `notices` queue carries (src/queues/notices.ts) and how one batch is split: notices to
// apps go to their own delivery (src/lib/security-events.ts), health alerts the webhook didn't take
// to their retry (src/lib/alert-webhook.ts), told apart by the alert's `alert` field.
import type { QueueBatch, QueueMessage } from "void";
import { isAlertMessage, retryAlertWebhooks } from "./alert-webhook";
import type { AlertRetryRun, AlertWebhookMessage } from "./alert-webhook";
import { deliverNoticeMessages } from "./security-events";
import type { DeliveryRun, NoticeMessage } from "./security-events";

/** A message on the `notices` queue. */
export type OutboundMessage = NoticeMessage | AlertWebhookMessage;

function isAlert(
  message: QueueMessage<OutboundMessage>,
): message is QueueMessage<AlertWebhookMessage> {
  return isAlertMessage(message.body);
}

function isNotice(message: QueueMessage<OutboundMessage>): message is QueueMessage<NoticeMessage> {
  return !isAlertMessage(message.body);
}

/** One batch: the notices delivered, then the alerts retried, each acked or retried on its own. */
export async function deliverOutbound(
  batch: QueueBatch<OutboundMessage>,
): Promise<{ notices: DeliveryRun; alerts: AlertRetryRun }> {
  const notices = await deliverNoticeMessages({
    ...batch,
    messages: batch.messages.filter(isNotice),
  });
  const alerts = await retryAlertWebhooks(batch.messages.filter(isAlert));
  return { notices, alerts };
}
