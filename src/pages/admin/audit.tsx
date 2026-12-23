import { useEffect, useState, type FormEvent } from "react";

type CategoryFilter = "all" | "auth" | "admin";
type OutcomeFilter = "all" | "success" | "failure";

interface AuditEvent {
  id: string;
  action: string;
  category?: "auth" | "admin";
  outcome?: "success" | "failure";
  actorEmail: string | null;
  target: string | null;
  detail: string | null;
  ip?: string | null;
  country?: string | null;
  userAgent?: string | null;
  createdAt: number;
}

interface AuditSummary24h {
  total: number;
  succeeded: number;
  failed: number;
  auth: number;
  admin: number;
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
  const [summary, setSummary] = useState<AuditSummary24h>({
    total: 0,
    succeeded: 0,
    failed: 0,
    auth: 0,
    admin: 0,
  });
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [outcome, setOutcome] = useState<OutcomeFilter>("all");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [pruning, setPruning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load(nextCategory = category, nextOutcome = outcome, nextQuery = searchQuery) {
    setError(null);
    const params = new URLSearchParams({ limit: "100" });
    if (nextCategory !== "all") {
      params.set("category", nextCategory);
    }
    if (nextOutcome !== "all") {
      params.set("outcome", nextOutcome);
    }
    if (nextQuery.trim()) {
      params.set("q", nextQuery.trim());
    }
    const res = await fetch(`/api/audit?${params.toString()}`);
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
    const data = (await res.json()) as {
      events?: AuditEvent[];
      summary24h?: AuditSummary24h;
    };
    setEvents(data.events ?? []);
    if (data.summary24h) {
      setSummary(data.summary24h);
    }
    setStatus("ready");
  }

  useEffect(() => {
    void load(category, outcome, searchQuery);
  }, [category, outcome, searchQuery]);

  async function pruneOld() {
    setPruning(true);
    setError(null);
    setNotice(null);
    const res = await fetch("/api/audit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "prune", days: 90 }),
    });
    setPruning(false);
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    const data = (await res.json()) as { deleted: number };
    setNotice(`Pruned ${data.deleted} audit events older than 90 days.`);
    await load();
  }

  function onSearchSubmit(e: FormEvent) {
    e.preventDefault();
    setSearchQuery(searchInput.trim());
  }

  return (
    <div className="hub-page">
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Admin console
        </span>
        <h1 className="auth-h1">Audit log</h1>
        <p className="auth-lead">
          Recent sign-in events, OAuth client changes, key lifecycle actions, and revoked app grants across Remy ID.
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
          {notice && <p className="notice">{notice}</p>}
          {error && (
            <p className="err" role="alert">
              {error}
            </p>
          )}

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))",
              gap: "8px",
              marginBottom: "16px",
            }}
          >
            <div className="client-row" style={{ padding: "12px" }}>
              <span className="small muted">24h total</span>
              <div style={{ fontSize: "22px", fontWeight: 600 }}>{summary.total}</div>
            </div>
            <div className="client-row" style={{ padding: "12px" }}>
              <span className="small muted">Succeeded</span>
              <div style={{ fontSize: "22px", fontWeight: 600 }}>{summary.succeeded}</div>
            </div>
            <div className="client-row" style={{ padding: "12px" }}>
              <span className="small muted">Failed</span>
              <div style={{ fontSize: "22px", fontWeight: 600 }}>{summary.failed}</div>
            </div>
            <div className="client-row" style={{ padding: "12px" }}>
              <span className="small muted">Admin</span>
              <div style={{ fontSize: "22px", fontWeight: 600 }}>{summary.admin}</div>
            </div>
          </div>

          <div className="hub-section-head">
            <span className="small muted">
              {events.length} {events.length === 1 ? "event" : "events"} shown
            </span>
            <div className="row-actions">
              <a href="/admin/clients" className="btn sm">
                OAuth clients
              </a>
              <a href="/admin/users" className="btn sm">
                Users
              </a>
              <a href="/admin/keys" className="btn sm">
                Signing keys
              </a>
              <button
                type="button"
                className="btn sm danger-outline"
                disabled={pruning}
                onClick={() => void pruneOld()}
              >
                {pruning ? "Pruning..." : "Prune >90d"}
              </button>
              <button type="button" className="btn sm" onClick={() => void load()}>
                Refresh
              </button>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "12px",
              alignItems: "center",
              marginBottom: "14px",
            }}
          >
            <div className="row-actions">
              {(["all", "auth", "admin"] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  className={`btn sm${category === item ? " primary" : ""}`}
                  onClick={() => setCategory(item)}
                >
                  {item === "all" ? "All" : item === "auth" ? "Auth" : "Admin"}
                </button>
              ))}
            </div>
            <div className="row-actions">
              {(["all", "success", "failure"] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  className={`btn sm${outcome === item ? " primary" : ""}`}
                  onClick={() => setOutcome(item)}
                >
                  {item === "all" ? "All outcomes" : item === "success" ? "Success" : "Failure"}
                </button>
              ))}
            </div>
            <form onSubmit={onSearchSubmit} className="row-actions" style={{ marginLeft: "auto" }}>
              <input
                type="search"
                className="input"
                style={{ width: "200px", padding: "6px 10px" }}
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search actor, target, IP..."
              />
              <button type="submit" className="btn sm">
                Filter
              </button>
              {searchQuery ? (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setSearchInput("");
                    setSearchQuery("");
                  }}
                >
                  Clear
                </button>
              ) : null}
            </form>
          </div>

          {events.length > 0 ? (
            <div className="session-list">
              {events.map((ev) => (
                <div key={ev.id} className="session-row">
                  <div className="list-body">
                    <div className="row-actions">
                      <span className="badge-muted mono">{ev.action}</span>
                      {ev.outcome === "failure" ? (
                        <span className="badge-danger">Failed</span>
                      ) : ev.outcome === "success" ? (
                        <span className="badge-ok">OK</span>
                      ) : null}
                      {ev.target ? <span className="mono small">{ev.target}</span> : null}
                      {ev.ip || ev.country ? (
                        <span className="badge-muted mono">
                          {[ev.ip, ev.country].filter(Boolean).join(" · ")}
                        </span>
                      ) : null}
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
            <p className="small muted">No audit events match the current filters.</p>
          )}
        </>
      )}
    </div>
  );
}
