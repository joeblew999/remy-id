import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { AdminNav } from "../../components/AdminNav";
import { Badge } from "../../components/ui/badge";
import { Button, buttonVariants } from "../../components/ui/button";
import { Card, CardContent, CardHeader } from "../../components/ui/card";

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
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <header className="flex flex-col gap-2">
        <span className="inline-flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-wider text-muted-foreground">
          <span className="h-1.5 w-1.5 rounded-full bg-primary" />
          Admin console
        </span>
        <h1 className="font-serif text-4xl font-normal leading-none sm:text-5xl">Signing keys</h1>
        <p className="text-sm text-foreground/80">
          Inspect JWKS key status, retire old keys with a 25-hour grace period so in-flight tokens
          stay valid, and prune expired entries.
        </p>
      </header>

      {status === "loading" ? (
        <p className="text-sm text-muted-foreground">Loading JWKS metadata...</p>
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

          <div className="flex flex-col gap-3 border-b border-border pb-4 sm:flex-row sm:items-center sm:justify-between">
            <AdminNav current="/admin/keys" />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800"
                disabled={busyId === "prune" || expiredCount === 0}
                onClick={() => void pruneExpired()}
              >
                {busyId === "prune" ? "Pruning..." : `Prune expired (${expiredCount})`}
              </Button>
              <Button variant="outline" size="sm" onClick={() => void loadKeys()}>
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh
              </Button>
            </div>
          </div>

          <p className="text-xs text-muted-foreground">
            {keys.length} {keys.length === 1 ? "key" : "keys"} in JWKS
          </p>

          {keys.length > 0 ? (
            <div className="space-y-3">
              {keys.map((key) => (
                <Card key={key.id}>
                  <CardHeader className="pb-2">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span className="break-all font-mono text-xs font-medium">{key.id}</span>
                        <Badge variant="secondary">
                          {key.alg}
                          {key.crv ? ` (${key.crv})` : ""}
                        </Badge>
                        {key.status === "active" ? (
                          <Badge variant="success">Active</Badge>
                        ) : key.status === "retiring" ? (
                          <Badge variant="warning">Retiring</Badge>
                        ) : (
                          <Badge variant="destructive">Expired</Badge>
                        )}
                      </div>
                      {key.status === "active" ? (
                        <Button
                          variant="outline"
                          size="sm"
                          className="self-start sm:self-auto"
                          disabled={busyId === `retire:${key.id}`}
                          onClick={() => void retireKey(key.id)}
                        >
                          {busyId === `retire:${key.id}` ? "Retiring..." : "Retire (25h grace)"}
                        </Button>
                      ) : null}
                    </div>
                  </CardHeader>
                  <CardContent>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                      <dt className="text-muted-foreground">Created</dt>
                      <dd className="font-mono">{formatWhen(key.createdAt)}</dd>
                      <dt className="text-muted-foreground">Expires</dt>
                      <dd className="font-mono">{formatWhen(key.expiresAt)}</dd>
                    </dl>
                  </CardContent>
                </Card>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No signing keys found in JWKS yet.</p>
          )}
        </>
      )}
    </div>
  );
}
