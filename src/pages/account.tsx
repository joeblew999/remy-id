import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { AdminNav } from "../components/AdminNav";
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
    <div className="hub-page">
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Account hub
        </span>
        <h1 className="auth-h1">
          {loading ? "Loading account" : user ? "Your Remy ID" : "Not signed in"}
        </h1>
        <p className="auth-lead">
          {loading
            ? "Checking your active session and connected apps."
            : user
              ? "Manage your profile, jump into Remy apps, revoke connected access, and review active devices."
              : "Sign in with a one-time email code to manage your Remy ID session."}
        </p>
      </div>

      {notice && <p className="notice">{notice}</p>}
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}

      {loading ? null : user ? (
        <>
          <div className="account-card">
            <div className="avatar" aria-hidden="true">
              {initial}
            </div>
            <div className="account-meta">
              <span className="account-email">{user.email}</span>
              <div className="row-actions">
                {user.emailVerified ? <span className="badge-ok">Verified email</span> : null}
                {isAdmin ? <span className="badge-accent">Staff / Admin</span> : null}
              </div>
            </div>
            <button type="button" onClick={signOut} disabled={signingOut} className="btn sm">
              {signingOut ? "Signing out..." : "Sign out"}
            </button>
          </div>

          <section className="hub-section" aria-label="Profile">
            <div className="hub-section-head">
              <h2 className="hub-section-title">Profile</h2>
              <span className="small muted">Shared across connected apps</span>
            </div>
            <form onSubmit={saveName} className="inline-form">
              <div className="field">
                <label htmlFor="display-name" className="flabel">
                  Display name
                </label>
                <input
                  id="display-name"
                  className="input"
                  type="text"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  placeholder="Your name"
                />
              </div>
              <button type="submit" disabled={savingName} className="btn primary">
                {savingName ? "Saving..." : "Save name"}
              </button>
            </form>
          </section>

          {isAdmin ? (
            <section className="hub-section" aria-label="Admin console">
              <div className="hub-section-head">
                <h2 className="hub-section-title">Admin console</h2>
                <span className="small muted">Staff only</span>
              </div>
              <AdminNav />
            </section>
          ) : null}

          <section className="hub-section" aria-label="Your Remy apps">
            <div className="hub-section-head">
              <h2 className="hub-section-title">Remy apps</h2>
            </div>
            {apps.length > 0 ? (
              <div className="app-grid">
                {apps.map((app) => (
                  <a key={app.clientId} href={app.launchUrl} className="app-card">
                    <div className="app-card-top">
                      <span className="app-card-name">{app.name}</span>
                      <span className="muted" aria-hidden="true">
                        ↗
                      </span>
                    </div>
                    <span className="app-card-url">
                      {app.launchUrl.replace(/^https?:\/\//, "")}
                    </span>
                  </a>
                ))}
              </div>
            ) : (
              <p className="small muted">No enabled apps are registered yet.</p>
            )}
          </section>

          <section className="hub-section" aria-label="Connected app grants">
            <div className="hub-section-head">
              <h2 className="hub-section-title">Connected apps</h2>
              <span className="small muted">Apps with active consent or tokens</span>
            </div>
            {grants.length > 0 ? (
              <div className="session-list">
                {grants.map((g) => (
                  <div key={g.clientId} className="session-row">
                    <div className="list-body">
                      <div className="row-actions">
                        <span className="list-title">{g.name}</span>
                        <span className="mono small muted">{g.clientId}</span>
                      </div>
                      <span className="list-desc">
                        Scopes: {g.scopes.join(", ") || "openid"}
                        {g.updatedAt ? ` · ${formatWhen(g.updatedAt)}` : ""}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn sm danger-outline"
                      disabled={revokingId === `grant:${g.clientId}`}
                      onClick={() => revokeGrant(g.clientId, g.name)}
                    >
                      {revokingId === `grant:${g.clientId}` ? "Revoking..." : "Revoke access"}
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="small muted">No stored app consent grants yet.</p>
            )}
          </section>

          <section className="hub-section" aria-label="Active sessions">
            <div className="hub-section-head">
              <h2 className="hub-section-title">Active sessions</h2>
              {otherSessionsCount > 0 ? (
                <button
                  type="button"
                  className="btn sm danger-outline"
                  disabled={revokingId === "others"}
                  onClick={revokeOthers}
                >
                  {revokingId === "others"
                    ? "Signing out..."
                    : `Sign out ${otherSessionsCount} other`}
                </button>
              ) : null}
            </div>
            {sessions.length > 0 ? (
              <div className="session-list">
                {sessions.map((s) => {
                  const isCurrent = currentToken !== null && s.token === currentToken;
                  return (
                    <div key={s.id} className="session-row">
                      <div className="list-body">
                        <div className="row-actions">
                          <span className="list-title">{summarizeDevice(s.userAgent)}</span>
                          {isCurrent ? <span className="badge-ok">This device</span> : null}
                        </div>
                        <span className="list-desc">
                          {formatWhen(s.updatedAt ?? s.createdAt)}
                          {s.ipAddress ? ` · ${s.ipAddress}` : ""}
                        </span>
                      </div>
                      {!isCurrent ? (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={revokingId === s.id}
                          onClick={() => revokeSession(s.token, s.id)}
                        >
                          {revokingId === s.id ? "Revoking..." : "Revoke"}
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="small muted">No session details available.</p>
            )}
          </section>
        </>
      ) : (
        <div className="row-actions">
          <a href="/sign-in" className="btn primary lg">
            Sign in with email
          </a>
        </div>
      )}
    </div>
  );
}
