import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { AdminNav } from "../../components/AdminNav";
import { Badge } from "../../components/ui/badge";
import { Button, buttonVariants } from "../../components/ui/button";
import { Card } from "../../components/ui/card";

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
  const [events, setEvents] = useState<Array<AuditEvent>>([]);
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
      events?: Array<AuditEvent>;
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
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <header className="flex flex-col gap-2">
        <span className="inline-flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-wider text-muted-foreground">
          <span className="h-1.5 w-1.5 rounded-full bg-primary" />
          Admin console
        </span>
        <h1 className="font-serif text-4xl font-normal leading-none sm:text-5xl">Audit log</h1>
        <p className="text-sm text-foreground/80">
          Recent sign-in events, OAuth client changes, key lifecycle actions, and revoked app grants
          across Remy ID.
        </p>
      </header>

      {status === "loading" ? (
        <p className="text-sm text-muted-foreground">Loading audit events...</p>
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

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 sm:gap-3">
            <Card className="p-3 sm:p-4">
              <span className="text-xs text-muted-foreground">24h total</span>
              <div className="mt-1 text-2xl font-semibold">{summary.total}</div>
            </Card>
            <Card className="p-3 sm:p-4">
              <span className="text-xs text-muted-foreground">Succeeded</span>
              <div className="mt-1 text-2xl font-semibold">{summary.succeeded}</div>
            </Card>
            <Card className="p-3 sm:p-4">
              <span className="text-xs text-muted-foreground">Failed</span>
              <div className="mt-1 text-2xl font-semibold">{summary.failed}</div>
            </Card>
            <Card className="p-3 sm:p-4">
              <span className="text-xs text-muted-foreground">Admin</span>
              <div className="mt-1 text-2xl font-semibold">{summary.admin}</div>
            </Card>
          </div>

          <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
            <AdminNav current="/admin/audit" />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800"
                disabled={pruning}
                onClick={() => void pruneOld()}
              >
                {pruning ? "Pruning..." : "Prune >90d"}
              </Button>
              <Button variant="outline" size="sm" onClick={() => void load()}>
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
            <div className="flex flex-wrap gap-1.5">
              {(["all", "auth", "admin"] as const).map((item) => (
                <Button
                  key={item}
                  variant={category === item ? "default" : "outline"}
                  size="sm"
                  onClick={() => setCategory(item)}
                >
                  {item === "all" ? "All" : item === "auth" ? "Auth" : "Admin"}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(["all", "success", "failure"] as const).map((item) => (
                <Button
                  key={item}
                  variant={outcome === item ? "default" : "outline"}
                  size="sm"
                  onClick={() => setOutcome(item)}
                >
                  {item === "all" ? "All outcomes" : item === "success" ? "Success" : "Failure"}
                </Button>
              ))}
            </div>
            <form onSubmit={onSearchSubmit} className="flex gap-2 sm:ml-auto">
              <input
                type="search"
                className="h-8 w-full rounded-sm border border-input bg-card px-2.5 text-base sm:w-48 sm:text-xs outline-none focus:border-primary focus:ring-2 focus:ring-ring/20"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search actor, target, IP..."
              />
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
            </form>
          </div>

          <p className="text-xs text-muted-foreground">
            {events.length} {events.length === 1 ? "event" : "events"} shown
          </p>

          {events.length > 0 ? (
            <div className="divide-y divide-border border-y border-border">
              {events.map((ev) => (
                <div
                  key={ev.id}
                  className="flex flex-col gap-1.5 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" className="font-mono font-normal">
                        {ev.action}
                      </Badge>
                      {ev.outcome === "failure" ? (
                        <Badge variant="destructive">Failed</Badge>
                      ) : ev.outcome === "success" ? (
                        <Badge variant="success">OK</Badge>
                      ) : null}
                      {ev.target ? (
                        <span className="break-all font-mono text-xs">{ev.target}</span>
                      ) : null}
                      {ev.ip || ev.country ? (
                        <Badge variant="secondary" className="font-mono font-normal">
                          {[ev.ip, ev.country].filter(Boolean).join(" · ")}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="break-words text-xs text-muted-foreground">
                      {ev.actorEmail ?? "cli/admin"}
                      {ev.detail ? ` · ${ev.detail}` : ""}
                    </p>
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatWhen(ev.createdAt)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              No audit events match the current filters.
            </p>
          )}
        </>
      )}
    </div>
  );
}
