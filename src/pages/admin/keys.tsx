import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { AdminLayout } from "../../components/AdminLayout";
import { Badge } from "../../components/ui/badge";
import { Button, buttonVariants } from "../../components/ui/button";
import { Card, CardContent, CardHeader } from "../../components/ui/card";
import type { SigningKey } from "../../contract/admin";
import {
  KEY_RETIRE_GRACE_HOURS,
  KEY_SIGNING_HINT,
  KEY_SIGNING_LABEL,
  KEY_STATUS_LABEL,
  adminArea,
  capabilityLabel,
} from "../../lib/admin-catalog";
import { rpc } from "../../lib/rpc-client";
import { rpcAccessProblem, rpcErrorMessage } from "../../lib/rpc-errors";

type JwksKeyItem = SigningKey;
const AREA = adminArea("keys");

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
    try {
      const data = await rpc.keys.list({});
      setKeys(data.keys);
      setStatus("ready");
    } catch (error_) {
      const problem = rpcAccessProblem(error_);
      if (problem) {
        setStatus(problem);
        return;
      }
      setError(rpcErrorMessage(error_, "Could not load signing keys."));
      setStatus("ready");
    }
  }

  useEffect(() => {
    void loadKeys();
  }, []);

  async function retireKey(keyId: string) {
    setBusyId(`retire:${keyId}`);
    setError(null);
    setNotice(null);
    const data = await rpc.keys.retire({ keyId }).catch((error_: unknown) => {
      setError(rpcErrorMessage(error_));
      return null;
    });
    setBusyId(null);
    if (!data) {
      return;
    }
    setKeys(data.keys);
    const stillSigning = data.keys.some((k) => k.id === keyId && k.signing);
    setNotice(
      `Scheduled ${KEY_RETIRE_GRACE_HOURS}h grace-period retirement for key ${keyId}.${stillSigning ? ` ${KEY_SIGNING_HINT}` : ""}`,
    );
  }

  async function pruneExpired() {
    setBusyId("prune");
    setError(null);
    setNotice(null);
    const data = await rpc.keys.prune({}).catch((error_: unknown) => {
      setError(rpcErrorMessage(error_));
      return null;
    });
    setBusyId(null);
    if (!data) {
      return;
    }
    setKeys(data.keys);
    setNotice(
      `Pruned ${data.pruned} expired signing ${data.pruned === 1 ? "key" : "keys"} from JWKS.`,
    );
  }

  const expiredCount = keys.filter((k) => k.status === "expired").length;

  return (
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description={AREA.description}
      actions={
        status === "ready" ? (
          <>
            <Button
              variant="outline"
              size="sm"
              className="border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800"
              disabled={busyId === "prune" || expiredCount === 0}
              onClick={() => void pruneExpired()}
            >
              {busyId === "prune"
                ? "Pruning..."
                : `${capabilityLabel("keys.prune")} (${expiredCount})`}
            </Button>
            <Button variant="outline" size="sm" onClick={() => void loadKeys()}>
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </Button>
          </>
        ) : undefined
      }
    >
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
                        <Badge
                          variant={
                            key.status === "active"
                              ? "success"
                              : key.status === "retiring"
                                ? "warning"
                                : "destructive"
                          }
                        >
                          {KEY_STATUS_LABEL[key.status]}
                        </Badge>
                        {key.signing ? (
                          <Badge variant="secondary" title={KEY_SIGNING_HINT}>
                            {KEY_SIGNING_LABEL}
                          </Badge>
                        ) : null}
                      </div>
                      {key.status === "active" ? (
                        <Button
                          variant="outline"
                          size="sm"
                          className="self-start sm:self-auto"
                          disabled={busyId === `retire:${key.id}`}
                          onClick={() => void retireKey(key.id)}
                        >
                          {busyId === `retire:${key.id}`
                            ? "Retiring..."
                            : capabilityLabel("keys.retire")}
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
    </AdminLayout>
  );
}
