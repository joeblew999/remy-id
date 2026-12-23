import { useEffect, useState } from "react";
import { authClient } from "../lib/auth-client";

const KNOWN_APPS: Record<string, string> = {
  "remy-workforce": "Remy Workforce",
  "remy-remotion": "Remy Remotion",
  "remy-social": "Remy Social",
  "remy-sport": "Remy Sport",
};

const SCOPE_LABELS: Record<string, { title: string; desc: string }> = {
  openid: {
    title: "Account ID",
    desc: "Verify that you are the same person each time you sign in.",
  },
  profile: {
    title: "Display name",
    desc: "Read your basic profile name.",
  },
  email: {
    title: "Verified email address",
    desc: "Read your email address and whether it has been verified.",
  },
  offline_access: {
    title: "Stay signed in",
    desc: "Refresh your session automatically without asking for a new code.",
  },
};

export default function ConsentPage() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appName, setAppName] = useState("This Remy app");
  const [scopes, setScopes] = useState<Array<string>>(["openid", "profile", "email"]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const clientId = params.get("client_id")?.trim();
    if (clientId) {
      setAppName(KNOWN_APPS[clientId] ?? clientId);
    }
    const rawScope = params.get("scope")?.trim();
    if (rawScope) {
      const parsed = rawScope
        .split(/\s+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (parsed.length > 0) {
        setScopes(parsed);
      }
    }
  }, []);

  async function decide(accept: boolean) {
    setBusy(true);
    setError(null);
    const res = await authClient.oauth2.consent({ accept });
    setBusy(false);
    if (res.error) {
      setError(res.error.message ?? "Could not record your choice.");
      return;
    }
    if (res.data?.redirect) {
      const target =
        "uri" in res.data && typeof res.data.uri === "string"
          ? res.data.uri
          : "url" in res.data && typeof res.data.url === "string"
            ? res.data.url
            : null;
      if (target) {
        window.location.assign(target);
      }
    }
  }

  return (
    <>
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Authorize access
        </span>
        <h1 className="auth-h1">{appName}</h1>
        <p className="auth-lead">
          {appName} is requesting permission to verify your identity with Remy ID.
        </p>
      </div>

      <div className="list-panel" aria-label="Requested permissions">
        {scopes.map((scope) => {
          const info = SCOPE_LABELS[scope] ?? {
            title: scope,
            desc: "Basic identity scope requested by this application.",
          };
          return (
            <div key={scope} className="list-row">
              <span className="list-icon" aria-hidden="true">
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                >
                  <path d="m5 12 5 5L20 7" />
                </svg>
              </span>
              <div className="list-body">
                <span className="list-title">{info.title}</span>
                <span className="list-desc">{info.desc}</span>
              </div>
            </div>
          );
        })}
      </div>

      <div className="row-actions">
        <button
          type="button"
          disabled={busy}
          onClick={() => decide(true)}
          className="btn primary lg"
        >
          {busy ? "Continuing..." : "Allow access"}
        </button>
        <button type="button" disabled={busy} onClick={() => decide(false)} className="btn lg">
          Deny
        </button>
      </div>

      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
