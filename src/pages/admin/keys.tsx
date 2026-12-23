import { Archive, Trash2 } from "lucide-react";
import {
  AccessProblem,
  EmptyState,
  ListCard,
  ListSkeleton,
  RefreshButton,
  SkeletonText,
  SummaryLine,
  formatWhen,
  metaLine,
  useAdminData,
} from "../../components/AdminKit";
import { AdminLayout } from "../../components/AdminLayout";
import { ConfirmAction } from "../../components/ConfirmAction";
import { FeedbackNotice, InlineNotice, useFeedback } from "../../components/Notice";
import { Badge } from "../../components/ui/badge";
import type { SigningKey } from "../../contract/admin";
import {
  KEY_RETIRE_GRACE_HOURS,
  KEY_SIGNING_HINT,
  KEY_SIGNING_LABEL,
  KEY_STATUS_LABEL,
  adminArea,
  capabilityLabel,
} from "../../lib/admin-catalog";
import type { KeyStatus } from "../../lib/admin-catalog";
import { rpc } from "../../lib/rpc-client";
import { rpcErrorMessage } from "../../lib/rpc-errors";
import { cn } from "../../lib/utils";
import { useViewer } from "../../lib/use-viewer";
import { can } from "../../lib/viewer";

const AREA = adminArea("keys");

// "Active" is the normal state, so it stays muted; only the lifecycle states that need a look get colour.
const STATUS_TEXT: Record<KeyStatus, string> = {
  active: "text-muted-foreground",
  retiring: "text-amber-700",
  expired: "text-red-700",
};

export default function AdminKeysPage() {
  const feedback = useFeedback();
  const viewer = useViewer();
  const {
    status,
    data: keys,
    setData: setKeys,
    loadError,
    refreshing,
    refresh,
  } = useAdminData<Array<SigningKey>>(
    () => rpc.keys.list({}).then((data) => data.keys),
    "Could not load signing keys.",
  );

  async function retireKey(keyId: string) {
    const at = `key:${keyId}`;
    try {
      const data = await rpc.keys.retire({ keyId });
      setKeys(data.keys);
      const stillSigning = data.keys.some((k) => k.id === keyId && k.signing);
      feedback.success(
        at,
        `Scheduled ${KEY_RETIRE_GRACE_HOURS}h grace-period retirement for key ${keyId}.${stillSigning ? ` ${KEY_SIGNING_HINT}` : ""}`,
      );
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    }
  }

  async function pruneExpired() {
    try {
      const data = await rpc.keys.prune({});
      setKeys(data.keys);
      feedback.success(
        "prune",
        `Pruned ${data.pruned} expired signing ${data.pruned === 1 ? "key" : "keys"} from JWKS.`,
      );
    } catch (error_) {
      feedback.error("prune", rpcErrorMessage(error_));
    }
  }

  const list = keys ?? [];
  const expiredCount = list.filter((k) => k.status === "expired").length;
  const showPage = status === "loading" || status === "ready";

  return (
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description={AREA.description}
      actions={
        showPage ? (
          <RefreshButton
            onRefresh={refresh}
            refreshing={refreshing}
            disabled={status === "loading"}
          />
        ) : undefined
      }
    >
      {status === "signed_out" || status === "forbidden" ? (
        <AccessProblem status={status} />
      ) : (
        <>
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
              ) : (
                <SkeletonText className="w-48" />
              )}
              {can(viewer, "keys:prune") ? (
                <ConfirmAction
                  align="end"
                  icon={Trash2}
                  label={`${capabilityLabel("keys.prune")} (${expiredCount})`}
                  question={`Delete ${expiredCount} expired ${expiredCount === 1 ? "key" : "keys"} from JWKS?`}
                  confirmLabel={capabilityLabel("keys.prune")}
                  busyLabel="Pruning..."
                  disabled={!keys || expiredCount === 0}
                  onConfirm={pruneExpired}
                />
              ) : null}
            </div>
            <FeedbackNotice feedback={feedback.at("prune")} onDismiss={feedback.clear} />
          </div>

          {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}

          {!keys ? (
            status === "loading" ? (
              <ListSkeleton rows={2} label="Loading signing keys" />
            ) : null
          ) : list.length > 0 ? (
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
                            `Created ${formatWhen(key.createdAt)}`,
                            `Expires ${formatWhen(key.expiresAt)}`,
                          ])}
                        </p>
                      </div>
                      {key.status === "active" && can(viewer, "keys:write") ? (
                        <ConfirmAction
                          align="end"
                          icon={Archive}
                          label={capabilityLabel("keys.retire")}
                          question={`Retire key ${key.id.slice(0, 8)}…?`}
                          effect={`It stays in JWKS for ${KEY_RETIRE_GRACE_HOURS} hours, then expires.${key.signing ? ` ${KEY_SIGNING_HINT}` : ""}`}
                          confirmLabel="Retire"
                          busyLabel="Retiring..."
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
            <EmptyState>No signing keys found in JWKS yet.</EmptyState>
          )}
        </>
      )}
    </AdminLayout>
  );
}
