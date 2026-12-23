// Integrated Admin Setup Guide powered by oRPC (`rpc.setup.status`) and shadcn/ui.
// Single rule: Web GUI = live status, warnings, and copy-ready URLs.
// Terminal (`bun run setup`) = save secrets to NodeWarden, sync to Cloudflare, and check drift.
// Secret *values* never cross the browser — only key names, booleans, public hints, and URLs.
import { Check, ChevronDown, Copy, ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { AdminNav } from "../../components/AdminNav";
import { Badge } from "../../components/ui/badge";
import { Button, buttonVariants } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Progress } from "../../components/ui/progress";
import type { MeResponse, ProviderSetup, SetupStatus } from "../../contract";
import { rpc } from "../../lib/rpc-client";
import { cn } from "../../lib/utils";

function CopyRow({ label, value }: { label?: string; value: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API may be unavailable outside HTTPS.
    }
  }

  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
      {label ? (
        <span className="shrink-0 text-xs font-medium text-muted-foreground sm:w-28">{label}</span>
      ) : null}
      <code className="min-w-0 flex-1 break-all rounded-sm border border-input bg-background px-2.5 py-1.5 font-mono text-xs text-foreground">
        {value}
      </code>
      <Button
        variant="outline"
        size="sm"
        className="w-full shrink-0 sm:w-auto"
        onClick={() => void copy()}
      >
        {copied ? (
          <>
            <Check className="h-3.5 w-3.5 text-emerald-700" />
            Copied
          </>
        ) : (
          <>
            <Copy className="h-3.5 w-3.5" />
            Copy
          </>
        )}
      </Button>
    </div>
  );
}

function stateBadge(state: ProviderSetup["state"]) {
  if (state === "enabled") {
    return <Badge variant="success">Enabled</Badge>;
  }
  if (state === "partial") {
    return <Badge variant="destructive">Partial</Badge>;
  }
  if (state === "planned") {
    return <Badge variant="secondary">Planned</Badge>;
  }
  return <Badge variant="warning">Not configured</Badge>;
}

function ProgressRow({
  label,
  completed,
  total,
}: {
  label: string;
  completed: number;
  total: number;
}) {
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-foreground">{label}</span>
        <span className="font-mono text-muted-foreground">
          {completed}/{total} ({pct}%)
        </span>
      </div>
      <Progress value={completed} max={total} aria-label={label} />
    </div>
  );
}

export default function AdminSetupPage() {
  const [status, setStatus] = useState<"loading" | "signed_out" | "forbidden" | "ready">("loading");
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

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
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <header className="flex flex-col gap-2">
        <span className="inline-flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-wider text-muted-foreground">
          <span className="h-1.5 w-1.5 rounded-full bg-primary" />
          Admin console
        </span>
        <h1 className="font-serif text-4xl font-normal leading-none tracking-tight sm:text-5xl">
          Setup guide
        </h1>
        <p className="text-sm leading-relaxed text-foreground/80">
          <strong>Web GUI</strong> shows live status, warnings, and copy-ready URLs.{" "}
          <strong>Terminal</strong> (<code className="font-mono text-xs">bun run setup</code>) saves
          secrets to NodeWarden, checks drift, and syncs to Cloudflare.
        </p>
      </header>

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
          className="rounded-sm border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
        >
          Your account is not in ADMIN_EMAILS for Remy ID.
        </div>
      ) : (
        <>
          {error ? (
            <div
              role="alert"
              className="rounded-sm border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
            >
              {error}
            </div>
          ) : null}

          <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
            <AdminNav current="/admin/setup" />
            <Button
              variant="outline"
              size="sm"
              className="self-start sm:self-auto"
              onClick={() => void load()}
              disabled={refreshing}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
              Refresh status
            </Button>
          </div>

          {setup?.nextAction ? (
            <Card className="border-primary/30 bg-card">
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="default">Next action</Badge>
                  <CardTitle className="font-sans text-sm font-semibold">
                    {setup.nextAction.title}
                  </CardTitle>
                </div>
                <CardDescription>{setup.nextAction.reason}</CardDescription>
              </CardHeader>
              <CardContent>
                <CopyRow label="Run in terminal" value={setup.nextAction.command} />
              </CardContent>
            </Card>
          ) : null}

          {setup ? (
            <section className="flex flex-col gap-4 border-t border-border pt-5" aria-label="Readiness overview">
              <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:justify-between">
                <h2 className="font-serif text-2xl font-normal leading-tight">Readiness</h2>
                <span className="text-xs text-muted-foreground">
                  To detect NodeWarden drift, run{" "}
                  <code className="font-mono">bun run doctor</code>
                </span>
              </div>

              <div className="space-y-3">
                <ProgressRow
                  label="Required to run in production"
                  completed={setup.progress.requiredCompleted}
                  total={setup.progress.requiredTotal}
                />
                <ProgressRow
                  label="Optional social providers"
                  completed={setup.progress.optionalCompleted}
                  total={setup.progress.optionalTotal}
                />
              </div>

              <div className="divide-y divide-border border-y border-border">
                {setup.readiness.map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">{item.label}</span>
                        <Badge variant="secondary">{item.tier}</Badge>
                        <Badge variant={item.done ? "success" : "warning"}>
                          {item.done ? "Ready" : "Pending"}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">{item.detail}</p>
                    </div>
                    {item.command ? (
                      <code className="shrink-0 self-start rounded-sm bg-secondary px-2 py-1 font-mono text-[11.5px] text-muted-foreground sm:self-center">
                        {item.command}
                      </code>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {setup ? (
            <Card aria-label="MCP connector">
              <CardHeader>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex flex-wrap items-center gap-2">
                    <CardTitle>MCP connector</CardTitle>
                    <Badge variant="success">Admin OAuth 2.1</Badge>
                    <Badge variant={setup.mcp.clientRegistered ? "success" : "warning"}>
                      {setup.mcp.clientRegistered ? "Client registered" : "No staff client yet"}
                    </Badge>
                  </div>
                  <a
                    href="/admin/clients"
                    className={buttonVariants({ variant: "outline", size: "sm" })}
                  >
                    Register OAuth client
                  </a>
                </div>
                <CardDescription>
                  Protected by Remy ID&apos;s own OAuth 2.1 and restricted to{" "}
                  <code className="font-mono">ADMIN_EMAILS</code>. Create a staff-only OAuth client
                  in{" "}
                  <a href="/admin/clients" className="text-primary underline underline-offset-2">
                    OAuth clients
                  </a>{" "}
                  before connecting Gemini, Claude, or Cursor. Read-only tools:{" "}
                  {setup.mcp.tools.map((tool, i) => (
                    <span key={tool}>
                      {i > 0 ? ", " : ""}
                      <code className="font-mono">{tool}</code>
                    </span>
                  ))}
                  .
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-2.5">
                <CopyRow label="MCP URL" value={setup.mcp.url} />
                <CopyRow label="OAuth discovery" value={setup.mcp.metadataUrl} />
                <CopyRow label="Terminal helper" value="bun run setup mcp" />
              </CardContent>
            </Card>
          ) : null}

          {setup?.providers.map((provider) => {
            const shouldExpand = provider.state !== "enabled" || Boolean(provider.warning);
            return (
              <section
                key={provider.id}
                className="border-t border-border pt-5"
                aria-label={`${provider.name} setup`}
              >
                <details open={shouldExpand} className="group">
                  <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-serif text-2xl font-normal leading-tight">
                        {provider.name}
                      </h2>
                      {stateBadge(provider.state)}
                      {provider.hint ? (
                        <Badge variant="secondary" className="font-mono font-normal">
                          {provider.hint}
                        </Badge>
                      ) : null}
                    </div>
                    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                      {shouldExpand ? "Details" : "Show URLs & commands"}
                      <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
                    </span>
                  </summary>

                  <div className="mt-4 space-y-3">
                    {provider.warning ? (
                      <div
                        role="alert"
                        className="rounded-sm border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
                      >
                        {provider.warning}
                      </div>
                    ) : null}

                    <p className="text-xs leading-relaxed text-muted-foreground">
                      NodeWarden folder:{" "}
                      <code className="font-mono text-foreground">{provider.vaultFolder}</code> ·
                      Configured:{" "}
                      {provider.configuredKeys.length > 0 ? (
                        provider.configuredKeys.map((name, i) => (
                          <span key={name}>
                            {i > 0 ? ", " : ""}
                            <code className="font-mono text-foreground">{name}</code>
                          </span>
                        ))
                      ) : (
                        <span>none</span>
                      )}
                      {provider.missingKeys.length > 0 ? (
                        <>
                          {" "}
                          · Missing:{" "}
                          {provider.missingKeys.map((name, i) => (
                            <span key={name}>
                              {i > 0 ? ", " : ""}
                              <code className="font-mono text-foreground">{name}</code>
                            </span>
                          ))}
                        </>
                      ) : null}
                    </p>

                    <div className="space-y-3">
                      {provider.steps.map((step) => (
                        <Card key={step.id}>
                          <CardHeader className="pb-2.5">
                            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                              <div className="flex items-center gap-2.5">
                                <span className="font-mono text-xs font-medium text-primary">
                                  {step.number}
                                </span>
                                <span className="text-sm font-semibold text-foreground">
                                  {step.title}
                                </span>
                              </div>
                              {step.actionUrl && step.actionLabel ? (
                                <a
                                  href={step.actionUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className={buttonVariants({
                                    variant: "outline",
                                    size: "sm",
                                    className: "self-start sm:self-auto",
                                  })}
                                >
                                  {step.actionLabel}
                                  <ExternalLink className="h-3 w-3" />
                                </a>
                              ) : null}
                            </div>
                            <CardDescription>{step.description}</CardDescription>
                          </CardHeader>
                          {step.fields.length > 0 ? (
                            <CardContent className="space-y-2">
                              {step.fields.map((field) => (
                                <CopyRow
                                  key={`${step.id}:${field.label}`}
                                  label={field.label}
                                  value={field.value}
                                />
                              ))}
                            </CardContent>
                          ) : null}
                        </Card>
                      ))}
                    </div>
                  </div>
                </details>
              </section>
            );
          })}
        </>
      )}
    </div>
  );
}
