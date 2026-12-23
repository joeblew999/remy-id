// Integrated Admin Setup Guide powered by oRPC (`rpc.setup.status`).
// Shows live idempotent readiness progress (X / Y configured) from nothing to ready
// for Email OTP, Turnstile, Google Sign-In, and Sign in with Apple.
// Secret *values* never cross the browser — only key names, booleans, and URLs.
import { useEffect, useState } from "react";
import { AdminNav } from "../../components/AdminNav";
import type { MeResponse, ProviderSetup, SetupStatus } from "../../contract";
import { rpc } from "../../lib/rpc-client";

const STORAGE_KEY = "remy_id_setup_steps_v2";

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

function loadSavedSteps(): Record<string, boolean> {
  if (typeof window === "undefined") {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "boolean") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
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

export default function AdminSetupPage() {
  const [status, setStatus] = useState<"loading" | "signed_out" | "forbidden" | "ready">("loading");
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [done, setDone] = useState<Record<string, boolean>>(loadSavedSteps);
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

  function toggle(stepId: string) {
    setDone((prev) => {
      const next = { ...prev, [stepId]: !prev[stepId] };
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors.
      }
      return next;
    });
  }

  function resetChecklist() {
    setDone({});
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  const readinessPct =
    setup && setup.progress.total > 0
      ? Math.round((setup.progress.completed / setup.progress.total) * 100)
      : 0;

  return (
    <div className="hub-page">
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Admin console
        </span>
        <h1 className="auth-h1">Setup guide</h1>
        <p className="auth-lead">
          Live provider readiness driven by the shared oRPC contract. Secrets stay in NodeWarden and
          are synced only through the CLI — never pasted into the browser.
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
            <div className="row-actions">
              {Object.values(done).some(Boolean) ? (
                <button type="button" className="link-btn small" onClick={resetChecklist}>
                  Reset checkboxes
                </button>
              ) : null}
              <button type="button" className="btn sm" onClick={() => void load()}>
                Refresh status
              </button>
            </div>
          </div>

          {setup ? (
            <section className="hub-section" aria-label="Overall setup readiness">
              <div className="hub-section-head">
                <h2 className="hub-section-title">Overall progress</h2>
                <span className="small muted mono">
                  {setup.progress.completed}/{setup.progress.total} ready ({readinessPct}%)
                </span>
              </div>
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={setup.progress.total}
                aria-valuenow={setup.progress.completed}
                style={{
                  width: "100%",
                  height: "8px",
                  background: "var(--surface-2, #ebe5dc)",
                  borderRadius: "999px",
                  overflow: "hidden",
                  marginBottom: "14px",
                }}
              >
                <div
                  style={{
                    width: `${readinessPct}%`,
                    height: "100%",
                    background: "var(--accent, #1f5c4d)",
                    transition: "width 180ms ease",
                  }}
                />
              </div>
              <div className="session-list">
                {setup.readiness.map((item) => (
                  <div key={item.id} className="session-row">
                    <div className="list-body">
                      <div className="row-actions">
                        <span className="list-title">{item.label}</span>
                        <span className={item.done ? "badge-ok" : "badge-muted"}>
                          {item.done ? "Ready" : "Pending"}
                        </span>
                      </div>
                      <span className="list-desc">{item.detail}</span>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {setup?.providers.map((provider) => {
            const completed = provider.steps.filter((s) => Boolean(done[s.id])).length;
            return (
              <section
                key={provider.id}
                className="hub-section"
                aria-label={`${provider.name} setup`}
              >
                <div className="hub-section-head">
                  <div className="client-title-group">
                    <h2 className="hub-section-title">{provider.name}</h2>
                    {stateBadge(provider.state)}
                  </div>
                  <span className="small muted mono">
                    {provider.state === "enabled"
                      ? "All keys set"
                      : `${completed}/${provider.steps.length} steps checked`}
                  </span>
                </div>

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

                <div className="setup-list">
                  {provider.steps.map((step) => {
                    const checked = provider.state === "enabled" || Boolean(done[step.id]);
                    return (
                      <article
                        key={step.id}
                        className={`setup-step${checked ? " setup-step-done" : ""}`}
                      >
                        <div className="setup-step-head">
                          <label className="setup-check">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={provider.state === "enabled"}
                              onChange={() => toggle(step.id)}
                            />
                            <span className="step-n">{step.number}</span>
                            <span className="client-name">{step.title}</span>
                          </label>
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
                    );
                  })}
                </div>
              </section>
            );
          })}
        </>
      )}
    </div>
  );
}
