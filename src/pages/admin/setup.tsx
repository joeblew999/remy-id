// Admin Setup Guide powered by oRPC (`rpc.setup.status`) and shadcn/ui.
// Shows the SAME checklist as `bun run doctor` — rows, order, labels, status words and commands all
// come from src/lib/setup-checklist.ts, so CLI and Web stay aligned.
// Web = live status + copy-ready URLs and steps. Terminal (`bun run setup`) = save secrets to the
// secrets store, sync to Cloudflare, and check drift (the Worker cannot see the store).
// Secret *values* never cross the browser — only key names, booleans, public hints, and URLs.
// Each row is one line; "Steps" opens its setup guide, "Manage" its Remove / Turn off controls.
// Remove: the Worker removes what lives in D1 itself (MCP client) after a two-step inline confirm
// that says what will happen; Worker secrets + the secrets store are removed from the terminal, so the
// page shows that command (rules: setup-checklist.ts removeVia), plus the provider-console steps it
// walks (delete the Google OAuth client, the Apple Services ID and key: removalGuide in
// setup-providers.ts), collapsed.
// Email OTP is a switch the Worker flips itself: "Turn off" (setup.remove) and, once off,
// "Turn back on" (setup.restore, rules: setup-checklist.ts restoreVia). Core secrets are removed
// from the terminal like the other Worker secrets. Outcomes are shown under the row they belong to.
import {
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  Power,
  PowerOff,
  SquareTerminal,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { RefreshButton, usePageRefresh } from "../../components/AdminKit";
import { AdminLayout } from "../../components/AdminLayout";
import { ConfirmAction } from "../../components/ConfirmAction";
import { CommandChip, CopyField, StepList } from "../../components/SetupSteps";
import { FeedbackNotice, InlineNotice, useFeedback } from "../../components/Notice";
import type { Feedback, NoticeTone } from "../../components/Notice";
import { Button } from "../../components/ui/button";
import type { ProviderSetup, SetupStatus, SetupStep } from "../../contract";
import type { AccountMe } from "../../contract/account";
import { adminArea } from "../../lib/admin/admin-catalog";
import {
  DOCTOR_COMMAND,
  SETUP_COMMAND,
  setupItem,
  SETUP_STATUS_LABEL,
  SETUP_TIERS,
  SETUP_TIER_TITLE,
  tierCounts,
} from "../../lib/setup/setup-checklist";
import type { SetupStatusWord } from "../../lib/setup/setup-checklist";
import { rpc } from "../../lib/shared/rpc-client";
import { cn } from "../../lib/shared/utils";
import { can } from "../../lib/auth/viewer";
import type { Props } from "./setup.server";

const AREA = adminArea("setup");

type ChecklistRow = SetupStatus["readiness"][number];

const STATUS_STYLE: Record<SetupStatusWord, { icon: ReactNode; text: string }> = {
  ok: { icon: <CircleCheck className="h-4 w-4 text-emerald-600" />, text: "text-emerald-700" },
  missing: {
    icon: <Circle className="h-4 w-4 text-muted-foreground" />,
    text: "text-muted-foreground",
  },
  drifted: { icon: <TriangleAlert className="h-4 w-4 text-amber-600" />, text: "text-amber-700" },
  warn: { icon: <CircleAlert className="h-4 w-4 text-red-600" />, text: "text-red-700" },
};

function RowSummary({
  row,
  toggle,
}: {
  row: ChecklistRow;
  /** Word on the expand control ("Steps" or "Manage"); null for a row with nothing to open. */
  toggle: string | null;
}) {
  const style = STATUS_STYLE[row.status];
  return (
    <div className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span className="mt-0.5 shrink-0" aria-hidden="true">
          {style.icon}
        </span>
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-medium text-foreground">{row.label}</span>
            <span className={cn("text-xs font-medium", style.text)}>
              {SETUP_STATUS_LABEL[row.status]}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">{row.detail}</p>
        </div>
      </div>
      {row.command || toggle ? (
        <div className="flex shrink-0 items-center gap-2 pl-7 sm:pl-0">
          {row.command ? <CommandChip command={row.command} /> : null}
          {toggle ? (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <span className="group-open:hidden">{toggle}</span>
              <span className="hidden group-open:inline">Hide</span>
              <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function KeyNames({ names }: { names: Array<string> }) {
  if (names.length === 0) {
    return <span>None</span>;
  }
  return (
    <>
      {names.map((name, i) => (
        <span key={name}>
          {i > 0 ? ", " : ""}
          <code className="font-mono text-foreground">{name}</code>
        </span>
      ))}
    </>
  );
}

/** Who does a step: someone signed in to the provider's console, or an admin's terminal. */
type ResultHandler = (tone: NoticeTone, text: string) => void;

/**
 * Undo one item so its setup can be run again. "server" items are removed here (two-step inline
 * confirm that says what will happen, no browser dialog); "terminal" items show the command, since
 * only a terminal can change Worker secrets and the secrets store.
 */
function RemoveSection({
  row,
  steps,
  onResult,
}: {
  row: ChecklistRow;
  /** Provider-console steps, then the terminal step (empty when there is no console part). */
  steps: Array<SetupStep>;
  onResult: ResultHandler;
}) {
  const item = setupItem(row.id);

  if (row.removeVia === "none" || row.status === "missing") {
    return null;
  }

  // "Turn off" for a switch (email codes), "Remove" for everything else.
  const RemoveIcon = item.removeLabel === "Turn off" ? PowerOff : Trash2;

  async function remove() {
    try {
      const result = await rpc.setup.remove({ id: row.id });
      // The row re-renders as Missing (and this section disappears): the row keeps the message.
      onResult(
        result.outcome === "removed" || result.outcome === "absent" ? "success" : "info",
        result.message,
      );
    } catch (error_) {
      onResult(
        "error",
        error_ instanceof Error
          ? error_.message
          : "We couldn't remove this item. Please try again.",
      );
    }
  }

  return (
    <div className="space-y-2 border-t border-border pt-3">
      {row.removeVia === "terminal" && row.removeCommand ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <SquareTerminal className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              {item.removeLabel} from a terminal
            </span>
            <CommandChip command={row.removeCommand} />
          </div>
          <p className="text-xs text-muted-foreground">{item.removeNote}</p>
        </>
      ) : (
        <ConfirmAction
          icon={RemoveIcon}
          label={item.removeLabel}
          question={`${item.removeLabel} ${row.label}?`}
          effect={item.removeNote}
          onConfirm={remove}
        />
      )}
      {steps.some((step) => step.actor === "browser") ? (
        <details className="group/remove">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRight className="h-3 w-3 transition-transform group-open/remove:rotate-90" />
            Removal steps ({steps.length})
          </summary>
          <div className="pt-3">
            <StepList steps={steps} />
          </div>
        </details>
      ) : null}
    </div>
  );
}

/**
 * Whether the Worker can set this row's item up again itself: removed, or (the try-it page's
 * client) changed from what it needs. Items that need the secrets store show their terminal
 * command in the row instead.
 */
function canRestoreHere(row: ChecklistRow): boolean {
  return row.restoreVia === "server" && (row.status === "missing" || row.status === "warn");
}

/**
 * Set a removed item up again where the Worker can do it itself (email codes back on, the try-it
 * page's client registered again).
 */
function RestoreSection({ row, onResult }: { row: ChecklistRow; onResult: ResultHandler }) {
  const [busy, setBusy] = useState(false);
  const item = setupItem(row.id);

  if (!canRestoreHere(row)) {
    return null;
  }

  async function restore() {
    setBusy(true);
    try {
      const result = await rpc.setup.restore({ id: row.id });
      // The row re-renders as Ready (and this section disappears): the row keeps the message.
      onResult(result.outcome === "terminal" ? "info" : "success", result.message);
    } catch (error_) {
      onResult(
        "error",
        error_ instanceof Error
          ? error_.message
          : "We couldn't turn this item back on. Please try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  // The fix for a switched-off item: this row's one primary button.
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <Button size="sm" onClick={() => void restore()} disabled={busy}>
        <Power className="h-3.5 w-3.5" aria-hidden="true" />
        {busy
          ? item.removeLabel === "Turn off"
            ? "Turning on…"
            : "Setting up…"
          : item.restoreLabel}
      </Button>
      <p className="text-xs text-muted-foreground">{item.restoreNote}</p>
    </div>
  );
}

function ProviderGuide({ provider }: { provider: ProviderSetup }) {
  return (
    <div className="space-y-4">
      {provider.warning ? (
        <div
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
        >
          {provider.warning}
        </div>
      ) : null}

      <p className="text-xs leading-relaxed text-muted-foreground">
        Secrets store: {provider.secretsStore.label} ({provider.secretsStore.place}) · On the
        Worker: <KeyNames names={provider.configuredKeys} />
        {provider.missingKeys.length > 0 ? (
          <>
            {" "}
            · Missing: <KeyNames names={provider.missingKeys} />
          </>
        ) : null}
        {provider.hint ? <> · {provider.hint}</> : null}
      </p>

      <StepList steps={provider.steps} />
    </div>
  );
}

function McpGuide({ mcp }: { mcp: SetupStatus["mcp"] }) {
  return (
    <div className="space-y-3">
      <p className="text-xs leading-relaxed text-muted-foreground">
        MCP uses Remy ID&apos;s own OAuth 2.1 sign-in and is open to staff only. MCP clients sign in
        through the staff-only OAuth client{" "}
        <code className="font-mono text-foreground">{mcp.clientId}</code>, a public client with no
        secret. To register it, run{" "}
        <code className="font-mono text-foreground">bun run setup mcp</code>; to add it to Claude
        Code, run <code className="font-mono text-foreground">bun run mcp:connect -- --apply</code>.
        Tools: <KeyNames names={mcp.tools} />.
      </p>
      <div className="space-y-1.5">
        <CopyField label="MCP URL" value={mcp.url} />
        <CopyField label="Client ID" value={mcp.clientId} />
        {mcp.redirectUris.map((uri, i) => (
          <CopyField key={uri} label={`Redirect URI ${i + 1}`} value={uri} />
        ))}
        <CopyField label="Claude Code command" value={mcp.claudeCodeCommand} />
        <CopyField label="OAuth discovery" value={mcp.metadataUrl} />
      </div>
    </div>
  );
}

function ChecklistItemRow({
  viewer,
  row,
  setup,
  notice,
  onResult,
  onDismissNotice,
}: {
  viewer: AccountMe;
  row: ChecklistRow;
  setup: SetupStatus;
  /** The outcome of this row's last Remove / Turn off / Turn back on, shown under the row. */
  notice: Feedback | null;
  onResult: ResultHandler;
  onDismissNotice: () => void;
}) {
  const provider = setup.providers.find((p) => p.id === row.id);
  const guide = provider ? (
    <ProviderGuide provider={provider} />
  ) : row.id === "mcp" ? (
    <McpGuide mcp={setup.mcp} />
  ) : null;
  // Shown only to a viewer who may do it (setup.remove / setup.restore); the server still decides.
  const removable =
    row.removeVia !== "none" && row.status !== "missing" && can(viewer, "setup:remove");
  const restorable = canRestoreHere(row) && can(viewer, "setup:write");
  const noticeLine = (
    <FeedbackNotice feedback={notice} onDismiss={onDismissNotice} className="mb-3 ml-7" />
  );

  if (!guide && !removable && !restorable) {
    return (
      <li>
        <RowSummary row={row} toggle={null} />
        {noticeLine}
      </li>
    );
  }

  // Rows that need attention open by default; everything else stays one line.
  const needsAttention = row.status === "warn" || row.status === "drifted" || restorable;
  return (
    <li>
      <details open={needsAttention} className="group">
        <summary className="cursor-pointer list-none rounded-md hover:bg-accent/40 [&::-webkit-details-marker]:hidden">
          {/* "Manage" when the panel has something to do (remove, turn off/on), "Steps" for a guide. */}
          <RowSummary row={row} toggle={removable || restorable ? "Manage" : "Steps"} />
        </summary>
        <div className="mb-4 ml-7 space-y-4 border-l border-border pt-1 pl-4">
          {guide}
          {removable ? (
            <RemoveSection row={row} steps={provider?.removeSteps ?? []} onResult={onResult} />
          ) : null}
          {restorable ? <RestoreSection row={row} onResult={onResult} /> : null}
        </div>
      </details>
      {noticeLine}
    </li>
  );
}

export default function AdminSetupPage({ viewer, setup, loadError }: Props) {
  const feedback = useFeedback();
  const { refreshing, refresh, reload } = usePageRefresh();

  return (
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description="What is set up, what is missing and what to do next. Secrets are entered in the terminal, never in the browser."
      actions={<RefreshButton onRefresh={refresh} refreshing={refreshing} />}
    >
      {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}

      {!setup ? null : (
        <>
          {setup.nextAction ? (
            <section
              aria-label="Next action"
              className="flex flex-col gap-2 rounded-lg border border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm">
                  <span className="text-muted-foreground">Next: </span>
                  <span className="font-medium text-foreground">{setup.nextAction.title}</span>
                </p>
                <p className="text-xs text-muted-foreground">{setup.nextAction.reason}</p>
              </div>
              <CommandChip command={setup.nextAction.command} />
            </section>
          ) : (
            <section
              aria-label="Next action"
              className="flex items-start gap-2 rounded-lg border border-border px-4 py-3 text-sm text-foreground"
            >
              <CircleCheck
                className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600"
                aria-hidden="true"
              />
              <span>
                Everything the Worker can check is set up. To confirm that the secrets store
                matches, run <code className="font-mono text-foreground">{DOCTOR_COMMAND}</code>.
              </span>
            </section>
          )}

          {SETUP_TIERS.map((tier) => {
            const rows = setup.readiness.filter((row) => row.tier === tier);
            const { ready, total } = tierCounts(rows, tier);
            return (
              <section key={tier} aria-label={SETUP_TIER_TITLE[tier]} className="space-y-1">
                <div className="flex items-baseline justify-between gap-2">
                  <h2 className="text-sm font-semibold text-foreground">
                    {SETUP_TIER_TITLE[tier]}
                  </h2>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {ready}/{total} ready
                  </span>
                </div>
                <ul className="divide-y divide-border border-y border-border">
                  {rows.map((row) => (
                    <ChecklistItemRow
                      key={row.id}
                      viewer={viewer}
                      row={row}
                      setup={setup}
                      notice={feedback.at(row.id)}
                      onDismissNotice={feedback.clear}
                      onResult={(tone, text) => {
                        feedback.show(row.id, tone, text);
                        if (tone !== "error") {
                          void reload();
                        }
                      }}
                    />
                  ))}
                </ul>
              </section>
            );
          })}

          {setup.apps ? (
            <section aria-label="Apps" className="space-y-1">
              <div className="flex items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">Apps</h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {setup.apps.count} added
                </span>
              </div>
              <div className="flex flex-col gap-1 border-y border-border py-2 text-xs text-muted-foreground">
                <span>
                  Each Remy app is added and removed as a whole, with its OAuth clients, iPhone
                  bundle ID (with Sign in with Apple) and Android package.{" "}
                  <a className="font-medium text-foreground underline" href={setup.apps.page}>
                    Manage apps
                  </a>{" "}
                  or run <CommandChip command={setup.apps.command} />
                </span>
                {setup.apps.problems.map((problem) => (
                  <span key={problem} className="text-amber-700">
                    {problem}
                  </span>
                ))}
              </div>
            </section>
          ) : null}

          <section
            aria-label="Terminal"
            className="flex flex-col gap-2 text-xs text-muted-foreground sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4"
          >
            <span>
              The Worker can&apos;t read the secrets store, so these steps run in the terminal:
            </span>
            <span className="inline-flex items-center gap-2">
              Save and sync secrets <CommandChip command={SETUP_COMMAND} />
            </span>
            <span className="inline-flex items-center gap-2">
              Compare the secrets store with the Worker <CommandChip command={DOCTOR_COMMAND} />
            </span>
          </section>
        </>
      )}
    </AdminLayout>
  );
}
