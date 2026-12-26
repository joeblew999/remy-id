import { Archive, Trash2 } from "lucide-react";
import {
  EmptyState,
  ListCard,
  RefreshButton,
  SummaryLine,
  metaLine,
  usePageRefresh,
  useWhen,
} from "../../components/AdminKit";
import { AdminLayout } from "../../components/AdminLayout";
import { ConfirmAction } from "../../components/ConfirmAction";
import { FeedbackNotice, InlineNotice, useFeedback } from "../../components/Notice";
import { Badge } from "../../components/ui/badge";
import {
  KEY_RETIRE_GRACE_HOURS,
  KEY_SIGNING_HINT,
  KEY_SIGNING_LABEL,
  KEY_STATUS_LABEL,
  adminArea,
  capabilityLabel,
} from "../../lib/admin/admin-catalog";
import type { KeyStatus } from "../../lib/admin/admin-catalog";
import { rpc } from "../../lib/shared/rpc-client";
import { rpcErrorMessage } from "../../lib/shared/rpc-errors";
import { cn } from "../../lib/shared/utils";
import { can } from "../../lib/auth/viewer";
import type { Props } from "./keys.server";

const AREA = adminArea("keys");

// "Active" is the normal state, so it stays muted; only the lifecycle states that need a look get colour.
const STATUS_TEXT: Record<KeyStatus, string> = {
  next: "text-sky-700",
  active: "text-muted-foreground",
  retiring: "text-amber-700",
  expired: "text-red-700",
};

export default function AdminKeysPage({ viewer, keys, loadError }: Props) {
  const feedback = useFeedback();
  const when = useWhen();
  const { refreshing, refresh, reload } = usePageRefresh();

  async function retireKey(keyId: string) {
    const at = `key:${keyId}`;
    try {
      const data = await rpc.keys.retire({ keyId });
      await reload();
      const stillSigning = data.keys.some((k) => k.id === keyId && k.signing);
      feedback.success(
        at,
        `Scheduled key ${keyId} to retire. It expires in ${KEY_RETIRE_GRACE_HOURS} hours.${stillSigning ? ` ${KEY_SIGNING_HINT}` : ""}`,
      );
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    }
  }

  async function pruneExpired() {
    try {
      const data = await rpc.keys.prune({});
      await reload();
      feedback.success(
        "prune",
        `Removed ${data.pruned} expired signing ${data.pruned === 1 ? "key" : "keys"} from JWKS.`,
      );
    } catch (error_) {
      feedback.error("prune", rpcErrorMessage(error_));
    }
  }

  const list = keys ?? [];
  const expiredCount = list.filter((k) => k.status === "expired").length;

  return (
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description={AREA.description}
      actions={<RefreshButton onRefresh={refresh} refreshing={refreshing} />}
    >
      <div className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          {keys ? (
            <SummaryLine
              items={[
                {
                  value: list.length,
                  label: list.length === 1 ? "key in JWKS" : "keys in JWKS",
                },
                { value: expiredCount, label: KEY_STATUS_LABEL.expired.toLowerCase() },
              ]}
            />
          ) : null}
          {can(viewer, "keys:prune") ? (
            <ConfirmAction
              align="end"
              icon={Trash2}
              label={`${capabilityLabel("keys.prune")} (${expiredCount})`}
              question={`Remove ${expiredCount} expired ${expiredCount === 1 ? "key" : "keys"} from JWKS?`}
              confirmLabel={capabilityLabel("keys.prune")}
              busyLabel="Removing…"
              disabled={!keys || expiredCount === 0}
              onConfirm={pruneExpired}
            />
          ) : null}
        </div>
        <FeedbackNotice feedback={feedback.at("prune")} onDismiss={feedback.clear} />
      </div>

      {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}

      {!keys ? null : list.length > 0 ? (
        <ListCard busy={refreshing}>
          {list.map((key) => {
            const at = `key:${key.id}`;
            return (
              <li key={key.id} className="space-y-2 px-4 py-3">
                {/* Wraps the confirm row below the text when it needs the width. */}
                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-x-4">
                  <div className="min-w-0 flex-1 space-y-0.5 sm:min-w-96">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-mono text-sm font-medium break-all">{key.id}</span>
                      {key.signing ? (
                        <Badge variant="secondary" title={KEY_SIGNING_HINT}>
                          {KEY_SIGNING_LABEL}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      <span className={cn("font-medium", STATUS_TEXT[key.status])}>
                        {KEY_STATUS_LABEL[key.status]}
                      </span>
                      {" · "}
                      {metaLine([
                        `${key.alg}${key.crv ? ` (${key.crv})` : ""}`,
                        `Created ${when(key.createdAt)}`,
                        `Expires ${when(key.expiresAt)}`,
                      ])}
                    </p>
                  </div>
                  {key.status === "active" && can(viewer, "keys:write") ? (
                    <ConfirmAction
                      align="end"
                      icon={Archive}
                      label={capabilityLabel("keys.retire")}
                      question={`Retire key ${key.id.slice(0, 8)}…?`}
                      effect={`It expires in ${KEY_RETIRE_GRACE_HOURS} hours and stays in JWKS until then.${key.signing ? ` ${KEY_SIGNING_HINT}` : ""}`}
                      confirmLabel="Retire key"
                      busyLabel="Retiring…"
                      onConfirm={() => retireKey(key.id)}
                    />
                  ) : null}
                </div>
                <FeedbackNotice feedback={feedback.at(at)} onDismiss={feedback.clear} />
              </li>
            );
          })}
        </ListCard>
      ) : (
        <EmptyState>No signing keys are published in JWKS yet.</EmptyState>
      )}
    </AdminLayout>
  );
}
