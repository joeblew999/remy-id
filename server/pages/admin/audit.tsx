import { useRouter } from "@void/react";
import { CircleCheck, CircleX, Trash2 } from "lucide-react";
import { useState } from "react";
import { routeUrl } from "void/routes";
import {
  EmptyState,
  ListCard,
  RefreshButton,
  SearchForm,
  Segmented,
  SummaryLine,
  metaLine,
  plural,
  usePageRefresh,
  useWhen,
} from "../../components/AdminKit";
import { AdminLayout } from "../../components/AdminLayout";
import { ConfirmAction } from "../../components/ConfirmAction";
import { FeedbackNotice, InlineNotice, useFeedback } from "../../components/Notice";
import { Pager } from "../../components/Pager";
import type { NoticeList } from "../../contract/identity";
import {
  AUDIT_CATEGORIES,
  AUDIT_CATEGORY_LABEL,
  AUDIT_NO_ACTOR_LABEL,
  AUDIT_OUTCOMES,
  AUDIT_OUTCOME_LABEL,
  AUDIT_RETENTION_DAYS,
  adminArea,
  capabilityLabel,
} from "../../lib/admin/admin-catalog";
import type { AuditCategoryWord, AuditOutcomeWord } from "../../lib/admin/admin-catalog";
import { COUNT_CAP, countText, pagerQueries } from "../../lib/shared/paging";
import type { PageQuery } from "../../lib/shared/paging";
import { rpc } from "../../lib/shared/rpc-client";
import {
  DELIVERY_RETRY_HOURS,
  DELIVERY_STATUSES,
  DELIVERY_STATUS_LABEL,
  SECURITY_EVENT_LABEL,
} from "../../lib/auth/security-event-types";
import { rpcErrorMessage } from "../../lib/shared/rpc-errors";
import { cn } from "../../lib/shared/utils";
import { can } from "../../lib/auth/viewer";
import type { Props } from "./audit.server";

type CategoryFilter = "all" | AuditCategoryWord;
type OutcomeFilter = "all" | AuditOutcomeWord;
const AREA = adminArea("audit");

const CATEGORY_OPTIONS: ReadonlyArray<{ value: CategoryFilter; label: string }> = [
  { value: "all", label: "All categories" },
  ...AUDIT_CATEGORIES.map((c) => ({ value: c, label: AUDIT_CATEGORY_LABEL[c] })),
];
const OUTCOME_OPTIONS: ReadonlyArray<{ value: OutcomeFilter; label: string }> = [
  { value: "all", label: "All outcomes" },
  ...AUDIT_OUTCOMES.map((o) => ({ value: o, label: AUDIT_OUTCOME_LABEL[o] })),
];

/** ISO timestamp for <time dateTime>, or undefined for a bad value (toISOString would throw). */
function isoTime(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Success stays a muted tick; a failure gets a red cross and its word, so failures stand out. */
function OutcomeMark({ outcome }: { outcome: AuditOutcomeWord }) {
  const failed = outcome === "failure";
  const Icon = failed ? CircleX : CircleCheck;
  return (
    <span className="mt-0.5 shrink-0" title={AUDIT_OUTCOME_LABEL[outcome]}>
      <Icon
        className={cn("h-4 w-4", failed ? "text-red-600" : "text-muted-foreground/60")}
        aria-hidden="true"
      />
      <span className="sr-only">{AUDIT_OUTCOME_LABEL[outcome]}</span>
    </span>
  );
}

/**
 * Notices to apps (account disabled, enabled, deleted; plans/identity-lifecycle.md): counts by
 * status, and the ones not delivered yet or given up on. Delivered ones are only counted.
 */
function NoticesToApps({ data, loadError }: { data: NoticeList | null; loadError: string | null }) {
  const formatWhen = useWhen();
  if (loadError) {
    return <InlineNotice tone="error">{loadError}</InlineNotice>;
  }
  if (!data) {
    return null;
  }
  // The newest page of notices (audit.notices pages; the rest stay in the CLI and MCP).
  const open = data.items.filter((n) => n.status === "pending" || n.status === "failed");
  const total = DELIVERY_STATUSES.reduce((sum, s) => sum + data.summary[s], 0);
  return (
    <section className="space-y-2" aria-label={capabilityLabel("audit.notices")}>
      <SummaryLine
        lead={`${capabilityLabel("audit.notices")}:`}
        items={DELIVERY_STATUSES.map((s) => ({
          value: data.summary[s],
          label: DELIVERY_STATUS_LABEL[s].toLowerCase(),
        }))}
      />
      {total === 0 ? (
        <p className="text-xs text-muted-foreground">
          No notices have been sent yet. Apps with an events URL are notified when one of their
          users is disabled, enabled or deleted.
        </p>
      ) : open.length === 0 ? null : (
        <ListCard>
          {open.map((n) => (
            <li key={n.id} className="flex gap-3 px-4 py-3">
              <OutcomeMark outcome={n.status === "failed" ? "failure" : "success"} />
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-xs font-medium text-foreground">
                  {`${DELIVERY_STATUS_LABEL[n.status]} · ${SECURITY_EVENT_LABEL[n.event]} · ${n.email ?? n.subject} → ${n.appName}`}
                </p>
                <p className="text-xs break-words text-muted-foreground">
                  {metaLine([
                    plural(n.attempts, "attempt"),
                    n.lastError ?? (n.lastStatus ? `HTTP ${n.lastStatus}` : null),
                    n.nextAttemptAt
                      ? `Next attempt ${formatWhen(n.nextAttemptAt)} (retried for up to ${DELIVERY_RETRY_HOURS} hours)`
                      : null,
                    `Queued ${formatWhen(n.createdAt)}`,
                  ])}
                </p>
              </div>
            </li>
          ))}
        </ListCard>
      )}
      {data.revocations.length > 0 ? (
        <>
          <p className="pt-2 text-xs text-muted-foreground">
            {`Sign-in revocations the provider has not yet accepted. Each is retried for up to ${DELIVERY_RETRY_HOURS} hours, then recorded in the audit log as a failure.`}
          </p>
          <ListCard>
            {data.revocations.map((r) => (
              <li key={r.id} className="flex gap-3 px-4 py-3">
                <OutcomeMark outcome="failure" />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="text-xs font-medium text-foreground">
                    {`${r.providerLabel} · ${r.email ?? r.userId} · ${r.clientId}`}
                  </p>
                  <p className="text-xs break-words text-muted-foreground">
                    {metaLine([
                      plural(r.attempts, "attempt"),
                      r.lastError,
                      `Next attempt ${formatWhen(r.nextAttemptAt)}`,
                      `Queued ${formatWhen(r.createdAt)}`,
                    ])}
                  </p>
                </div>
              </li>
            ))}
          </ListCard>
        </>
      ) : null}
    </section>
  );
}

export default function AdminAuditPage({
  viewer,
  filters,
  paging,
  audit: data,
  loadError,
  notices,
  noticesError,
}: Props) {
  const router = useRouter();
  const { category, outcome, search: searchQuery } = filters;
  const [searchInput, setSearchInput] = useState(searchQuery);
  const feedback = useFeedback();
  const formatWhen = useWhen();
  const { refreshing, refresh, reload } = usePageRefresh();

  /** The filters are the page's query: the loader reads them. */
  function applyFilters(next: {
    category?: CategoryFilter;
    outcome?: OutcomeFilter;
    search?: string;
  }) {
    const wanted = { category, outcome, search: searchQuery, ...next };
    void router.visit(
      {
        pathname: "/admin/audit",
        query: {
          category: wanted.category === "all" ? undefined : wanted.category,
          outcome: wanted.outcome === "all" ? undefined : wanted.outcome,
          q: wanted.search || undefined,
        },
      },
      { preserveScroll: true },
    );
  }
  const setCategory = (value: CategoryFilter) => applyFilters({ category: value });
  const setOutcome = (value: OutcomeFilter) => applyFilters({ outcome: value });
  const setSearchQuery = (value: string) => applyFilters({ search: value });

  async function pruneOld() {
    try {
      const result = await rpc.audit.prune({ days: AUDIT_RETENTION_DAYS });
      feedback.success(
        "prune",
        `Deleted ${plural(result.deleted, "audit event")} older than ${result.days} days.`,
      );
      await reload();
    } catch (error_) {
      feedback.error("prune", rpcErrorMessage(error_));
    }
  }

  const events = data?.events ?? [];
  // Back and Next keep the filters (src/lib/paging.ts).
  const pages = pagerQueries(paging, data?.nextCursor ?? null);
  const pageHref = (page: PageQuery | null) =>
    page &&
    routeUrl("/admin/audit", {
      query: {
        category: category === "all" ? undefined : category,
        outcome: outcome === "all" ? undefined : outcome,
        q: searchQuery || undefined,
        ...page,
      },
    });

  return (
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description={AREA.description}
      actions={<RefreshButton onRefresh={refresh} refreshing={refreshing} />}
    >
      <div className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          {data ? (
            <SummaryLine
              lead={
                data.summary.total >= COUNT_CAP
                  ? `Last 24 hours (newest ${COUNT_CAP.toLocaleString("en-US")} events only):`
                  : "Last 24 hours:"
              }
              items={[
                {
                  value: data.summary.total,
                  label: data.summary.total === 1 ? "event" : "events",
                },
                {
                  value: data.summary.succeeded,
                  label: AUDIT_OUTCOME_LABEL.success.toLowerCase(),
                },
                {
                  value: data.summary.failed,
                  label: AUDIT_OUTCOME_LABEL.failure.toLowerCase(),
                },
                { value: data.summary.admin, label: AUDIT_CATEGORY_LABEL.admin.toLowerCase() },
              ]}
            />
          ) : null}
          {can(viewer, "audit:prune") ? (
            <ConfirmAction
              align="end"
              icon={Trash2}
              label={`${capabilityLabel("audit.prune")} (over ${AUDIT_RETENTION_DAYS} days)`}
              question={`Delete audit events older than ${AUDIT_RETENTION_DAYS} days?`}
              effect="This can't be undone."
              confirmLabel={capabilityLabel("audit.prune")}
              busyLabel="Deleting…"
              disabled={!data}
              onConfirm={pruneOld}
            />
          ) : null}
        </div>
        <FeedbackNotice feedback={feedback.at("prune")} onDismiss={feedback.clear} />
      </div>

      <NoticesToApps data={notices} loadError={noticesError} />

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap gap-2">
          <Segmented
            label="Category"
            value={category}
            options={CATEGORY_OPTIONS}
            onChange={setCategory}
          />
          <Segmented
            label="Outcome"
            value={outcome}
            options={OUTCOME_OPTIONS}
            onChange={setOutcome}
          />
        </div>
        <SearchForm
          label="Search audit events by exact actor or target, or by the start of an action name (for example, auth.)"
          placeholder="Actor, target, or start of an action…"
          value={searchInput}
          onChange={setSearchInput}
          onSubmit={() => setSearchQuery(searchInput.trim())}
          onClear={() => {
            setSearchInput("");
            setSearchQuery("");
          }}
          active={searchQuery !== ""}
        />
      </div>

      {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}

      {!data ? null : (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            {events.length < data.matched
              ? `Showing ${events.length} of ${countText(data.matched)} events`
              : `Showing ${plural(events.length, "event")}`}
          </p>
          {events.length > 0 ? (
            <ListCard busy={refreshing}>
              {events.map((ev) => (
                <li key={ev.id} className="flex gap-3 px-4 py-3">
                  <OutcomeMark outcome={ev.outcome} />
                  <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-mono text-xs font-medium text-foreground">
                          {ev.action}
                        </span>
                        {ev.outcome === "failure" ? (
                          <span className="text-xs font-medium text-red-700" aria-hidden="true">
                            {AUDIT_OUTCOME_LABEL.failure}
                          </span>
                        ) : null}
                        {ev.target ? (
                          <span className="font-mono text-xs break-all text-muted-foreground">
                            {ev.target}
                          </span>
                        ) : null}
                      </div>
                      <p className="text-xs break-words text-muted-foreground">
                        {metaLine([
                          ev.actorEmail ?? AUDIT_NO_ACTOR_LABEL,
                          ev.detail,
                          [ev.ip, ev.country].filter(Boolean).join(" · "),
                        ])}
                      </p>
                    </div>
                    <time
                      dateTime={isoTime(ev.createdAt)}
                      className="shrink-0 text-xs whitespace-nowrap text-muted-foreground"
                    >
                      {formatWhen(ev.createdAt)}
                    </time>
                  </div>
                </li>
              ))}
            </ListCard>
          ) : (
            <EmptyState>No audit events match the current filters.</EmptyState>
          )}
          <Pager
            label="Audit event pages"
            backHref={pageHref(pages.back)}
            nextHref={pageHref(pages.next)}
          />
        </div>
      )}
    </AdminLayout>
  );
}
