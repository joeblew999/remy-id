// Integrated Admin Setup Guide powered by oRPC (`rpc.setup.status`).
// Single rule: Web GUI = live status, warnings, and copy-ready URLs.
// Terminal (`bun run setup`) = save secrets to NodeWarden, sync to Cloudflare, and check drift.
// Secret *values* never cross the browser — only key names, booleans, public hints, and URLs.
import { useEffect, useState } from "react";
import { AdminNav } from "../../components/AdminNav";
import type { MeResponse, ProviderSetup, SetupStatus } from "../../contract";
import { rpc } from "../../lib/rpc-client";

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
    <div className="setup-copy-row">
      {label ? <span className="small muted setup-copy-label">{label}</span> : null}
      <code className="setup-code">{value}</code>
      <button type="button" className="btn sm" onClick={() => void copy()}>
        {copied ? "Copied!" : "Copy"}
      </button>
    </div>
  );
}

function stateBadge(state: ProviderSetup["state"]) {
  if (state === "enabled") {
    return <span className="badge-ok">Enabled</span>;
  }
  if (state === "partial") {
    return <span className="badge-danger">Partial</span>;
  }
  if (state === "planned") {
    return <span className="badge-muted">Planned</span>;
  }
  return <span className="badge-accent">Not configured</span>;
}

function ProgressBar({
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
    <div style={{ marginBottom: "12px" }}>
      <div className="hub-section-head" style={{ marginBottom: "6px" }}>
        <span className="small">{label}</span>
        <span className="small muted mono">
          {completed}/{total} ({pct}%)
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={completed}
        style={{
          width: "100%",
          height: "8px",
          background: "var(--surface-2, #ebe5dc)",
          borderRadius: "999px",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            width: `${pct}%`,
            height: "100%",
            background: completed === total ? "var(--accent, #1f5c4d)" : "var(--ink, #1f1b16)",
            transition: "width 180ms ease",
          }}
        />
      </div>
    </div>
  );
}

export default function AdminSetupPage() {
  const [status, setStatus] = useState<"loading" | "signed_out" | "forbidden" | "ready">("loading");
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setError(null);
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
    try {
      const data = await rpc.setup.status({});
      setSetup(data);
      setStatus("ready");
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : "Could not load setup status.");
      setStatus("ready");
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
    <div className="hub-page">
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Admin console
        </span>
        <h1 className="auth-h1">Setup guide</h1>
        <p className="auth-lead">
          <strong>Web GUI</strong> shows live status, warnings, and copy-ready URLs.{" "}
          <strong>Terminal</strong> (<code>bun run setup</code>) saves secrets to NodeWarden, checks
          drift, and syncs to Cloudflare.
        </p>
      </div>

      {status === "loading" ? (
        <p className="muted">Loading live setup status...</p>
      ) : status === "signed_out" ? (
        <div className="row-actions">
          <a href="/sign-in" className="btn primary lg">
            Sign in
          </a>
        </div>
      ) : status === "forbidden" ? (
        <p className="err" role="alert">
          Your account is not in ADMIN_EMAILS for Remy ID.
        </p>
      ) : (
        <>
          {error ? (
            <p className="err" role="alert">
              {error}
            </p>
          ) : null}

          <div className="hub-section-head">
            <AdminNav current="/admin/setup" />
            <button type="button" className="btn sm" onClick={() => void load()}>
              Refresh status
            </button>
          </div>

          {setup?.nextAction ? (
            <section className="hub-section" aria-label="Next recommended action">
              <div className="client-create-card">
                <div className="hub-section-head">
                  <div className="client-title-group">
                    <span className="badge-accent">Next action</span>
                    <span className="client-name">{setup.nextAction.title}</span>
                  </div>
                </div>
                <p className="small muted">{setup.nextAction.reason}</p>
                <CopyRow label="Run in terminal" value={setup.nextAction.command} />
              </div>
            </section>
          ) : null}

          {setup ? (
            <section className="hub-section" aria-label="Readiness overview">
              <div className="hub-section-head">
                <h2 className="hub-section-title">Readiness</h2>
                <span className="small muted">To detect NodeWarden drift, run bun run doctor</span>
              </div>

              <ProgressBar
                label="Required to run in production"
                completed={setup.progress.requiredCompleted}
                total={setup.progress.requiredTotal}
              />
              <ProgressBar
                label="Optional social providers"
                completed={setup.progress.optionalCompleted}
                total={setup.progress.optionalTotal}
              />

              <div className="session-list" style={{ marginTop: "14px" }}>
                {setup.readiness.map((item) => (
                  <div key={item.id} className="session-row">
                    <div className="list-body">
                      <div className="row-actions">
                        <span className="list-title">{item.label}</span>
                        <span className={item.tier === "required" ? "badge-muted" : "badge-muted"}>
                          {item.tier}
                        </span>
                        <span className={item.done ? "badge-ok" : "badge-accent"}>
                          {item.done ? "Ready" : "Pending"}
                        </span>
                      </div>
                      <span className="list-desc">{item.detail}</span>
                    </div>
                    {item.command ? <code className="small mono muted">{item.command}</code> : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {setup ? (
            <section className="hub-section" aria-label="MCP connector">
              <div className="hub-section-head">
                <div className="client-title-group">
                  <h2 className="hub-section-title">MCP connector</h2>
                  <span className="badge-ok">Admin OAuth 2.1</span>
                  <span className={setup.mcp.clientRegistered ? "badge-ok" : "badge-accent"}>
                    {setup.mcp.clientRegistered ? "Client registered" : "No staff client yet"}
                  </span>
                </div>
                <a href="/admin/clients" className="btn sm">
                  Register OAuth client
                </a>
              </div>
              <p className="small muted">
                Protected by Remy ID&apos;s own OAuth 2.1 and restricted to{" "}
                <code>ADMIN_EMAILS</code>. Create a staff-only OAuth client in{" "}
                <a href="/admin/clients">OAuth clients</a> before connecting Gemini, Claude, or
                Cursor. Read-only tools:{" "}
                {setup.mcp.tools.map((tool, i) => (
                  <span key={tool}>
                    {i > 0 ? ", " : ""}
                    <code>{tool}</code>
                  </span>
                ))}
                .
              </p>
              <div className="setup-list" style={{ marginTop: "10px" }}>
                <CopyRow label="MCP URL" value={setup.mcp.url} />
                <CopyRow label="OAuth discovery" value={setup.mcp.metadataUrl} />
                <CopyRow label="Terminal helper" value="bun run setup mcp" />
              </div>
            </section>
          ) : null}

          {setup?.providers.map((provider) => {
            const shouldExpand = provider.state !== "enabled" || Boolean(provider.warning);
            return (
              <section
                key={provider.id}
                className="hub-section"
                aria-label={`${provider.name} setup`}
              >
                <details open={shouldExpand}>
                  <summary
                    className="hub-section-head"
                    style={{ cursor: "pointer", listStyle: "none" }}
                  >
                    <div className="client-title-group">
                      <h2 className="hub-section-title">{provider.name}</h2>
                      {stateBadge(provider.state)}
                      {provider.hint ? (
                        <span className="badge-muted mono">{provider.hint}</span>
                      ) : null}
                    </div>
                    <span className="small muted">
                      {shouldExpand ? "Details" : "Show URLs & commands"}
                    </span>
                  </summary>

                  <div style={{ marginTop: "12px" }}>
                    {provider.warning ? (
                      <p className="err" role="alert">
                        {provider.warning}
                      </p>
                    ) : null}

                    <p className="small muted">
                      NodeWarden folder: <code>{provider.vaultFolder}</code> · Configured:{" "}
                      {provider.configuredKeys.length > 0 ? (
                        provider.configuredKeys.map((name, i) => (
                          <span key={name}>
                            {i > 0 ? ", " : ""}
                            <code>{name}</code>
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
                              <code>{name}</code>
                            </span>
                          ))}
                        </>
                      ) : null}
                    </p>

                    <div className="setup-list" style={{ marginTop: "10px" }}>
                      {provider.steps.map((step) => (
                        <article key={step.id} className="setup-step">
                          <div className="setup-step-head">
                            <div className="row-actions">
                              <span className="step-n">{step.number}</span>
                              <span className="client-name">{step.title}</span>
                            </div>
                            {step.actionUrl && step.actionLabel ? (
                              <a
                                href={step.actionUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="btn sm"
                              >
                                {step.actionLabel}
                              </a>
                            ) : null}
                          </div>
                          <p className="small muted">{step.description}</p>
                          {step.fields.map((field) => (
                            <CopyRow
                              key={`${step.id}:${field.label}`}
                              label={field.label}
                              value={field.value}
                            />
                          ))}
                        </article>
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
