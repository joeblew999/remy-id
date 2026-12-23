import { useEffect, useState, type FormEvent } from "react";

interface AdminUserItem {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  isAdmin: boolean;
  activeSessions: number;
  lastSessionAt: number | null;
  createdAt: number;
}

interface UsersSummary {
  totalUsers: number;
  adminUsers: number;
  activeSessions: number;
}

function formatWhen(ms: number | null): string {
  if (!ms) {
    return "—";
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export default function AdminUsersPage() {
  const [status, setStatus] = useState<"loading" | "signed_out" | "forbidden" | "ready">("loading");
  const [users, setUsers] = useState<AdminUserItem[]>([]);
  const [summary, setSummary] = useState<UsersSummary>({
    totalUsers: 0,
    adminUsers: 0,
    activeSessions: 0,
  });
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function loadUsers(q = searchQuery) {
    setError(null);
    const params = new URLSearchParams({ limit: "100" });
    if (q.trim()) {
      params.set("q", q.trim());
    }
    const res = await fetch(`/api/users?${params.toString()}`);
    if (res.status === 401) {
      setStatus("signed_out");
      return;
    }
    if (res.status === 403) {
      setStatus("forbidden");
      return;
    }
    if (!res.ok) {
      setError(`Could not load users (${res.status}).`);
      setStatus("ready");
      return;
    }
    const data = (await res.json()) as { users?: AdminUserItem[]; summary?: UsersSummary };
    setUsers(data.users ?? []);
    if (data.summary) {
      setSummary(data.summary);
    }
    setStatus("ready");
  }

  useEffect(() => {
    void loadUsers(searchQuery);
  }, [searchQuery]);

  async function revokeSessions(user: AdminUserItem) {
    setBusyId(user.id);
    setError(null);
    setNotice(null);
    const res = await fetch("/api/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "revoke_sessions", userId: user.id }),
    });
    setBusyId(null);
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    setNotice(`Revoked all active sessions for ${user.email}.`);
    await loadUsers(searchQuery);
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
        <h1 className="auth-h1">Users & sessions</h1>
        <p className="auth-lead">
          Inspect Remy ID accounts, see active browser sessions, and revoke all sessions for a user in one click.
        </p>
      </div>

      {status === "loading" ? (
        <p className="muted">Loading users...</p>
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
              gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))",
              gap: "8px",
              marginBottom: "16px",
            }}
          >
            <div className="client-row" style={{ padding: "12px" }}>
              <span className="small muted">Users</span>
              <div style={{ fontSize: "22px", fontWeight: 600 }}>{summary.totalUsers}</div>
            </div>
            <div className="client-row" style={{ padding: "12px" }}>
              <span className="small muted">Staff</span>
              <div style={{ fontSize: "22px", fontWeight: 600 }}>{summary.adminUsers}</div>
            </div>
            <div className="client-row" style={{ padding: "12px" }}>
              <span className="small muted">Active sessions</span>
              <div style={{ fontSize: "22px", fontWeight: 600 }}>{summary.activeSessions}</div>
            </div>
          </div>

          <div className="hub-section-head">
            <span className="small muted">
              {users.length} {users.length === 1 ? "user" : "users"} shown
            </span>
            <div className="row-actions">
              <a href="/admin/clients" className="btn sm">
                OAuth clients
              </a>
              <a href="/admin/audit" className="btn sm">
                Audit log
              </a>
              <a href="/admin/keys" className="btn sm">
                Signing keys
              </a>
              <button type="button" className="btn sm" onClick={() => void loadUsers()}>
                Refresh
              </button>
            </div>
          </div>

          <form onSubmit={onSearchSubmit} className="row-actions" style={{ marginBottom: "14px" }}>
            <input
              type="search"
              className="input"
              style={{ maxWidth: "300px", padding: "6px 10px" }}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search email, name, or ID..."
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

          {users.length > 0 ? (
            <div className="client-list">
              {users.map((u) => (
                <article key={u.id} className="client-row">
                  <div className="client-row-top">
                    <div className="client-title-group">
                      <span className="client-name">{u.email}</span>
                      {u.isAdmin ? <span className="badge-ok">Staff</span> : null}
                      <span className="badge-muted">
                        {u.activeSessions} {u.activeSessions === 1 ? "session" : "sessions"}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn sm danger-outline"
                      disabled={busyId === u.id || u.activeSessions === 0}
                      onClick={() => void revokeSessions(u)}
                    >
                      {busyId === u.id ? "Revoking..." : "Revoke sessions"}
                    </button>
                  </div>
                  <dl className="client-meta-list">
                    <dt>Name</dt>
                    <dd>{u.name}</dd>
                    <dt>Last active</dt>
                    <dd>{formatWhen(u.lastSessionAt)}</dd>
                    <dt>Joined</dt>
                    <dd>{formatWhen(u.createdAt)}</dd>
                  </dl>
                </article>
              ))}
            </div>
          ) : (
            <p className="small muted">No users match your search.</p>
          )}
        </>
      )}
    </div>
  );
}
