// Admin Setup Guide powered by oRPC (`rpc.setup.status`) and shadcn/ui.
// Shows the SAME checklist as `bun run doctor` — rows, order, labels, status words and commands all
// come from src/lib/setup-checklist.ts, so CLI and Web stay aligned.
// Web = live status + copy-ready URLs and steps. Terminal (`bun run setup`) = save secrets to
// NodeWarden, sync to Cloudflare, and check drift (the Worker cannot see NodeWarden).
// Secret *values* never cross the browser — only key names, booleans, public hints, and URLs.
// Remove: the Worker removes what lives in D1 itself (MCP client); Worker secrets + NodeWarden are
// removed from the terminal, so the page shows that command (rules: setup-checklist.ts removeVia),
// plus the provider-console steps it walks (delete the Google OAuth client, the Apple Services ID
// and key: removalGuide in setup-providers.ts), collapsed.
// Email OTP is a switch the Worker flips itself: "Turn off" (setup.remove) and, once off,
// "Turn back on" (setup.restore, rules: setup-checklist.ts restoreVia). Core secrets are removed
// from the terminal like the other Worker secrets.
import {
  Check,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  Copy,
  ExternalLink,
  Globe,
  Power,
  PowerOff,
  RefreshCw,
  SquareTerminal,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { useEffect, useState } from "react";
import { AdminLayout } from "../../components/AdminLayout";
import { Button, buttonVariants } from "../../components/ui/button";
import type { MeResponse, ProviderSetup, SetupStatus, SetupStep } from "../../contract";
import {
  DOCTOR_COMMAND,
  SETUP_COMMAND,
  setupItem,
  SETUP_STATUS_LABEL,
  SETUP_TIERS,
  SETUP_TIER_TITLE,
  tierCounts,
} from "../../lib/setup-checklist";
import type { SetupStatusWord } from "../../lib/setup-checklist";
import { rpc } from "../../lib/rpc-client";
import { cn } from "../../lib/utils";

type ChecklistRow = SetupStatus["readiness"][number];

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);

  async function copy(event: MouseEvent) {
    // Rows live inside <summary>; copying must not also expand/collapse the row.
    event.preventDefault();
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API may be unavailable outside HTTPS.
    }
  }

  return (
    <Button
      variant="ghost"
      size="sm"
      className="h-7 w-7 shrink-0 px-0 text-muted-foreground hover:text-foreground"
      onClick={(event) => void copy(event)}
      aria-label={copied ? `Copied ${label}` : `Copy ${label}`}
      title={copied ? "Copied" : `Copy ${label}`}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-emerald-700" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
    </Button>
  );
}

/** A terminal command with a copy button, sized to sit inline in a row. */
function CommandChip({ command }: { command: string }) {
  return (
    <span className="inline-flex max-w-full items-center gap-0.5 rounded-md border border-input bg-background pl-2.5">
      <code className="truncate font-mono text-xs text-foreground">{command}</code>
      <CopyButton value={command} label={command} />
    </span>
  );
}

/** Label + copyable value (URLs, names) inside an expanded guide. */
function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-1 items-center gap-1 sm:grid-cols-[7rem_1fr]">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="flex min-w-0 items-center gap-0.5 rounded-md border border-input bg-background pl-2.5">
        <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={value}>
          {value}
        </code>
        <CopyButton value={value} label={label} />
      </div>
    </div>
  );
}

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
  expandable,
  expandLabel = "Steps",
}: {
  row: ChecklistRow;
  expandable: boolean;
  expandLabel?: string;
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
      <div className="flex shrink-0 items-center gap-2 pl-7 sm:pl-0">
        {row.command ? <CommandChip command={row.command} /> : null}
        {expandable ? (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <span className="group-open:hidden">{expandLabel}</span>
            <span className="hidden group-open:inline">Hide</span>
            <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />
          </span>
        ) : null}
      </div>
    </div>
  );
}

function KeyNames({ names }: { names: Array<string> }) {
  if (names.length === 0) {
    return <span>none</span>;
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
function StepActor({ actor }: { actor: "browser" | "terminal" }) {
  const terminal = actor === "terminal";
  const Icon = terminal ? SquareTerminal : Globe;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground"
      title={
        terminal
          ? "Run in an admin's terminal (NodeWarden must be unlocked)"
          : "Do in the browser, signed in to the provider's console"
      }
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {terminal ? "Terminal" : "Browser"}
    </span>
  );
}

/**
 * Undo one item so its setup can be run again. "server" items are removed here (two-step confirm,
 * no browser dialog); "terminal" items show the command, since only a terminal can change Worker
 * secrets and NodeWarden.
 */
function RemoveSection({
  row,
  steps,
  onChanged,
}: {
  row: ChecklistRow;
  /** Provider-console steps, then the terminal step (empty when there is no console part). */
  steps: Array<SetupStep>;
  onChanged: (notice: string) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const item = setupItem(row.id);
  const note = item.removeNote;
  // "Turn off" for a switch (email codes), "Remove" for everything else.
  const RemoveIcon = item.restoreVia === "server" ? PowerOff : Trash2;

  if (row.removeVia === "none" || row.status === "missing") {
    return null;
  }

  async function remove() {
    setBusy(true);
    setFailed(false);
    try {
      const result = await rpc.setup.remove({ id: row.id });
      setConfirming(false);
      // The row re-renders as Missing (and this section disappears): the page keeps the message.
      onChanged(result.message);
    } catch (error_) {
      setFailed(true);
      setMessage(error_ instanceof Error ? error_.message : "Could not remove it.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 border-t border-border pt-3">
      {row.removeVia === "terminal" && row.removeCommand ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <Trash2 className="h-3 w-3" aria-hidden="true" />
            Remove from the terminal:
          </span>
          <CommandChip command={row.removeCommand} />
        </div>
      ) : confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-foreground">
            {item.removeLabel} {row.label}?
          </span>
          <Button variant="destructive" size="sm" onClick={() => void remove()} disabled={busy}>
            {busy ? "Working..." : item.removeLabel}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setConfirming(false)} disabled={busy}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button
          variant="outline"
          size="sm"
          className="text-muted-foreground"
          onClick={() => {
            setMessage(null);
            setConfirming(true);
          }}
        >
          <RemoveIcon className="h-3.5 w-3.5" />
          {item.removeLabel}
        </Button>
      )}
      <p className="text-xs text-muted-foreground">{note}</p>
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
      {message ? (
        <p
          role={failed ? "alert" : "status"}
          className={cn("text-xs", failed ? "text-red-700" : "text-foreground")}
        >
          {message}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Set a removed item up again where the Worker can do it itself (email codes back on). Items that
 * need NodeWarden show their terminal command in the row instead.
 */
function RestoreSection({
  row,
  onChanged,
}: {
  row: ChecklistRow;
  onChanged: (notice: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const item = setupItem(row.id);

  if (row.restoreVia !== "server" || row.status !== "missing") {
    return null;
  }

  async function restore() {
    setBusy(true);
    setError(null);
    try {
      const result = await rpc.setup.restore({ id: row.id });
      // The row re-renders as Ready (and this section disappears): the page keeps the message.
      onChanged(result.message);
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : "Could not turn it back on.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <Button variant="outline" size="sm" onClick={() => void restore()} disabled={busy}>
        <Power className="h-3.5 w-3.5" />
        {busy ? "Working..." : item.restoreLabel}
      </Button>
      <p className="text-xs text-muted-foreground">{item.restoreNote}</p>
      {error ? (
        <p role="alert" className="text-xs text-red-700">
          {error}
        </p>
      ) : null}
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
        NodeWarden folder: <code className="font-mono text-foreground">{provider.vaultFolder}</code>{" "}
        · On Worker: <KeyNames names={provider.configuredKeys} />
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

/** Numbered steps (setup or removal), each marked Browser or Terminal. */
function StepList({ steps }: { steps: Array<SetupStep> }) {
  return (
    <ol className="space-y-4">
      {steps.map((step) => (
        <li key={step.id} className="grid grid-cols-[1.75rem_1fr] gap-x-2">
          <span className="flex h-6 w-6 items-center justify-center rounded-full border border-border font-mono text-[11px] text-muted-foreground">
            {Number(step.number)}
          </span>
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2">
                <span className="text-sm font-medium text-foreground">{step.title}</span>
                <StepActor actor={step.actor} />
              </span>
              {step.actionUrl && step.actionLabel ? (
                <a
                  href={step.actionUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonVariants({ variant: "outline", size: "sm", className: "h-7" })}
                >
                  {step.actionLabel}
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : null}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{step.description}</p>
            {step.fields.length > 0 ? (
              <div className="space-y-1.5">
                {step.fields.map((field) => (
                  <CopyField
                    key={`${step.id}:${field.label}`}
                    label={field.label}
                    value={field.value}
                  />
                ))}
              </div>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

function McpGuide({ mcp }: { mcp: SetupStatus["mcp"] }) {
  return (
    <div className="space-y-3">
      <p className="text-xs leading-relaxed text-muted-foreground">
        Protected by Remy ID&apos;s own OAuth 2.1 and restricted to{" "}
        <code className="font-mono text-foreground">ADMIN_EMAILS</code>. MCP clients sign in with
        the staff-only client <code className="font-mono text-foreground">{mcp.clientId}</code>;{" "}
        <code className="font-mono text-foreground">bun run setup mcp</code> registers it and keeps
        its secret in NodeWarden as{" "}
        <code className="font-mono text-foreground">MCP_CLIENT_SECRET</code>. Tools:{" "}
        <KeyNames names={mcp.tools} />.
      </p>
      <div className="space-y-1.5">
        <CopyField label="MCP URL" value={mcp.url} />
        <CopyField label="Client ID" value={mcp.clientId} />
        {mcp.redirectUris.map((uri, i) => (
          <CopyField key={uri} label={`Redirect URI ${i + 1}`} value={uri} />
        ))}
        <CopyField label="Claude Code" value={mcp.claudeCodeCommand} />
        <CopyField label="OAuth discovery" value={mcp.metadataUrl} />
      </div>
    </div>
  );
}

function ChecklistItemRow({
  row,
  setup,
  onChanged,
}: {
  row: ChecklistRow;
  setup: SetupStatus;
  onChanged: (notice: string) => void;
}) {
  const provider = setup.providers.find((p) => p.id === row.id);
  const guide = provider ? (
    <ProviderGuide provider={provider} />
  ) : row.id === "mcp" ? (
    <McpGuide mcp={setup.mcp} />
  ) : null;
  const removable = row.removeVia !== "none" && row.status !== "missing";
  const restorable = row.restoreVia === "server" && row.status === "missing";

  if (!guide && !removable && !restorable) {
    return (
      <li>
        <RowSummary row={row} expandable={false} />
      </li>
    );
  }

  // Rows that need attention open by default; everything else stays one line.
  const needsAttention = row.status === "warn" || row.status === "drifted" || restorable;
  return (
    <li>
      <details open={needsAttention} className="group">
        <summary className="cursor-pointer list-none rounded-md hover:bg-accent/40 [&::-webkit-details-marker]:hidden">
          <RowSummary row={row} expandable expandLabel={guide ? "Steps" : "Options"} />
        </summary>
        <div className="mb-4 ml-7 space-y-4 border-l border-border pl-4 pt-1">
          {guide}
          <RemoveSection row={row} steps={provider?.removeSteps ?? []} onChanged={onChanged} />
          <RestoreSection row={row} onChanged={onChanged} />
        </div>
      </details>
    </li>
  );
}

export default function AdminSetupPage() {
  const [status, setStatus] = useState<"loading" | "signed_out" | "forbidden" | "ready">("loading");
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  async function load() {
    setError(null);
    setRefreshing(true);
    try {
      const meRes = await fetch("/api/me");
      if (meRes.status === 401) {
        setStatus("signed_out");
        return;
      }
      const me = meRes.ok ? ((await meRes.json()) as MeResponse) : null;
      if (!me?.signedIn) {
        setStatus("signed_out");
        return;
      }
      if (!me.isAdmin) {
        setStatus("forbidden");
        return;
      }
      const data = await rpc.setup.status({});
      setSetup(data);
      setStatus("ready");
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : "Could not load setup status.");
      setStatus("ready");
    } finally {
      setRefreshing(false);
    }
  }

  useEffect(() => {
    let active = true;
    const fetchInitial = async () => {
      const meRes = await fetch("/api/me");
      if (!active) {
        return;
      }
      if (meRes.status === 401) {
        setStatus("signed_out");
        return;
      }
      const me = meRes.ok ? ((await meRes.json()) as MeResponse) : null;
      if (!active) {
        return;
      }
      if (!me?.signedIn) {
        setStatus("signed_out");
        return;
      }
      if (!me.isAdmin) {
        setStatus("forbidden");
        return;
      }
      try {
        const data = await rpc.setup.status({});
        if (active) {
          setSetup(data);
          setStatus("ready");
        }
      } catch (error_) {
        if (active) {
          setError(error_ instanceof Error ? error_.message : "Could not load setup status.");
          setStatus("ready");
        }
      }
    };
    void fetchInitial();
    return () => {
      active = false;
    };
  }, []);

  return (
    <AdminLayout
      current="/admin/setup"
      title="Setup guide"
      description="The same checklist as bun run doctor. Secrets are saved from the terminal, never in the browser."
      actions={
        status === "ready" ? (
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={refreshing}>
            <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
            Refresh
          </Button>
        ) : undefined
      }
    >
      {status === "loading" ? (
        <p className="text-sm text-muted-foreground">Loading live setup status...</p>
      ) : status === "signed_out" ? (
        <div>
          <a href="/sign-in" className={buttonVariants({ size: "lg" })}>
            Sign in
          </a>
        </div>
      ) : status === "forbidden" ? (
        <div
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
        >
          Your account is not in ADMIN_EMAILS for Remy ID.
        </div>
      ) : (
        <>
          {error ? (
            <div
              role="alert"
              className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
            >
              {error}
            </div>
          ) : null}

          {notice ? (
            <div
              role="status"
              className="flex items-start justify-between gap-3 rounded-md border border-border bg-muted/40 px-3.5 py-2.5 text-sm text-foreground"
            >
              <span>{notice}</span>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-2"
                onClick={() => setNotice(null)}
              >
                Dismiss
              </Button>
            </div>
          ) : null}

          {setup?.nextAction ? (
            <section
              aria-label="Next action"
              className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Next action
                </p>
                <p className="text-sm font-semibold text-foreground">{setup.nextAction.title}</p>
                <p className="text-xs text-muted-foreground">{setup.nextAction.reason}</p>
              </div>
              <CommandChip command={setup.nextAction.command} />
            </section>
          ) : setup ? (
            <section
              aria-label="Next action"
              className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800"
            >
              <CircleCheck className="h-4 w-4" />
              Everything the Worker can see is set up. Run {DOCTOR_COMMAND} to confirm NodeWarden is
              in sync.
            </section>
          ) : null}

          {setup
            ? SETUP_TIERS.map((tier) => {
                const rows = setup.readiness.filter((row) => row.tier === tier);
                const { ready, total } = tierCounts(rows, tier);
                return (
                  <section key={tier} aria-label={SETUP_TIER_TITLE[tier]} className="space-y-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <h2 className="text-sm font-semibold text-foreground">
                        {SETUP_TIER_TITLE[tier]}
                      </h2>
                      <span className="font-mono text-xs text-muted-foreground">
                        {ready}/{total} ready
                      </span>
                    </div>
                    <ul className="divide-y divide-border border-y border-border">
                      {rows.map((row) => (
                        <ChecklistItemRow
                          key={row.id}
                          row={row}
                          setup={setup}
                          onChanged={(message) => {
                            setNotice(message);
                            void load();
                          }}
                        />
                      ))}
                    </ul>
                  </section>
                );
              })
            : null}

          {setup ? (
            <section
              aria-label="Terminal"
              className="flex flex-col gap-2 text-xs text-muted-foreground sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4"
            >
              <span>The Worker can&apos;t see NodeWarden. From the terminal:</span>
              <span className="inline-flex items-center gap-2">
                Save &amp; sync <CommandChip command={SETUP_COMMAND} />
              </span>
              <span className="inline-flex items-center gap-2">
                Check drift <CommandChip command={DOCTOR_COMMAND} />
              </span>
            </section>
          ) : null}
        </>
      )}
    </AdminLayout>
  );
}
