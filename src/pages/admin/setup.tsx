// Integrated Admin Setup Guide powered by oRPC (`rpc.setup.status`).
// Renders live provider status and copy-ready checklists dynamically for every provider
// defined in src/app/router.ts (Google today, Apple next). Secrets never cross the browser.
import { useEffect, useState } from "react";
import type { ProviderSetup, SetupStatus } from "../../contract";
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
    const me = meRes.ok ? ((await meRes.json()) as { staff?: boolean }) : null;
    if (!me?.staff) {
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
      const me = meRes.ok ? ((await meRes.json()) as { staff?: boolean }) : null;
      if (!active) {
        return;
      }
      if (!me?.staff) {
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

  const totalSteps =
    setup?.providers.reduce((sum, p) => sum + (p.state === "planned" ? 0 : p.steps.length), 0) ?? 0;
  const completedSteps =
    setup?.providers.reduce(
      (sum, p) =>
        sum + (p.state === "planned" ? 0 : p.steps.filter((s) => Boolean(done[s.id])).length),
      0,
    ) ?? 0;

  return (
    <div className="hub-page">
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Admin console
        </span>
        <h1 className="auth-h1">Setup guide</h1>
        <p className="auth-lead">
          Live provider checklists driven by the shared oRPC contract. Secrets stay in NodeWarden
          and are synced only through the CLI — never pasted into the browser.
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
            <div className="row-actions">
              <span className={setup?.emailOtpEnabled ? "badge-ok" : "badge-muted"}>
                Email OTP: {setup?.emailOtpEnabled ? "Ready" : "Off"}
              </span>
              <span className={setup?.turnstileEnabled ? "badge-ok" : "badge-muted"}>
                Turnstile: {setup?.turnstileEnabled ? "Enabled" : "Off"}
              </span>
              {setup?.providers.map((p) => (
                <span
                  key={p.id}
                  className={
                    p.state === "enabled"
                      ? "badge-ok"
                      : p.state === "planned"
                        ? "badge-muted"
                        : "badge-accent"
                  }
                >
                  {p.name}:{" "}
                  {p.state === "enabled"
                    ? "Enabled"
                    : p.state === "planned"
                      ? "Planned"
                      : "Not configured"}
                </span>
              ))}
            </div>
            <div className="row-actions">
              <a href="/admin/clients" className="btn sm">
                OAuth clients
              </a>
              <a href="/admin/users" className="btn sm">
                Users
              </a>
              <a href="/admin/audit" className="btn sm">
                Audit log
              </a>
              <a href="/admin/keys" className="btn sm">
                Keys
              </a>
              <button type="button" className="btn sm" onClick={() => void load()}>
                Refresh status
              </button>
            </div>
          </div>

          {setup?.providers.map((provider) => (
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
                <div className="row-actions">
                  {provider.id === "google" && totalSteps > 0 ? (
                    <span className="small muted mono">
                      {completedSteps}/{totalSteps} done
                    </span>
                  ) : null}
                  {provider.id === "google" && completedSteps > 0 ? (
                    <button type="button" className="link-btn small" onClick={resetChecklist}>
                      Reset
                    </button>
                  ) : null}
                </div>
              </div>

              <p className="small muted">
                NodeWarden folder: <code>{provider.vaultFolder}</code> · Keys:{" "}
                {provider.secretNames.map((name, i) => (
                  <span key={name}>
                    {i > 0 ? ", " : ""}
                    <code>{name}</code>
                  </span>
                ))}
              </p>

              <div className="setup-list">
                {provider.steps.map((step) => {
                  const checked = Boolean(done[step.id]);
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
          ))}
        </>
      )}
    </div>
  );
}
