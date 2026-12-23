import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { AdminNav } from "../../components/AdminNav";

type AppClientType = "web" | "native" | "service";

interface OAuthClientItem {
  clientId: string;
  name: string;
  applicationType: AppClientType;
  disabled: boolean;
  skipConsent: boolean;
  staffOnly: boolean;
  redirectUris: Array<string>;
  postLogoutRedirectUris: Array<string>;
  scopes: Array<string>;
  clientCredentialsScopes: Array<string>;
  launchUrl: string | null;
}

function buildGenericOAuthSnippet(clientId: string, origin: string): string {
  const discovery = `${origin}/.well-known/openid-configuration`;
  return `import { genericOAuth } from "better-auth/plugins";
import { defineAuth } from "void/auth";

export default defineAuth(({ defaults, env }) => ({
  ...defaults,
  plugins: [
    genericOAuth({
      config: [
        {
          providerId: "remy-id",
          discoveryUrl: "${discovery}",
          clientId: env.REMY_ID_CLIENT_ID ?? "${clientId}",
          clientSecret: env.REMY_ID_CLIENT_SECRET ?? "",
          authentication: "basic",
          postLogoutRedirectURI: "/",
          scopes: ["openid", "profile", "email", "offline_access"],
          pkce: true,
        },
      ],
    }),
  ],
}));`;
}

export default function AdminClientsPage() {
  const [status, setStatus] = useState<"loading" | "signed_out" | "forbidden" | "ready">("loading");
  const [clients, setClients] = useState<Array<OAuthClientItem>>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [snippetClientId, setSnippetClientId] = useState<string | null>(null);
  const [snippetCopied, setSnippetCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [issuedSecret, setIssuedSecret] = useState<{ clientId: string; secret: string } | null>(
    null,
  );
  const [copied, setCopied] = useState(false);

  const [showCreate, setShowCreate] = useState(false);
  const [newAppType, setNewAppType] = useState<AppClientType>("web");
  const [newClientId, setNewClientId] = useState("");
  const [newName, setNewName] = useState("");
  const [newRedirectUris, setNewRedirectUris] = useState("");
  const [newLogoutUris, setNewLogoutUris] = useState("");
  const [newM2mScopes, setNewM2mScopes] = useState("");
  const [newStaffOnly, setNewStaffOnly] = useState(false);
  const [creating, setCreating] = useState(false);

  const origin = typeof window !== "undefined" ? window.location.origin : "";

  async function loadClients() {
    setError(null);
    const res = await fetch("/api/clients");
    if (res.status === 401) {
      setStatus("signed_out");
      return;
    }
    if (res.status === 403) {
      setStatus("forbidden");
      return;
    }
    if (!res.ok) {
      setError(`Could not load clients (${res.status}).`);
      setStatus("ready");
      return;
    }
    const data = (await res.json()) as { clients?: Array<OAuthClientItem> };
    setClients(data.clients ?? []);
    setStatus("ready");
  }

  useEffect(() => {
    void loadClients();
  }, []);

  async function toggleDisabled(client: OAuthClientItem) {
    setBusyId(client.clientId);
    setError(null);
    setNotice(null);
    const res = await fetch("/api/clients", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: client.clientId, disabled: !client.disabled }),
    });
    setBusyId(null);
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    const data = (await res.json()) as { client: OAuthClientItem };
    setClients((prev) => prev.map((c) => (c.clientId === client.clientId ? data.client : c)));
    setNotice(`${data.client.name} is now ${data.client.disabled ? "disabled" : "active"}.`);
  }

  async function toggleStaffOnly(client: OAuthClientItem) {
    setBusyId(`policy:${client.clientId}`);
    setError(null);
    setNotice(null);
    const res = await fetch("/api/clients", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: client.clientId, staffOnly: !client.staffOnly }),
    });
    setBusyId(null);
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    const data = (await res.json()) as { client: OAuthClientItem };
    setClients((prev) => prev.map((c) => (c.clientId === client.clientId ? data.client : c)));
    setNotice(
      `${data.client.name} is now ${data.client.staffOnly ? "restricted to staff" : "open to all users"}.`,
    );
  }

  async function rotateSecret(client: OAuthClientItem) {
    setBusyId(`rotate:${client.clientId}`);
    setError(null);
    setNotice(null);
    setCopied(false);
    const res = await fetch("/api/clients", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: client.clientId, rotate: true }),
    });
    setBusyId(null);
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    const data = (await res.json()) as { client: OAuthClientItem; client_secret: string | null };
    if (data.client_secret) {
      setIssuedSecret({ clientId: client.clientId, secret: data.client_secret });
    }
    setNotice(`Rotated secret for ${client.name}. Copy it now — it will not be shown again.`);
  }

  async function createClient(e: FormEvent) {
    e.preventDefault();
    const redirectUris = newRedirectUris
      .split(/\n|,/)
      .map((u) => u.trim())
      .filter(Boolean);
    const postLogoutRedirectUris = newLogoutUris
      .split(/\n|,/)
      .map((u) => u.trim())
      .filter(Boolean);
    const clientCredentialsScopes = newM2mScopes
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (!newName.trim()) {
      setError("App name is required.");
      return;
    }
    if (newAppType === "service") {
      if (clientCredentialsScopes.length === 0) {
        setError("Service clients require at least one narrow scope (e.g. workforce:sync).");
        return;
      }
    } else if (redirectUris.length === 0) {
      setError("At least one redirect URI is required.");
      return;
    }

    setCreating(true);
    setError(null);
    setNotice(null);
    setCopied(false);
    const res = await fetch("/api/clients", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...(newClientId.trim() ? { clientId: newClientId.trim() } : {}),
        name: newName.trim(),
        applicationType: newAppType,
        ...(newAppType === "service"
          ? { clientCredentialsScopes }
          : {
              redirectUris,
              staffOnly: newStaffOnly,
              ...(postLogoutRedirectUris.length > 0 ? { postLogoutRedirectUris } : {}),
            }),
      }),
    });
    setCreating(false);
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    const data = (await res.json()) as { client_id: string; client_secret: string | null };
    if (data.client_secret) {
      setIssuedSecret({ clientId: data.client_id, secret: data.client_secret });
    }
    setSnippetClientId(newAppType === "web" ? data.client_id : null);
    setNewAppType("web");
    setNewClientId("");
    setNewName("");
    setNewRedirectUris("");
    setNewLogoutUris("");
    setNewM2mScopes("");
    setNewStaffOnly(false);
    setShowCreate(false);
    setNotice(`Saved OAuth client ${data.client_id}.`);
    await loadClients();
  }

  async function copyText(text: string, which: "secret" | "snippet") {
    try {
      await navigator.clipboard.writeText(text);
      if (which === "secret") {
        setCopied(true);
      } else {
        setSnippetCopied(true);
      }
    } catch {
      setError("Could not copy automatically — select and copy manually.");
    }
  }

  return (
    <div className="hub-page">
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Admin console
        </span>
        <h1 className="auth-h1">OAuth clients</h1>
        <p className="auth-lead">
          Manage web apps, native mobile PKCE apps, and narrow machine-to-machine service clients
          allowed on Remy ID.
        </p>
      </div>

      {status === "loading" ? (
        <p className="muted">Loading registered apps...</p>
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
          {issuedSecret ? (
            <div className="secret-box" role="status">
              <div className="hub-section-head">
                <strong>Client secret for {issuedSecret.clientId}</strong>
                <button type="button" className="link-btn" onClick={() => setIssuedSecret(null)}>
                  Dismiss
                </button>
              </div>
              <p className="small muted">
                Shown once. Store it in NodeWarden or your Worker secret immediately.
              </p>
              <div className="secret-code-row">
                <code>{issuedSecret.secret}</code>
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => copyText(issuedSecret.secret, "secret")}
                >
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          ) : null}

          {notice && <p className="notice">{notice}</p>}
          {error && (
            <p className="err" role="alert">
              {error}
            </p>
          )}

          <div className="hub-section-head">
            <span className="small muted">
              {clients.length} {clients.length === 1 ? "client" : "clients"} registered
            </span>
            <div className="row-actions">
              <AdminNav current="/admin/clients" />
              <button
                type="button"
                className="btn sm primary"
                onClick={() => setShowCreate((v) => !v)}
              >
                {showCreate ? "Cancel" : "Register client"}
              </button>
            </div>
          </div>

          {showCreate ? (
            <form onSubmit={createClient} className="client-create-card">
              <div className="field">
                <label htmlFor="client-type" className="flabel">
                  App type
                </label>
                <select
                  id="client-type"
                  className="input"
                  value={newAppType}
                  onChange={(e) => setNewAppType(e.target.value as AppClientType)}
                >
                  <option value="web">Web (confidential, https:// redirects)</option>
                  <option value="native">
                    Native mobile (public PKCE, reverse-DNS scheme:/path)
                  </option>
                  <option value="service">Service (M2M client_credentials, narrow scopes)</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="client-name" className="flabel">
                  App name
                </label>
                <input
                  id="client-name"
                  className="input"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder={newAppType === "service" ? "Workforce Sync Worker" : "Remy Social"}
                />
              </div>
              <div className="field">
                <label htmlFor="client-id" className="flabel">
                  Client ID (optional)
                </label>
                <input
                  id="client-id"
                  className="input mono"
                  value={newClientId}
                  onChange={(e) => setNewClientId(e.target.value)}
                  placeholder="remy-social"
                />
              </div>
              {newAppType === "service" ? (
                <div className="field">
                  <label htmlFor="m2m-scopes" className="flabel">
                    Service scopes (comma or space separated; no wildcards or openid/profile/email)
                  </label>
                  <input
                    id="m2m-scopes"
                    className="input mono"
                    required
                    value={newM2mScopes}
                    onChange={(e) => setNewM2mScopes(e.target.value)}
                    placeholder="workforce:read workforce:sync"
                  />
                </div>
              ) : (
                <>
                  <div className="field">
                    <label htmlFor="redirect-uris" className="flabel">
                      Redirect URIs (one per line)
                    </label>
                    <textarea
                      id="redirect-uris"
                      className="textarea"
                      required
                      value={newRedirectUris}
                      onChange={(e) => setNewRedirectUris(e.target.value)}
                      placeholder={
                        newAppType === "native"
                          ? "net.ubuntusoftware.remy:/oauth-callback"
                          : "/api/auth/callback/remy-id"
                      }
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="logout-uris" className="flabel">
                      Post-logout redirect URIs (optional, defaults to https/http origin /)
                    </label>
                    <textarea
                      id="logout-uris"
                      className="textarea"
                      value={newLogoutUris}
                      onChange={(e) => setNewLogoutUris(e.target.value)}
                      placeholder="Origin root URL ending with /"
                    />
                  </div>
                  <label className="row-actions small" style={{ cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={newStaffOnly}
                      onChange={(e) => setNewStaffOnly(e.target.checked)}
                    />
                    <span>Staff only (allow only emails in ADMIN_EMAILS)</span>
                  </label>
                </>
              )}
              <div className="row-actions">
                <button type="submit" disabled={creating} className="btn primary">
                  {creating ? "Creating..." : "Create client"}
                </button>
              </div>
            </form>
          ) : null}

          <div className="client-list">
            {clients.map((client) => {
              const showSnippet = snippetClientId === client.clientId;
              const snippet = showSnippet ? buildGenericOAuthSnippet(client.clientId, origin) : "";
              return (
                <article key={client.clientId} className="client-row">
                  <div className="client-row-top">
                    <div className="client-title-group">
                      <span className="client-name">{client.name}</span>
                      <span className="mono muted">{client.clientId}</span>
                      <span className="badge-muted">{client.applicationType}</span>
                      {client.disabled ? (
                        <span className="badge-danger">Disabled</span>
                      ) : (
                        <span className="badge-ok">Active</span>
                      )}
                      {client.staffOnly ? <span className="badge-danger">Staff only</span> : null}
                      {client.skipConsent && client.applicationType !== "service" ? (
                        <span className="badge-muted">First-party</span>
                      ) : null}
                    </div>
                    <div className="row-actions">
                      {client.applicationType !== "service" ? (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={busyId === `policy:${client.clientId}`}
                          onClick={() => toggleStaffOnly(client)}
                        >
                          {busyId === `policy:${client.clientId}`
                            ? "Saving..."
                            : client.staffOnly
                              ? "Open to all"
                              : "Staff only"}
                        </button>
                      ) : null}
                      {client.applicationType === "web" ? (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            setSnippetCopied(false);
                            setSnippetClientId(showSnippet ? null : client.clientId);
                          }}
                        >
                          {showSnippet ? "Hide snippet" : "Setup snippet"}
                        </button>
                      ) : null}
                      {client.applicationType !== "native" ? (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={busyId === `rotate:${client.clientId}`}
                          onClick={() => rotateSecret(client)}
                        >
                          {busyId === `rotate:${client.clientId}` ? "Rotating..." : "Rotate secret"}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={`btn sm${client.disabled ? "" : " danger-outline"}`}
                        disabled={busyId === client.clientId}
                        onClick={() => toggleDisabled(client)}
                      >
                        {busyId === client.clientId
                          ? "Saving..."
                          : client.disabled
                            ? "Enable"
                            : "Disable"}
                      </button>
                    </div>
                  </div>
                  <dl className="client-meta-list">
                    {client.applicationType === "service" ? (
                      <>
                        <dt>Service scopes</dt>
                        <dd className="mono">{client.clientCredentialsScopes.join(" ") || "—"}</dd>
                      </>
                    ) : (
                      <>
                        <dt>Redirect URIs</dt>
                        <dd>{client.redirectUris.join(", ") || "—"}</dd>
                        <dt>Logout URIs</dt>
                        <dd>{client.postLogoutRedirectUris.join(", ") || "—"}</dd>
                        <dt>Scopes</dt>
                        <dd>{client.scopes.join(" ") || "—"}</dd>
                      </>
                    )}
                  </dl>
                  {showSnippet ? (
                    <div className="client-create-card">
                      <div className="hub-section-head">
                        <span className="small muted">Paste into src/auth.ts in {client.name}</span>
                        <button
                          type="button"
                          className="btn sm primary"
                          onClick={() => copyText(snippet, "snippet")}
                        >
                          {snippetCopied ? "Copied" : "Copy snippet"}
                        </button>
                      </div>
                      <pre
                        style={{
                          margin: 0,
                          padding: "12px",
                          background: "#1f1b16",
                          color: "#f3eee6",
                          borderRadius: 2,
                          fontSize: 12,
                          overflowX: "auto",
                        }}
                      >
                        <code>{snippet}</code>
                      </pre>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
