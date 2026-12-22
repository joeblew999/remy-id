import { useEffect, useState, type FormEvent } from "react";
import { authClient } from "../lib/auth-client";

interface MeUser {
  id: string;
  email: string;
  name: string | null;
  emailVerified: boolean;
}

interface LauncherApp {
  clientId: string;
  name: string;
  launchUrl: string;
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

function formatWhen(value: string | Date | null | undefined): string {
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
  const [apps, setApps] = useState<LauncherApp[]>([]);
  const [sessions, setSessions] = useState<SessionItem[]>([]);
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
        fetch("/api/me").then((r) => r.json() as Promise<{ signedIn: boolean; isAdmin: boolean; user: MeUser | null }>),
        fetch("/api/apps").then((r) => r.json() as Promise<{ apps?: LauncherApp[] }>),
        authClient.getSession(),
      ]);

      setApps(appsRes.apps ?? []);
      setIsAdmin(Boolean(meRes.isAdmin));
      setCurrentToken(sessionRes.data?.session?.token ?? null);

      if (meRes.signedIn && meRes.user) {
        setUser(meRes.user);
        setNameDraft(meRes.user.name ?? "");
        const listRes = await authClient.listSessions();
        if (Array.isArray(listRes.data)) {
          setSessions(listRes.data as SessionItem[]);
        }
      } else {
        setUser(null);
        setSessions([]);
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
        <h1 className="auth-h1">{loading ? "Loading account" : user ? "Your Remy ID" : "Not signed in"}</h1>
        <p className="auth-lead">
          {loading
            ? "Checking your active session and connected apps."
            : user
              ? "Manage your profile, jump into Remy apps, and review active devices."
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
                {isAdmin ? <span className="badge-accent">Admin</span> : null}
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

          <section className="hub-section" aria-label="Your Remy apps">
            <div className="hub-section-head">
              <h2 className="hub-section-title">Remy apps</h2>
              {isAdmin ? (
                <a href="/admin/clients" className="small">
                  Manage OAuth clients
                </a>
              ) : null}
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
                    <span className="app-card-url">{app.launchUrl.replace(/^https?:\/\//, "")}</span>
                  </a>
                ))}
              </div>
            ) : (
              <p className="small muted">No enabled apps are registered yet.</p>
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
                  {revokingId === "others" ? "Signing out..." : `Sign out ${otherSessionsCount} other`}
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
