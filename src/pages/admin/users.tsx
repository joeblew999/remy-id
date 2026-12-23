import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { AdminNav } from "../../components/AdminNav";
import { Badge } from "../../components/ui/badge";
import { Button, buttonVariants } from "../../components/ui/button";
import { Card, CardContent, CardHeader } from "../../components/ui/card";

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
  const [users, setUsers] = useState<Array<AdminUserItem>>([]);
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
    const data = (await res.json()) as { users?: Array<AdminUserItem>; summary?: UsersSummary };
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
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <header className="flex flex-col gap-2">
        <span className="inline-flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-wider text-muted-foreground">
          <span className="h-1.5 w-1.5 rounded-full bg-primary" />
          Admin console
        </span>
        <h1 className="font-serif text-4xl font-normal leading-none sm:text-5xl">
          Users & sessions
        </h1>
        <p className="text-sm text-foreground/80">
          Inspect Remy ID accounts, see active browser sessions, and revoke all sessions for a user
          in one click.
        </p>
      </header>

      {status === "loading" ? (
        <p className="text-sm text-muted-foreground">Loading users...</p>
      ) : status === "signed_out" ? (
        <div>
          <a href="/sign-in" className={buttonVariants({ size: "lg" })}>
            Sign in with email
          </a>
        </div>
      ) : status === "forbidden" ? (
        <p
          role="alert"
          className="rounded-sm border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
        >
          Your account is not in ADMIN_EMAILS for Remy ID.
        </p>
      ) : (
        <>
          {notice ? (
            <p className="rounded-sm border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800">
              {notice}
            </p>
          ) : null}
          {error ? (
            <p
              role="alert"
              className="rounded-sm border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
            >
              {error}
            </p>
          ) : null}

          <div className="grid grid-cols-3 gap-2.5 sm:gap-3">
            <Card className="p-3 sm:p-4">
              <span className="text-xs text-muted-foreground">Users</span>
              <div className="mt-1 text-2xl font-semibold">{summary.totalUsers}</div>
            </Card>
            <Card className="p-3 sm:p-4">
              <span className="text-xs text-muted-foreground">Staff</span>
              <div className="mt-1 text-2xl font-semibold">{summary.adminUsers}</div>
            </Card>
            <Card className="p-3 sm:p-4">
              <span className="text-xs text-muted-foreground">Active sessions</span>
              <div className="mt-1 text-2xl font-semibold">{summary.activeSessions}</div>
            </Card>
          </div>

          <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
            <AdminNav current="/admin/users" />
            <Button
              variant="outline"
              size="sm"
              className="self-start sm:self-auto"
              onClick={() => void loadUsers()}
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </div>

          <form onSubmit={onSearchSubmit} className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              type="search"
              className="h-9 w-full rounded-sm border border-input bg-card px-3 text-base sm:max-w-xs sm:text-sm outline-none focus:border-primary focus:ring-2 focus:ring-ring/20"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search email, name, or ID..."
            />
            <div className="flex gap-2">
              <Button type="submit" variant="outline" size="sm">
                Filter
              </Button>
              {searchQuery ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSearchInput("");
                    setSearchQuery("");
                  }}
                >
                  Clear
                </Button>
              ) : null}
            </div>
            <span className="text-xs text-muted-foreground sm:ml-auto">
              {users.length} {users.length === 1 ? "user" : "users"} shown
            </span>
          </form>

          {users.length > 0 ? (
            <div className="space-y-3">
              {users.map((u) => (
                <Card key={u.id}>
                  <CardHeader className="pb-2">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span className="break-all text-sm font-semibold">{u.email}</span>
                        {u.isAdmin ? <Badge variant="success">Staff</Badge> : null}
                        <Badge variant="secondary">
                          {u.activeSessions} {u.activeSessions === 1 ? "session" : "sessions"}
                        </Badge>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        className="self-start border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800 sm:self-auto"
                        disabled={busyId === u.id || u.activeSessions === 0}
                        onClick={() => void revokeSessions(u)}
                      >
                        {busyId === u.id ? "Revoking..." : "Revoke sessions"}
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                      <dt className="text-muted-foreground">Name</dt>
                      <dd>{u.name}</dd>
                      <dt className="text-muted-foreground">Last active</dt>
                      <dd className="font-mono">{formatWhen(u.lastSessionAt)}</dd>
                      <dt className="text-muted-foreground">Joined</dt>
                      <dd className="font-mono">{formatWhen(u.createdAt)}</dd>
                    </dl>
                  </CardContent>
                </Card>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No users match your search.</p>
          )}
        </>
      )}
    </div>
  );
}
