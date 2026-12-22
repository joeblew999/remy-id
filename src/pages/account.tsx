import { useEffect, useState } from "react";
import { authClient } from "../lib/auth-client";

interface SessionUser {
  email: string;
  name?: string | null;
  emailVerified?: boolean;
}

export default function AccountPage() {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    void authClient
      .getSession()
      .then((res) => {
        if (res.data?.user?.email) {
          setUser({
            email: res.data.user.email,
            name: res.data.user.name ?? null,
            emailVerified: Boolean(res.data.user.emailVerified),
          });
        } else {
          setUser(null);
        }
      })
      .finally(() => {
        setLoading(false);
      });
  }, []);

  async function signOut() {
    setSigningOut(true);
    await authClient.signOut();
    window.location.assign("/sign-in");
  }

  const initial = user ? (user.name?.trim()[0] ?? user.email[0] ?? "R").toUpperCase() : "R";

  return (
    <>
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Account
        </span>
        <h1 className="auth-h1">{loading ? "Loading account" : user ? "You are signed in" : "Not signed in"}</h1>
        <p className="auth-lead">
          {loading
            ? "Checking your active Remy ID session."
            : user
              ? "Your email identity is active across all connected Remy apps."
              : "Sign in with a one-time email code to manage your Remy ID session."}
        </p>
      </div>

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
                {user.name ? <span className="small muted">{user.name}</span> : null}
              </div>
            </div>
          </div>

          <dl className="kv">
            <dt>Sign-in method</dt>
            <dd>6-digit email code</dd>
            <dt>Provider</dt>
            <dd className="mono">remy-id</dd>
          </dl>

          <div className="row-actions">
            <button type="button" onClick={signOut} disabled={signingOut} className="btn lg">
              {signingOut ? "Signing out..." : "Sign out"}
            </button>
          </div>
        </>
      ) : (
        <div className="row-actions">
          <a href="/sign-in" className="btn primary lg">
            Sign in with email
          </a>
        </div>
      )}
    </>
  );
}
