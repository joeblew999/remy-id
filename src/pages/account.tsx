import { ArrowUpRight } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { AdminNav } from "../components/AdminNav";
import { Badge } from "../components/ui/badge";
import { Button, buttonVariants } from "../components/ui/button";
import { Card } from "../components/ui/card";
import type { MeResponse, MeUser } from "../contract";
import { authClient } from "../lib/auth-client";

interface LauncherApp {
  clientId: string;
  name: string;
  launchUrl: string;
}

interface GrantItem {
  clientId: string;
  name: string;
  scopes: Array<string>;
  updatedAt: number | null;
}

interface SessionItem {
  id: string;
  token: string;
  userAgent?: string | null;
  ipAddress?: string | null;
  updatedAt?: string | Date | null;
  createdAt?: string | Date | null;
}

function summarizeDevice(ua: string | null | undefined): string {
  if (!ua) {
    return "Browser session";
  }
  const os = /Mac OS X|Macintosh/i.test(ua)
    ? "macOS"
    : /iPhone|iPad/i.test(ua)
      ? "iOS"
      : /Android/i.test(ua)
        ? "Android"
        : /Windows/i.test(ua)
          ? "Windows"
          : /Linux/i.test(ua)
            ? "Linux"
            : "Device";
  const browser = /Edg\//i.test(ua)
    ? "Edge"
    : /Chrome\//i.test(ua)
      ? "Chrome"
      : /Firefox\//i.test(ua)
        ? "Firefox"
        : /Safari\//i.test(ua)
          ? "Safari"
          : "Browser";
  return `${browser} on ${os}`;
}

function formatWhen(value: string | number | Date | null | undefined): string {
  if (!value) {
    return "";
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export default function AccountPage() {
  const [user, setUser] = useState<MeUser | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [apps, setApps] = useState<Array<LauncherApp>>([]);
  const [grants, setGrants] = useState<Array<GrantItem>>([]);
  const [sessions, setSessions] = useState<Array<SessionItem>>([]);
  const [currentToken, setCurrentToken] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [loading, setLoading] = useState(true);
  const [signingOut, setSigningOut] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function loadAll() {
    setLoading(true);
    try {
      const [meRes, appsRes, sessionRes] = await Promise.all([
        fetch("/api/me").then((r) => r.json() as Promise<MeResponse>),
        fetch("/api/apps").then((r) => r.json() as Promise<{ apps?: Array<LauncherApp> }>),
        authClient.getSession(),
      ]);

      setApps(appsRes.apps ?? []);
      setIsAdmin(Boolean(meRes.isAdmin));
      setCurrentToken(sessionRes.data?.session?.token ?? null);

      if (meRes.signedIn && meRes.user) {
        setUser(meRes.user);
        setNameDraft(meRes.user.name ?? "");
        const [listRes, grantsRes] = await Promise.all([
          authClient.listSessions(),
          fetch("/api/grants").then((r) =>
            r.ok ? (r.json() as Promise<{ grants?: Array<GrantItem> }>) : { grants: [] },
          ),
        ]);
        if (Array.isArray(listRes.data)) {
          setSessions(listRes.data);
        }
        setGrants(grantsRes.grants ?? []);
      } else {
        setUser(null);
        setSessions([]);
        setGrants([]);
      }
    } catch {
      setError("Could not load your account details.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadAll();
  }, []);

  async function saveName(e: FormEvent) {
    e.preventDefault();
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setError("Display name cannot be empty.");
      return;
    }
    setSavingName(true);
    setError(null);
    setNotice(null);
    const res = await authClient.updateUser({ name: trimmed });
    setSavingName(false);
    if (res.error) {
      setError(res.error.message ?? "Could not update display name.");
      return;
    }
    setUser((prev) => (prev ? { ...prev, name: trimmed } : prev));
    setNotice("Display name saved.");
  }

  async function revokeGrant(clientId: string, name: string) {
    setRevokingId(`grant:${clientId}`);
    setError(null);
    setNotice(null);
    const res = await fetch("/api/grants", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId }),
    });
    setRevokingId(null);
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    setGrants((prev) => prev.filter((g) => g.clientId !== clientId));
    setNotice(`Revoked access for ${name}.`);
  }

  async function revokeSession(token: string, id: string) {
    setRevokingId(id);
    setError(null);
    setNotice(null);
    const res = await authClient.revokeSession({ token });
    setRevokingId(null);
    if (res.error) {
      setError(res.error.message ?? "Could not revoke session.");
      return;
    }
    setSessions((prev) => prev.filter((s) => s.id !== id));
    setNotice("Session revoked.");
  }

  async function revokeOthers() {
    setRevokingId("others");
    setError(null);
    setNotice(null);
    const res = await authClient.revokeOtherSessions();
    setRevokingId(null);
    if (res.error) {
      setError(res.error.message ?? "Could not sign out other devices.");
      return;
    }
    setSessions((prev) => prev.filter((s) => s.token === currentToken));
    setNotice("Signed out all other devices.");
  }

  async function signOut() {
    setSigningOut(true);
    await authClient.signOut();
    window.location.assign("/sign-in");
  }

  const initial = user ? (user.name?.trim()[0] ?? user.email[0] ?? "R").toUpperCase() : "R";
  const otherSessionsCount = sessions.filter((s) => s.token !== currentToken).length;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <header className="flex flex-col gap-2">
        <span className="inline-flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-wider text-muted-foreground">
          <span className="h-1.5 w-1.5 rounded-full bg-primary" />
          Account hub
        </span>
        <h1 className="text-3xl font-semibold tracking-tight">
          {loading ? "Loading account" : user ? "Your Remy ID" : "Not signed in"}
        </h1>
        <p className="text-sm text-foreground/80">
          {loading
            ? "Checking your active session and connected apps."
            : user
              ? "Manage your profile, jump into Remy apps, revoke connected access, and review active devices."
              : "Sign in with a one-time email code to manage your Remy ID session."}
        </p>
      </header>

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

      {loading ? null : user ? (
        <>
          <div className="flex items-center gap-3.5 border-y border-border py-4">
            <div
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-foreground font-serif text-xl text-background"
              aria-hidden="true"
            >
              {initial}
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <p className="break-all text-sm font-semibold">{user.email}</p>
              <div className="flex flex-wrap gap-1.5">
                {user.emailVerified ? <Badge variant="success">Verified email</Badge> : null}
                {isAdmin ? <Badge variant="default">Staff / Admin</Badge> : null}
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={signingOut}
              onClick={() => void signOut()}
            >
              {signingOut ? "Signing out..." : "Sign out"}
            </Button>
          </div>

          <section className="space-y-3 border-t border-border pt-5" aria-label="Profile">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-xl font-semibold tracking-tight">Profile</h2>
              <span className="text-xs text-muted-foreground">Shared across connected apps</span>
            </div>
            <form onSubmit={saveName} className="flex flex-col gap-2.5 sm:flex-row sm:items-end">
              <div className="flex-1 space-y-1">
                <label htmlFor="display-name" className="text-xs font-medium text-foreground/80">
                  Display name
                </label>
                <input
                  id="display-name"
                  type="text"
                  className="h-9 w-full rounded-sm border border-input bg-card px-3 text-base sm:text-sm outline-none focus:border-primary focus:ring-2 focus:ring-ring/20"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  placeholder="Your name"
                />
              </div>
              <Button type="submit" disabled={savingName}>
                {savingName ? "Saving..." : "Save name"}
              </Button>
            </form>
          </section>

          {isAdmin ? (
            <section className="space-y-3 border-t border-border pt-5" aria-label="Admin console">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-xl font-semibold tracking-tight">Admin console</h2>
                <span className="text-xs text-muted-foreground">Staff only</span>
              </div>
              <AdminNav />
            </section>
          ) : null}

          <section className="space-y-3 border-t border-border pt-5" aria-label="Your Remy apps">
            <h2 className="text-xl font-semibold tracking-tight">Remy apps</h2>
            {apps.length > 0 ? (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {apps.map((app) => (
                  <a
                    key={app.clientId}
                    href={app.launchUrl}
                    className="no-underline text-foreground"
                  >
                    <Card className="p-3.5 transition-colors hover:bg-muted/60">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold">{app.name}</span>
                        <ArrowUpRight className="h-3.5 w-3.5 text-muted-foreground" />
                      </div>
                      <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
                        {app.launchUrl.replace(/^https?:\/\//, "")}
                      </p>
                    </Card>
                  </a>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">No enabled apps are registered yet.</p>
            )}
          </section>

          <section
            className="space-y-3 border-t border-border pt-5"
            aria-label="Connected app grants"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-xl font-semibold tracking-tight">Connected apps</h2>
              <span className="text-xs text-muted-foreground">Apps with active consent</span>
            </div>
            {grants.length > 0 ? (
              <div className="divide-y divide-border border-y border-border">
                {grants.map((g) => (
                  <div
                    key={g.clientId}
                    className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold">{g.name}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {g.clientId}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        Scopes: {g.scopes.join(", ") || "openid"}
                        {g.updatedAt ? ` · ${formatWhen(g.updatedAt)}` : ""}
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      className="self-start border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800 sm:self-auto"
                      disabled={revokingId === `grant:${g.clientId}`}
                      onClick={() => void revokeGrant(g.clientId, g.name)}
                    >
                      {revokingId === `grant:${g.clientId}` ? "Revoking..." : "Revoke access"}
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">No stored app consent grants yet.</p>
            )}
          </section>

          <section className="space-y-3 border-t border-border pt-5" aria-label="Active sessions">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xl font-semibold tracking-tight">Active sessions</h2>
              {otherSessionsCount > 0 ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800"
                  disabled={revokingId === "others"}
                  onClick={() => void revokeOthers()}
                >
                  {revokingId === "others"
                    ? "Signing out..."
                    : `Sign out ${otherSessionsCount} other`}
                </Button>
              ) : null}
            </div>
            {sessions.length > 0 ? (
              <div className="divide-y divide-border border-y border-border">
                {sessions.map((s) => {
                  const isCurrent = currentToken !== null && s.token === currentToken;
                  return (
                    <div
                      key={s.id}
                      className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold">
                            {summarizeDevice(s.userAgent)}
                          </span>
                          {isCurrent ? <Badge variant="success">This device</Badge> : null}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {formatWhen(s.updatedAt ?? s.createdAt)}
                          {s.ipAddress ? ` · ${s.ipAddress}` : ""}
                        </p>
                      </div>
                      {!isCurrent ? (
                        <Button
                          variant="outline"
                          size="sm"
                          className="self-start sm:self-auto"
                          disabled={revokingId === s.id}
                          onClick={() => void revokeSession(s.token, s.id)}
                        >
                          {revokingId === s.id ? "Revoking..." : "Revoke"}
                        </Button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">No session details available.</p>
            )}
          </section>
        </>
      ) : (
        <div>
          <a href="/sign-in" className={buttonVariants({ size: "lg" })}>
            Sign in with email
          </a>
        </div>
      )}
    </div>
  );
}
