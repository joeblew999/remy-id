import { useEffect, useState } from "react";

interface AuditEvent {
  id: string;
  action: string;
  actorEmail: string | null;
  target: string | null;
  detail: string | null;
  createdAt: number;
}

function formatWhen(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export default function AdminAuditPage() {
  const [status, setStatus] = useState<"loading" | "signed_out" | "forbidden" | "ready">("loading");
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setError(null);
    const res = await fetch("/api/audit?limit=100");
    if (res.status === 401) {
      setStatus("signed_out");
      return;
    }
    if (res.status === 403) {
      setStatus("forbidden");
      return;
    }
    if (!res.ok) {
      setError(`Could not load audit log (${res.status}).`);
      setStatus("ready");
      return;
    }
    const data = (await res.json()) as { events?: AuditEvent[] };
    setEvents(data.events ?? []);
    setStatus("ready");
  }

  useEffect(() => {
    void load();
  }, []);

  return (
    <div className="hub-page">
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Admin console
        </span>
        <h1 className="auth-h1">Audit log</h1>
        <p className="auth-lead">
          Recent OAuth client changes, secret rotations, and revoked app grants across Remy ID.
        </p>
      </div>

      {status === "loading" ? (
        <p className="muted">Loading audit events...</p>
      ) : status === "signed_out" ? (
        <div className="row-actions">
          <a href="/sign-in" className="btn primary lg">
            Sign in with email
          </a>
        </div>
      ) : status === "forbidden" ? (
        <p className="err" role="alert">
          Your account is not in ADMIN_EMAILS for Remy ID.
        </p>
      ) : (
        <>
          {error && (
            <p className="err" role="alert">
              {error}
            </p>
          )}
          <div className="hub-section-head">
            <span className="small muted">
              {events.length} {events.length === 1 ? "event" : "events"} shown
            </span>
            <div className="row-actions">
              <a href="/admin/clients" className="btn sm">
                OAuth clients
              </a>
              <button type="button" className="btn sm" onClick={() => void load()}>
                Refresh
              </button>
            </div>
          </div>

          {events.length > 0 ? (
            <div className="session-list">
              {events.map((ev) => (
                <div key={ev.id} className="session-row">
                  <div className="list-body">
                    <div className="row-actions">
                      <span className="badge-muted mono">{ev.action}</span>
                      {ev.target ? <span className="mono small">{ev.target}</span> : null}
                    </div>
                    <span className="list-desc">
                      {ev.actorEmail ?? "cli/admin"}
                      {ev.detail ? ` · ${ev.detail}` : ""}
                    </span>
                  </div>
                  <span className="small muted">{formatWhen(ev.createdAt)}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="small muted">No audit events recorded yet.</p>
          )}
        </>
      )}
    </div>
  );
}
