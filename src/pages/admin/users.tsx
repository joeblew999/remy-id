import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { AdminLayout } from "../../components/AdminLayout";
import { Badge } from "../../components/ui/badge";
import { Button, buttonVariants } from "../../components/ui/button";
import { Card, CardContent, CardHeader } from "../../components/ui/card";
import type { AdminUser, UserList } from "../../contract/admin";
import {
  LIST_DEFAULT_LIMIT,
  USER_REVOKE_EFFECT,
  USER_ROLE_LABEL,
  adminArea,
  capabilityLabel,
} from "../../lib/admin-catalog";
import { rpc } from "../../lib/rpc-client";
import { rpcAccessProblem, rpcErrorMessage } from "../../lib/rpc-errors";

type AdminUserItem = AdminUser;
type UsersSummary = UserList["summary"];
const AREA = adminArea("users");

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

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export default function AdminUsersPage() {
  const [status, setStatus] = useState<"loading" | "signed_out" | "forbidden" | "ready">("loading");
  const [users, setUsers] = useState<Array<AdminUserItem>>([]);
  const [matched, setMatched] = useState(0);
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
    try {
      const data = await rpc.users.list({
        search: q.trim() || undefined,
        limit: LIST_DEFAULT_LIMIT,
      });
      setUsers(data.users);
      setMatched(data.matched);
      setSummary(data.summary);
      setStatus("ready");
    } catch (error_) {
      const problem = rpcAccessProblem(error_);
      if (problem) {
        setStatus(problem);
        return;
      }
      setError(rpcErrorMessage(error_, "Could not load users."));
      setStatus("ready");
    }
  }

  useEffect(() => {
    void loadUsers(searchQuery);
  }, [searchQuery]);

  async function revokeSessions(user: AdminUserItem) {
    if (
      !window.confirm(
        `${capabilityLabel("users.revoke-sessions")} for ${user.email}?\n\n${USER_REVOKE_EFFECT}`,
      )
    ) {
      return;
    }
    setBusyId(user.id);
    setError(null);
    setNotice(null);
    const done = await rpc.users.revokeSessions({ userId: user.id }).catch((error_: unknown) => {
      setError(rpcErrorMessage(error_));
      return null;
    });
    setBusyId(null);
    if (!done) {
      return;
    }
    setNotice(
      `Signed ${user.email} out everywhere: removed ${plural(done.sessions, "session")}, ${plural(done.accessTokens, "access token")} and ${plural(done.refreshTokens, "refresh token")}. App consents are kept.`,
    );
    await loadUsers(searchQuery);
  }

  function onSearchSubmit(e: FormEvent) {
    e.preventDefault();
    setSearchQuery(searchInput.trim());
  }

  return (
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description={AREA.description}
      actions={
        status === "ready" ? (
          <Button variant="outline" size="sm" onClick={() => void loadUsers()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        ) : undefined
      }
    >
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
              <span className="text-xs text-muted-foreground">{USER_ROLE_LABEL.staff}</span>
              <div className="mt-1 text-2xl font-semibold">{summary.adminUsers}</div>
            </Card>
            <Card className="p-3 sm:p-4">
              <span className="text-xs text-muted-foreground">Active sessions</span>
              <div className="mt-1 text-2xl font-semibold">{summary.activeSessions}</div>
            </Card>
          </div>

          <form
            onSubmit={onSearchSubmit}
            className="flex flex-col gap-2 sm:flex-row sm:items-center"
          >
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
              {users.length < matched
                ? `${users.length} of ${matched} users shown`
                : `${users.length} ${users.length === 1 ? "user" : "users"} shown`}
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
                        {u.isAdmin ? (
                          <Badge variant="success">{USER_ROLE_LABEL.staff}</Badge>
                        ) : null}
                        <Badge variant="secondary">{plural(u.activeSessions, "session")}</Badge>
                        {u.appTokens > 0 ? (
                          <Badge variant="secondary">{plural(u.appTokens, "app token")}</Badge>
                        ) : null}
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        className="self-start border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800 sm:self-auto"
                        disabled={busyId === u.id || (u.activeSessions === 0 && u.appTokens === 0)}
                        title={USER_REVOKE_EFFECT}
                        onClick={() => void revokeSessions(u)}
                      >
                        {busyId === u.id ? "Revoking..." : capabilityLabel("users.revoke-sessions")}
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
    </AdminLayout>
  );
}
