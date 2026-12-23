import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { AdminLayout } from "../../components/AdminLayout";
import { Badge } from "../../components/ui/badge";
import { Button, buttonVariants } from "../../components/ui/button";
import { Card, CardContent, CardHeader } from "../../components/ui/card";
import type { OAuthClient } from "../../contract/admin";
import {
  CLIENT_ACCESS_LABEL,
  CLIENT_SAVE_OUTCOME_LABEL,
  CLIENT_STATUS_LABEL,
  CLIENT_TYPES,
  CLIENT_TYPE_HINT,
  CLIENT_TYPE_LABEL,
  DEFAULT_USER_SCOPES,
  FIRST_PARTY_LABEL,
  adminArea,
  capability,
  capabilityLabel,
} from "../../lib/admin-catalog";
import type { ClientType } from "../../lib/admin-catalog";
import { rpc } from "../../lib/rpc-client";
import { rpcAccessProblem, rpcErrorMessage } from "../../lib/rpc-errors";

type AppClientType = ClientType;
type OAuthClientItem = OAuthClient;
const AREA = adminArea("clients");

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
          scopes: [${DEFAULT_USER_SCOPES.map((scope) => `"${scope}"`).join(", ")}],
          pkce: true,
        },
      ],
    }),
  ],
}));`;
}

const inputCls =
  "h-9 w-full rounded-sm border border-input bg-card px-3 text-base sm:text-sm outline-none focus:border-primary focus:ring-2 focus:ring-ring/20";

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
    try {
      const data = await rpc.clients.list({});
      setClients(data.clients);
      setStatus("ready");
    } catch (error_) {
      const problem = rpcAccessProblem(error_);
      if (problem) {
        setStatus(problem);
        return;
      }
      setError(rpcErrorMessage(error_, "Could not load clients."));
      setStatus("ready");
    }
  }

  useEffect(() => {
    void loadClients();
  }, []);

  async function toggleDisabled(client: OAuthClientItem) {
    setBusyId(client.clientId);
    setError(null);
    setNotice(null);
    const data = await rpc.clients
      .update({ clientId: client.clientId, disabled: !client.disabled })
      .catch((error_: unknown) => {
        setError(rpcErrorMessage(error_));
        return null;
      });
    setBusyId(null);
    if (!data) {
      return;
    }
    setClients((prev) => prev.map((c) => (c.clientId === client.clientId ? data.client : c)));
    setNotice(
      `${data.client.name} is now ${CLIENT_STATUS_LABEL[data.client.disabled ? "disabled" : "active"].toLowerCase()}.`,
    );
  }

  async function toggleStaffOnly(client: OAuthClientItem) {
    setBusyId(`policy:${client.clientId}`);
    setError(null);
    setNotice(null);
    const data = await rpc.clients
      .update({ clientId: client.clientId, staffOnly: !client.staffOnly })
      .catch((error_: unknown) => {
        setError(rpcErrorMessage(error_));
        return null;
      });
    setBusyId(null);
    if (!data) {
      return;
    }
    setClients((prev) => prev.map((c) => (c.clientId === client.clientId ? data.client : c)));
    setNotice(
      `${data.client.name} is now ${CLIENT_ACCESS_LABEL[data.client.staffOnly ? "staff" : "everyone"].toLowerCase()}.`,
    );
  }

  async function rotateSecret(client: OAuthClientItem) {
    setBusyId(`rotate:${client.clientId}`);
    setError(null);
    setNotice(null);
    setCopied(false);
    const data = await rpc.clients
      .update({ clientId: client.clientId, rotate: true })
      .catch((error_: unknown) => {
        setError(rpcErrorMessage(error_));
        return null;
      });
    setBusyId(null);
    if (!data) {
      return;
    }
    if (data.clientSecret) {
      setIssuedSecret({ clientId: client.clientId, secret: data.clientSecret });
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
    // Register creates; an existing client is changed with its row buttons (same rule as the CLI).
    const wantedId = newClientId.trim();
    if (wantedId && clients.some((c) => c.clientId === wantedId)) {
      setError(
        `Client ${wantedId} already exists. Change it with the buttons on its row or \`${capability("clients.update").cli} ${wantedId}\`.`,
      );
      return;
    }
    // Redirect/scope rules are enforced once, server-side (src/lib/clients.ts), for Web, CLI and REST.

    setCreating(true);
    setError(null);
    setNotice(null);
    setCopied(false);
    const data = await rpc.clients
      .register({
        clientId: wantedId || undefined,
        name: newName.trim(),
        applicationType: newAppType,
        ...(newAppType === "service"
          ? { clientCredentialsScopes }
          : {
              redirectUris,
              staffOnly: newStaffOnly,
              postLogoutRedirectUris:
                postLogoutRedirectUris.length > 0 ? postLogoutRedirectUris : undefined,
            }),
      })
      .catch((error_: unknown) => {
        setError(rpcErrorMessage(error_));
        return null;
      });
    setCreating(false);
    if (!data) {
      return;
    }
    if (data.clientSecret) {
      setIssuedSecret({ clientId: data.clientId, secret: data.clientSecret });
    }
    setSnippetClientId(newAppType === "web" ? data.clientId : null);
    setNewAppType("web");
    setNewClientId("");
    setNewName("");
    setNewRedirectUris("");
    setNewLogoutUris("");
    setNewM2mScopes("");
    setNewStaffOnly(false);
    setShowCreate(false);
    setNotice(`${CLIENT_SAVE_OUTCOME_LABEL[data.outcome]} OAuth client ${data.clientId}.`);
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
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description={AREA.description}
      actions={
        status === "ready" ? (
          <Button size="sm" onClick={() => setShowCreate((v) => !v)}>
            {showCreate ? "Cancel" : capabilityLabel("clients.register")}
          </Button>
        ) : undefined
      }
    >
      {status === "loading" ? (
        <p className="text-sm text-muted-foreground">Loading registered apps...</p>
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
          {issuedSecret ? (
            <Card className="border-primary/40 bg-orange-50/40" role="status">
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-sm">Client secret for {issuedSecret.clientId}</strong>
                  <button
                    type="button"
                    className="text-xs text-primary underline underline-offset-2 cursor-pointer"
                    onClick={() => setIssuedSecret(null)}
                  >
                    Dismiss
                  </button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Shown once. Store it in NodeWarden or your Worker secret immediately.
                </p>
              </CardHeader>
              <CardContent className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <code className="min-w-0 flex-1 break-all rounded-sm border border-input bg-card px-2.5 py-1.5 font-mono text-xs">
                  {issuedSecret.secret}
                </code>
                <Button size="sm" onClick={() => void copyText(issuedSecret.secret, "secret")}>
                  {copied ? "Copied" : "Copy"}
                </Button>
              </CardContent>
            </Card>
          ) : null}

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

          {showCreate ? (
            <Card>
              <CardContent className="p-4">
                <form onSubmit={createClient} className="space-y-3">
                  <div className="space-y-1">
                    <label htmlFor="client-type" className="text-xs font-medium text-foreground/80">
                      App type
                    </label>
                    <select
                      id="client-type"
                      className={inputCls}
                      value={newAppType}
                      onChange={(e) => setNewAppType(e.target.value as AppClientType)}
                    >
                      {CLIENT_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {CLIENT_TYPE_HINT[type]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="client-name" className="text-xs font-medium text-foreground/80">
                      App name
                    </label>
                    <input
                      id="client-name"
                      className={inputCls}
                      required
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      placeholder={
                        newAppType === "service" ? "Workforce Sync Worker" : "Remy Social"
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="client-id" className="text-xs font-medium text-foreground/80">
                      Client ID (optional)
                    </label>
                    <input
                      id="client-id"
                      className={`${inputCls} font-mono`}
                      value={newClientId}
                      onChange={(e) => setNewClientId(e.target.value)}
                      placeholder="remy-social"
                    />
                  </div>
                  {newAppType === "service" ? (
                    <div className="space-y-1">
                      <label
                        htmlFor="m2m-scopes"
                        className="text-xs font-medium text-foreground/80"
                      >
                        Service scopes (comma or space separated; no wildcards or
                        openid/profile/email)
                      </label>
                      <input
                        id="m2m-scopes"
                        className={`${inputCls} font-mono`}
                        required
                        value={newM2mScopes}
                        onChange={(e) => setNewM2mScopes(e.target.value)}
                        placeholder="workforce:read workforce:sync"
                      />
                    </div>
                  ) : (
                    <>
                      <div className="space-y-1">
                        <label
                          htmlFor="redirect-uris"
                          className="text-xs font-medium text-foreground/80"
                        >
                          Redirect URIs (one per line)
                        </label>
                        <textarea
                          id="redirect-uris"
                          className="min-h-16 w-full rounded-sm border border-input bg-card px-3 py-2 font-mono text-xs outline-none focus:border-primary focus:ring-2 focus:ring-ring/20"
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
                      <div className="space-y-1">
                        <label
                          htmlFor="logout-uris"
                          className="text-xs font-medium text-foreground/80"
                        >
                          Post-logout redirect URIs (optional)
                        </label>
                        <textarea
                          id="logout-uris"
                          className="min-h-16 w-full rounded-sm border border-input bg-card px-3 py-2 font-mono text-xs outline-none focus:border-primary focus:ring-2 focus:ring-ring/20"
                          value={newLogoutUris}
                          onChange={(e) => setNewLogoutUris(e.target.value)}
                          placeholder="Origin root URL ending with /"
                        />
                      </div>
                      <label className="flex cursor-pointer items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          className="h-4 w-4 accent-primary"
                          checked={newStaffOnly}
                          onChange={(e) => setNewStaffOnly(e.target.checked)}
                        />
                        <span>{CLIENT_ACCESS_LABEL.staff} (allow only emails in ADMIN_EMAILS)</span>
                      </label>
                    </>
                  )}
                  <Button type="submit" disabled={creating}>
                    {creating ? "Creating..." : "Create client"}
                  </Button>
                </form>
              </CardContent>
            </Card>
          ) : null}

          <p className="text-xs text-muted-foreground">
            {clients.length} {clients.length === 1 ? "client" : "clients"} registered
          </p>

          <div className="space-y-3">
            {clients.map((client) => {
              const showSnippet = snippetClientId === client.clientId;
              const snippet = showSnippet ? buildGenericOAuthSnippet(client.clientId, origin) : "";
              return (
                <Card key={client.clientId}>
                  <CardHeader className="pb-2">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <span className="text-sm font-semibold">{client.name}</span>
                        <span className="break-all font-mono text-xs text-muted-foreground">
                          {client.clientId}
                        </span>
                        <Badge variant="secondary">
                          {CLIENT_TYPE_LABEL[client.applicationType]}
                        </Badge>
                        {client.disabled ? (
                          <Badge variant="destructive">{CLIENT_STATUS_LABEL.disabled}</Badge>
                        ) : (
                          <Badge variant="success">{CLIENT_STATUS_LABEL.active}</Badge>
                        )}
                        {client.staffOnly ? (
                          <Badge variant="destructive">{CLIENT_ACCESS_LABEL.staff}</Badge>
                        ) : null}
                        {client.skipConsent && client.applicationType !== "service" ? (
                          <Badge variant="secondary">{FIRST_PARTY_LABEL}</Badge>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {client.applicationType !== "service" ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busyId === `policy:${client.clientId}`}
                            onClick={() => void toggleStaffOnly(client)}
                          >
                            {busyId === `policy:${client.clientId}`
                              ? "Saving..."
                              : client.staffOnly
                                ? capabilityLabel("clients.open")
                                : capabilityLabel("clients.staff-only")}
                          </Button>
                        ) : null}
                        {client.applicationType === "web" ? (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setSnippetCopied(false);
                              setSnippetClientId(showSnippet ? null : client.clientId);
                            }}
                          >
                            {showSnippet ? "Hide snippet" : "Setup snippet"}
                          </Button>
                        ) : null}
                        {client.applicationType !== "native" ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busyId === `rotate:${client.clientId}`}
                            onClick={() => void rotateSecret(client)}
                          >
                            {busyId === `rotate:${client.clientId}`
                              ? "Rotating..."
                              : capabilityLabel("clients.rotate")}
                          </Button>
                        ) : null}
                        <Button
                          variant="outline"
                          size="sm"
                          className={
                            client.disabled
                              ? ""
                              : "border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800"
                          }
                          disabled={busyId === client.clientId}
                          onClick={() => void toggleDisabled(client)}
                        >
                          {busyId === client.clientId
                            ? "Saving..."
                            : client.disabled
                              ? capabilityLabel("clients.enable")
                              : capabilityLabel("clients.disable")}
                        </Button>
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                      {client.applicationType === "service" ? (
                        <>
                          <dt className="text-muted-foreground">Service scopes</dt>
                          <dd className="break-all font-mono">
                            {client.clientCredentialsScopes.join(" ") || "—"}
                          </dd>
                        </>
                      ) : (
                        <>
                          <dt className="text-muted-foreground">Redirect URIs</dt>
                          <dd className="break-all font-mono">
                            {client.redirectUris.join(", ") || "—"}
                          </dd>
                          <dt className="text-muted-foreground">Logout URIs</dt>
                          <dd className="break-all font-mono">
                            {client.postLogoutRedirectUris.join(", ") || "—"}
                          </dd>
                          <dt className="text-muted-foreground">Scopes</dt>
                          <dd className="break-all font-mono">{client.scopes.join(" ") || "—"}</dd>
                        </>
                      )}
                    </dl>
                    {showSnippet ? (
                      <div className="space-y-2 rounded-sm border border-border bg-secondary/40 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs text-muted-foreground">
                            Paste into src/auth.ts in {client.name}
                          </span>
                          <Button size="sm" onClick={() => void copyText(snippet, "snippet")}>
                            {snippetCopied ? "Copied" : "Copy snippet"}
                          </Button>
                        </div>
                        <pre className="overflow-x-auto rounded-sm bg-[#1f1b16] p-3 font-mono text-xs text-[#f3eee6]">
                          <code>{snippet}</code>
                        </pre>
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </>
      )}
    </AdminLayout>
  );
}
