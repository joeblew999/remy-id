import { ArrowUpRight } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Badge } from "../components/ui/badge";
import { Button, buttonVariants } from "../components/ui/button";
import { Card } from "../components/ui/card";
import type { MeResponse, MeUser } from "../contract";
import { USER_ROLE_LABEL } from "../lib/admin-catalog";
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

async function getJson<T>(url: string, fallback?: T): Promise<T> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok && fallback !== undefined) {
    return fallback;
  }
  const body: T = await res.json();
  return body;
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
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Muted "a · b · c" line that skips empty parts. */
function metaLine(parts: Array<string | null | undefined | false>): string {
  return parts.filter(Boolean).join(" · ");
}

function Section({
  title,
  hint,
  action,
  children,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3" aria-label={title}>
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold tracking-tight">{title}</h2>
          {hint ? <p className="text-sm text-muted-foreground">{hint}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

/** One row in a bordered list: text on the left, an optional action on the right. */
function Row({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 space-y-0.5">{children}</div>
      {action}
    </li>
  );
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

  useEffect(() => {
    let active = true;
    async function loadAll() {
      try {
        const [me, appsRes, sessionRes] = await Promise.all([
          getJson<MeResponse>("/api/me"),
          getJson<{ apps?: Array<LauncherApp> }>("/api/apps"),
          authClient.getSession(),
        ]);
        if (!active) {
          return;
        }
        setApps(appsRes.apps ?? []);
        setIsAdmin(Boolean(me.isAdmin));
        setCurrentToken(sessionRes.data?.session?.token ?? null);

        if (me.signedIn && me.user) {
          setUser(me.user);
          setNameDraft(me.user.name ?? "");
          const [listRes, grantsRes] = await Promise.all([
            authClient.listSessions(),
            getJson<{ grants?: Array<GrantItem> }>("/api/grants", { grants: [] }),
          ]);
          if (!active) {
            return;
          }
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
        if (active) {
          setError("Could not load your account details.");
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }
    void loadAll();
    return () => {
      active = false;
    };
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

  const banners = (
    <>
      {notice ? (
        <p
          role="status"
          className="rounded-md border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800"
        >
          {notice}
        </p>
      ) : null}
      {error ? (
        <p
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
        >
          {error}
        </p>
      ) : null}
    </>
  );

  if (loading) {
    // Same shape as the signed-in header, so nothing jumps when the details arrive.
    return (
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-10" aria-busy="true">
        <div className="flex items-center gap-4">
          <div className="h-11 w-11 shrink-0 animate-pulse rounded-full bg-muted" />
          <div className="flex-1 space-y-2">
            <div className="h-5 w-48 max-w-full animate-pulse rounded bg-muted" />
            <div className="h-4 w-32 max-w-full animate-pulse rounded bg-muted" />
          </div>
          <span className="sr-only">Loading your account</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="mx-auto flex w-full max-w-md flex-col gap-6 sm:mt-4">
        <header className="flex flex-col gap-1.5">
          <h1 className="text-2xl font-semibold tracking-tight">{"You're not signed in"}</h1>
          <p className="text-sm text-muted-foreground">
            Sign in to manage your profile, connected apps and devices.
          </p>
        </header>
        {banners}
        <div>
          <a href="/sign-in" className={buttonVariants({ size: "lg" })}>
            Sign in
          </a>
        </div>
      </div>
    );
  }

  const displayName = user.name?.trim() || null;
  const initial = (displayName?.[0] ?? user.email[0] ?? "R").toUpperCase();
  const otherSessionsCount = sessions.filter((s) => s.token !== currentToken).length;
  // The device you're on first, then the rest in the order the server gave them.
  const orderedSessions = [...sessions].sort(
    (a, b) => Number(b.token === currentToken) - Number(a.token === currentToken),
  );

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-10">
      <div className="flex flex-col gap-4">
        <header className="flex items-center gap-4">
          <div
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-muted text-base font-medium text-foreground"
            aria-hidden="true"
          >
            {initial}
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-xl font-semibold tracking-tight break-all">
              {displayName ?? user.email}
            </h1>
            <p className="text-sm text-muted-foreground">
              {metaLine([
                displayName ? user.email : null,
                user.emailVerified && "Verified email",
                isAdmin && USER_ROLE_LABEL.staff,
              ])}
            </p>
          </div>
          <Button variant="outline" size="sm" disabled={signingOut} onClick={() => void signOut()}>
            {signingOut ? "Signing out..." : "Sign out"}
          </Button>
        </header>
        {banners}
      </div>

      <Section title="Profile" hint="Shared with the apps you sign in to.">
        <form onSubmit={(e) => void saveName(e)} className="flex items-end gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <label htmlFor="display-name" className="text-sm font-medium">
              Display name
            </label>
            <input
              id="display-name"
              type="text"
              autoComplete="name"
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-base shadow-xs outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 sm:text-sm"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              placeholder="Your name"
            />
          </div>
          <Button type="submit" variant="outline" disabled={savingName}>
            {savingName ? "Saving..." : "Save"}
          </Button>
        </form>
      </Section>

      <Section title="Remy apps">
        {apps.length > 0 ? (
          <Card className="overflow-hidden">
            <ul className="divide-y divide-border">
              {apps.map((app) => (
                <li key={app.clientId}>
                  <a
                    href={app.launchUrl}
                    className="flex items-center justify-between gap-3 px-4 py-3 text-foreground no-underline outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <span className="min-w-0">
                      <span className="block text-sm font-medium">{app.name}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {app.launchUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}
                      </span>
                    </span>
                    <ArrowUpRight
                      className="h-4 w-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        ) : (
          <Empty>No enabled apps are registered yet.</Empty>
        )}
      </Section>

      <Section title="Connected apps" hint="Apps you've allowed to use your Remy ID.">
        {grants.length > 0 ? (
          <Card>
            <ul className="divide-y divide-border">
              {grants.map((g) => {
                const busy = revokingId === `grant:${g.clientId}`;
                return (
                  <Row
                    key={g.clientId}
                    action={
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => void revokeGrant(g.clientId, g.name)}
                      >
                        {busy ? "Revoking..." : "Revoke access"}
                      </Button>
                    }
                  >
                    <p className="truncate text-sm font-medium">{g.name}</p>
                    <p className="text-xs break-words text-muted-foreground">
                      {metaLine([
                        g.clientId !== g.name && g.clientId,
                        g.scopes.join(", ") || "openid",
                        g.updatedAt ? formatWhen(g.updatedAt) : null,
                      ])}
                    </p>
                  </Row>
                );
              })}
            </ul>
          </Card>
        ) : (
          <Empty>No apps have been given access yet.</Empty>
        )}
      </Section>

      <Section
        title="Active sessions"
        hint="Where you're signed in."
        action={
          otherSessionsCount > 0 ? (
            <Button
              variant="outline"
              size="sm"
              disabled={revokingId === "others"}
              onClick={() => void revokeOthers()}
            >
              {revokingId === "others"
                ? "Signing out..."
                : `Sign out ${otherSessionsCount} other${otherSessionsCount === 1 ? "" : "s"}`}
            </Button>
          ) : null
        }
      >
        {orderedSessions.length > 0 ? (
          <Card>
            <ul className="divide-y divide-border">
              {orderedSessions.map((s) => {
                const isCurrent = currentToken !== null && s.token === currentToken;
                return (
                  <Row
                    key={s.id}
                    action={
                      isCurrent ? null : (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={revokingId === s.id}
                          onClick={() => void revokeSession(s.token, s.id)}
                        >
                          {revokingId === s.id ? "Revoking..." : "Revoke"}
                        </Button>
                      )
                    }
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{summarizeDevice(s.userAgent)}</span>
                      {isCurrent ? <Badge variant="secondary">This device</Badge> : null}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {metaLine([formatWhen(s.updatedAt ?? s.createdAt), s.ipAddress])}
                    </p>
                  </Row>
                );
              })}
            </ul>
          </Card>
        ) : (
          <Empty>No session details available.</Empty>
        )}
      </Section>
    </div>
  );
}
