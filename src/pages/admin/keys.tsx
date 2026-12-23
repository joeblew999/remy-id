import { useEffect, useState } from "react";

interface JwksKeyItem {
  id: string;
  alg: string;
  crv: string | null;
  createdAt: number;
  expiresAt: number | null;
  status: "active" | "retiring" | "expired";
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

export default function AdminKeysPage() {
  const [status, setStatus] = useState<"loading" | "signed_out" | "forbidden" | "ready">("loading");
  const [keys, setKeys] = useState<Array<JwksKeyItem>>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function loadKeys() {
    setError(null);
    const res = await fetch("/api/keys");
    if (res.status === 401) {
      setStatus("signed_out");
      return;
    }
    if (res.status === 403) {
      setStatus("forbidden");
      return;
    }
    if (!res.ok) {
      setError(`Could not load signing keys (${res.status}).`);
      setStatus("ready");
      return;
    }
    const data = (await res.json()) as { keys?: Array<JwksKeyItem> };
    setKeys(data.keys ?? []);
    setStatus("ready");
  }

  useEffect(() => {
    void loadKeys();
  }, []);

  async function retireKey(keyId: string) {
    setBusyId(`retire:${keyId}`);
    setError(null);
    setNotice(null);
    const res = await fetch("/api/keys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "retire", keyId }),
    });
    setBusyId(null);
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    const data = (await res.json()) as { keys?: Array<JwksKeyItem> };
    setKeys(data.keys ?? []);
    setNotice(`Scheduled 25h grace-period retirement for key ${keyId}.`);
  }

  async function pruneExpired() {
    setBusyId("prune");
    setError(null);
    setNotice(null);
    const res = await fetch("/api/keys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "prune" }),
    });
    setBusyId(null);
    if (!res.ok) {
      setError(await res.text());
      return;
    }
    const data = (await res.json()) as { keys?: Array<JwksKeyItem> };
    setKeys(data.keys ?? []);
    setNotice("Pruned expired signing keys from JWKS.");
  }

  const expiredCount = keys.filter((k) => k.status === "expired").length;

  return (
    <div className="hub-page">
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          Admin console
        </span>
        <h1 className="auth-h1">Signing keys</h1>
        <p className="auth-lead">
          Inspect JWKS key status, retire old keys with a 25-hour grace period so in-flight tokens
          stay valid, and prune expired entries.
        </p>
      </div>

      {status === "loading" ? (
        <p className="muted">Loading JWKS metadata...</p>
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
          {notice && <p className="notice">{notice}</p>}
          {error && (
            <p className="err" role="alert">
              {error}
            </p>
          )}

          <div className="hub-section-head">
            <span className="small muted">
              {keys.length} {keys.length === 1 ? "key" : "keys"} in JWKS
            </span>
            <div className="row-actions">
              <a href="/admin/clients" className="btn sm">
                OAuth clients
              </a>
              <a href="/admin/users" className="btn sm">
                Users
              </a>
              <a href="/admin/audit" className="btn sm">
                Audit log
              </a>
              <a href="/admin/setup" className="btn sm">
                Setup guide
              </a>
              <button
                type="button"
                className="btn sm danger-outline"
                disabled={busyId === "prune" || expiredCount === 0}
                onClick={() => void pruneExpired()}
              >
                {busyId === "prune" ? "Pruning..." : `Prune expired (${expiredCount})`}
              </button>
              <button type="button" className="btn sm" onClick={() => void loadKeys()}>
                Refresh
              </button>
            </div>
          </div>

          {keys.length > 0 ? (
            <div className="client-list">
              {keys.map((key) => (
                <article key={key.id} className="client-row">
                  <div className="client-row-top">
                    <div className="client-title-group">
                      <span className="mono">{key.id}</span>
                      <span className="badge-muted">
                        {key.alg}
                        {key.crv ? ` (${key.crv})` : ""}
                      </span>
                      {key.status === "active" ? (
                        <span className="badge-ok">Active</span>
                      ) : key.status === "retiring" ? (
                        <span className="badge-muted">Retiring</span>
                      ) : (
                        <span className="badge-danger">Expired</span>
                      )}
                    </div>
                    {key.status === "active" ? (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={busyId === `retire:${key.id}`}
                        onClick={() => void retireKey(key.id)}
                      >
                        {busyId === `retire:${key.id}` ? "Retiring..." : "Retire (25h grace)"}
                      </button>
                    ) : null}
                  </div>
                  <dl className="client-meta-list">
                    <dt>Created</dt>
                    <dd>{formatWhen(key.createdAt)}</dd>
                    <dt>Expires</dt>
                    <dd>{formatWhen(key.expiresAt)}</dd>
                  </dl>
                </article>
              ))}
            </div>
          ) : (
            <p className="small muted">No signing keys found in JWKS yet.</p>
          )}
        </>
      )}
    </div>
  );
}
