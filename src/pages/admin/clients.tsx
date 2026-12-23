import { Ban, ChevronRight, Code, KeyRound, Plus, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  AccessProblem,
  EmptyState,
  ListCard,
  ListSkeleton,
  RefreshButton,
  SkeletonText,
  SummaryLine,
  fieldClass,
  metaLine,
  plural,
  useAdminData,
} from "../../components/AdminKit";
import { AdminLayout } from "../../components/AdminLayout";
import { ConfirmAction } from "../../components/ConfirmAction";
import { FeedbackNotice, InlineNotice, useFeedback } from "../../components/Notice";
import { Button } from "../../components/ui/button";
import { Card } from "../../components/ui/card";
import type { OAuthClient } from "../../contract/admin";
import {
  CLIENT_ACCESS_LABEL,
  CLIENT_DELETE_EFFECT,
  CLIENT_SAVE_OUTCOME_LABEL,
  CLIENT_STATUS_LABEL,
  CLIENT_TYPES,
  CLIENT_TYPE_HINT,
  CLIENT_TYPE_LABEL,
  DEFAULT_USER_SCOPES,
  FIRST_PARTY_LABEL,
  TEST_SIGN_IN_EFFECT,
  TEST_SIGN_IN_LABEL,
  adminArea,
  capability,
  capabilityLabel,
  clientConsentText,
  clientTestSignInText,
  clientDeleteBlocker,
  clientSummary,
} from "../../lib/admin-catalog";
import type { ClientType } from "../../lib/admin-catalog";
import { rpc } from "../../lib/rpc-client";
import { rpcErrorMessage } from "../../lib/rpc-errors";
import { cn } from "../../lib/utils";
import { useViewer } from "../../lib/use-viewer";
import { can } from "../../lib/viewer";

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

/**
 * What a native app (Tauri, iOS, Android) needs: RFC 8252 public client, PKCE S256, system browser,
 * redirect back to its own scheme (or 127.0.0.1, any port). Proven by `bun run prove:native`;
 * the app-side guide is plans/native-apps.md.
 */
function buildNativeSnippet(client: OAuthClient, origin: string): string {
  const issuer = `${origin}/api/auth`;
  const redirect =
    client.redirectUris.find((uri) => !/^https?:/.test(uri)) ?? client.redirectUris[0] ?? "";
  return `// Remy ID sign-in for a native app (RFC 8252): public client, PKCE S256, no client secret.
// Discovery: ${origin}/.well-known/openid-configuration
client_id     = ${client.clientId}
redirect_uri  = ${redirect}
scope         = ${client.scopes.join(" ")}

// 1. Open in the system browser (never a webview), with a fresh code_verifier, state and nonce:
//    code_challenge = BASE64URL(SHA-256(code_verifier))
GET ${issuer}/oauth2/authorize?response_type=code&client_id=${client.clientId}
    &redirect_uri=<redirect_uri>&scope=<scope>&state=<state>&nonce=<nonce>
    &code_challenge=<code_challenge>&code_challenge_method=S256

// 2. The OS hands <redirect_uri>?code=…&state=…&iss=${issuer} to the app.
//    Drop it unless state is the one this app sent.

// 3. Exchange the code (form body, no client_secret):
POST ${issuer}/oauth2/token
    grant_type=authorization_code&code=<code>&redirect_uri=<redirect_uri>
    &client_id=${client.clientId}&code_verifier=<code_verifier>

// 4. Keep refresh_token in the OS keychain, not localStorage. It rotates: store the new one.
POST ${issuer}/oauth2/token
    grant_type=refresh_token&refresh_token=<refresh_token>&client_id=${client.clientId}

// 5. Sign out: revoke it, then delete it from the keychain.
POST ${issuer}/oauth2/revoke
    token=<refresh_token>&token_type_hint=refresh_token&client_id=${client.clientId}`;
}

function splitList(value: string, separator: RegExp): Array<string> {
  return value
    .split(separator)
    .map((part) => part.trim())
    .filter(Boolean);
}

const textareaClass = cn(fieldClass, "h-auto min-h-16 py-2 font-mono text-xs sm:text-xs");

/** "Copy" that flips to "Copied" for a moment; reports failure to the caller. */
function CopyTextButton({
  text,
  label = "Copy",
  onFail,
}: {
  text: string;
  label?: string;
  onFail: () => void;
}) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      onFail();
    }
  }
  return (
    <Button variant="outline" size="sm" className="shrink-0" onClick={() => void copy()}>
      {copied ? "Copied" : label}
    </Button>
  );
}

/** A newly issued client secret, shown once, right where it was created or rotated. */
function SecretBox({
  clientId,
  secret,
  onDismiss,
  onCopyFail,
}: {
  clientId: string;
  secret: string;
  onDismiss: () => void;
  onCopyFail: () => void;
}) {
  return (
    <div role="status" className="space-y-2 rounded-md border border-amber-200 bg-amber-50/60 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium break-all">Client secret for {clientId}</p>
          <p className="text-xs text-muted-foreground">
            Shown once. Store it in NodeWarden or your Worker secret immediately.
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss secret"
          className="-mr-1 shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <code className="min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs break-all">
          {secret}
        </code>
        <CopyTextButton text={secret} onFail={onCopyFail} />
      </div>
    </div>
  );
}

interface IssuedSecret {
  clientId: string;
  secret: string;
  /** Where it was issued: the register form, or the client's own row (rotate). */
  at: "register" | "row";
}

const COPY_FAILED = "Could not copy automatically — select and copy manually.";

/** Shared catalog sentences mark commands with backticks (for the CLI); show those as code here. */
function withCode(text: string): ReactNode {
  return text.split("`").map((part, i) =>
    i % 2 === 1 ? (
      <code key={part} className="font-mono text-foreground">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

/**
 * The app's events URL (plans/identity-lifecycle.md): where Remy ID tells it that someone who used
 * it was disabled, enabled again or deleted. Empty removes it.
 */
function EventsUriField({
  client,
  onSaved,
}: {
  client: OAuthClient;
  onSaved: (client: OAuthClient) => void;
}) {
  const [draft, setDraft] = useState(client.eventsUri ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = `events-uri-${client.clientId}`;
  const changed = draft.trim() !== (client.eventsUri ?? "");

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const data = await rpc.clients.update({ clientId: client.clientId, eventsUri: draft.trim() });
      onSaved(data.client);
    } catch (error_) {
      setError(rpcErrorMessage(error_, "Could not save the events URL."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(e) => void save(e)} className="flex flex-col gap-1.5">
      <label htmlFor={inputId} className="text-xs font-medium">
        Events URL{" "}
        <span className="font-normal text-muted-foreground">
          (optional: Remy ID tells the app here when someone who used it is disabled, enabled or
          deleted)
        </span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={inputId}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="https://app.example/remy-id/events"
          className={cn(fieldClass, "h-8 w-full font-mono sm:w-96")}
        />
        <Button type="submit" variant="outline" size="sm" disabled={!changed || saving}>
          {saving ? "Saving..." : "Save"}
        </Button>
      </div>
      {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
    </form>
  );
}

export default function AdminClientsPage() {
  const {
    status,
    data: clients,
    setData: setClients,
    loadError,
    refreshing,
    refresh,
    reload,
  } = useAdminData<Array<OAuthClient>>(
    () => rpc.clients.list({}).then((data) => data.clients),
    "Could not load clients.",
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const [snippetClientId, setSnippetClientId] = useState<string | null>(null);
  const [issuedSecret, setIssuedSecret] = useState<IssuedSecret | null>(null);
  const feedback = useFeedback();
  // Actions show only for a viewer who may take them; the server still decides every call.
  const viewer = useViewer();
  const canWrite = can(viewer, "clients:write");
  const canDelete = can(viewer, "clients:delete");

  const [showCreate, setShowCreate] = useState(false);
  const [newAppType, setNewAppType] = useState<ClientType>("web");
  const [newClientId, setNewClientId] = useState("");
  const [newName, setNewName] = useState("");
  const [newRedirectUris, setNewRedirectUris] = useState("");
  const [newLogoutUris, setNewLogoutUris] = useState("");
  const [newM2mScopes, setNewM2mScopes] = useState("");
  const [newStaffOnly, setNewStaffOnly] = useState(false);
  const [creating, setCreating] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const origin = typeof window !== "undefined" ? window.location.origin : "";

  useEffect(() => {
    if (showCreate) {
      nameInputRef.current?.focus();
    }
  }, [showCreate]);

  function setOpen(clientId: string, open: boolean) {
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (open) {
        next.add(clientId);
      } else {
        next.delete(clientId);
      }
      return next;
    });
  }

  function replaceClient(client: OAuthClient) {
    setClients((prev) => prev?.map((c) => (c.clientId === client.clientId ? client : c)) ?? prev);
  }

  async function setDisabled(client: OAuthClient, disabled: boolean) {
    const at = `client:${client.clientId}`;
    setBusyId(`status:${client.clientId}`);
    try {
      const data = await rpc.clients.update({ clientId: client.clientId, disabled });
      replaceClient(data.client);
      feedback.success(
        at,
        `${data.client.name} is now ${CLIENT_STATUS_LABEL[data.client.disabled ? "disabled" : "active"].toLowerCase()}.`,
      );
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    } finally {
      setBusyId(null);
    }
  }

  async function toggleStaffOnly(client: OAuthClient) {
    const at = `client:${client.clientId}`;
    setBusyId(`policy:${client.clientId}`);
    try {
      const data = await rpc.clients.update({
        clientId: client.clientId,
        staffOnly: !client.staffOnly,
      });
      replaceClient(data.client);
      feedback.success(
        at,
        `${data.client.name} is now ${CLIENT_ACCESS_LABEL[data.client.staffOnly ? "staff" : "everyone"].toLowerCase()}.`,
      );
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    } finally {
      setBusyId(null);
    }
  }

  /** Consent screen on or off (clients.update skipConsent; plans/native-apps.md "Consent"). */
  async function toggleConsent(client: OAuthClient) {
    const at = `client:${client.clientId}`;
    setBusyId(`consent:${client.clientId}`);
    try {
      const data = await rpc.clients.update({
        clientId: client.clientId,
        skipConsent: !client.skipConsent,
      });
      replaceClient(data.client);
      feedback.success(at, `${data.client.name}: consent ${clientConsentText(data.client)}.`);
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    } finally {
      setBusyId(null);
    }
  }

  /** Test sign-in on or off (clients.update testSignIn; plans/remy-sport-on-remy-id.md N2). */
  async function setTestSignIn(client: OAuthClient, testSignIn: boolean) {
    const at = `client:${client.clientId}`;
    setBusyId(`test:${client.clientId}`);
    try {
      const data = await rpc.clients.update({ clientId: client.clientId, testSignIn });
      replaceClient(data.client);
      feedback.success(
        at,
        `${data.client.name}: ${TEST_SIGN_IN_LABEL.toLowerCase()} ${data.client.testSignIn ? "on" : "off"}.`,
      );
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    } finally {
      setBusyId(null);
    }
  }

  async function rotateSecret(client: OAuthClient) {
    const at = `client:${client.clientId}`;
    try {
      const data = await rpc.clients.update({ clientId: client.clientId, rotate: true });
      replaceClient(data.client);
      if (data.clientSecret) {
        setIssuedSecret({ clientId: client.clientId, secret: data.clientSecret, at: "row" });
      }
      feedback.success(
        at,
        `Rotated secret for ${client.name}. Copy it now — it will not be shown again.`,
      );
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    }
  }

  /** Delete (disabled clients only, D12): the row goes away and the outcome shows above the list. */
  async function removeClient(client: OAuthClient) {
    try {
      const data = await rpc.clients.delete({ clientId: client.clientId });
      setClients((prev) => prev?.filter((c) => c.clientId !== client.clientId) ?? prev);
      setOpen(client.clientId, false);
      if (snippetClientId === client.clientId) {
        setSnippetClientId(null);
      }
      if (issuedSecret?.clientId === client.clientId) {
        setIssuedSecret(null);
      }
      feedback.success(
        "list",
        `Deleted ${data.name} (${data.clientId}) with ${plural(data.accessTokens, "access token")}, ${plural(data.refreshTokens, "refresh token")} and ${plural(data.consents, "consent")}.`,
      );
    } catch (error_) {
      feedback.error(`client:${client.clientId}`, rpcErrorMessage(error_));
    }
  }

  function resetForm() {
    setNewAppType("web");
    setNewClientId("");
    setNewName("");
    setNewRedirectUris("");
    setNewLogoutUris("");
    setNewM2mScopes("");
    setNewStaffOnly(false);
  }

  async function createClient(e: FormEvent) {
    e.preventDefault();
    const redirectUris = splitList(newRedirectUris, /\n|,/);
    const postLogoutRedirectUris = splitList(newLogoutUris, /\n|,/);
    const clientCredentialsScopes = splitList(newM2mScopes, /[\s,]+/);

    if (!newName.trim()) {
      feedback.error("register", "App name is required.");
      return;
    }
    // Register creates; an existing client is changed with its row buttons (same rule as the CLI).
    const wantedId = newClientId.trim();
    if (wantedId && (clients ?? []).some((c) => c.clientId === wantedId)) {
      feedback.error(
        "register",
        `Client ${wantedId} already exists. Change it from its row (Manage) or \`${capability("clients.update").cli} ${wantedId}\`.`,
      );
      return;
    }
    // Redirect/scope rules are enforced once, server-side (src/lib/clients.ts), for Web, CLI and REST.

    setCreating(true);
    feedback.clear();
    try {
      const data = await rpc.clients.register({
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
      });
      if (data.clientSecret) {
        setIssuedSecret({ clientId: data.clientId, secret: data.clientSecret, at: "register" });
      }
      if (newAppType !== "service") {
        // Open the new client's row on its setup snippet.
        setSnippetClientId(data.clientId);
        setOpen(data.clientId, true);
      }
      resetForm();
      setShowCreate(false);
      feedback.success(
        "register",
        `${CLIENT_SAVE_OUTCOME_LABEL[data.outcome]} OAuth client ${data.clientId}.${newAppType === "service" ? "" : " Its setup snippet is open in the list below."}`,
      );
      await reload();
    } catch (error_) {
      feedback.error("register", rpcErrorMessage(error_));
    } finally {
      setCreating(false);
    }
  }

  const list = clients ?? [];
  const disabledCount = list.filter((c) => c.disabled).length;
  const showPage = status === "loading" || status === "ready";

  return (
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description={AREA.description}
      actions={
        showPage ? (
          <>
            {canWrite ? (
              <Button
                size="sm"
                aria-expanded={showCreate}
                disabled={status === "loading"}
                onClick={() => {
                  if (feedback.at("register")) {
                    feedback.clear();
                  }
                  setShowCreate((v) => !v);
                }}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                {capabilityLabel("clients.register")}
              </Button>
            ) : null}
            <RefreshButton
              onRefresh={refresh}
              refreshing={refreshing}
              disabled={status === "loading"}
            />
          </>
        ) : undefined
      }
    >
      {status === "signed_out" || status === "forbidden" ? (
        <AccessProblem status={status} />
      ) : (
        <>
          {showCreate && canWrite ? (
            <Card className="p-4 sm:p-5">
              <form onSubmit={(e) => void createClient(e)} className="space-y-4">
                <h2 className="text-base font-semibold tracking-tight">
                  {capabilityLabel("clients.register")}
                </h2>
                <div className="space-y-1.5">
                  <label htmlFor="client-type" className="text-sm font-medium">
                    App type
                  </label>
                  <select
                    id="client-type"
                    className={fieldClass}
                    value={newAppType}
                    onChange={(e) => {
                      const picked = CLIENT_TYPES.find((type) => type === e.target.value);
                      if (picked) {
                        setNewAppType(picked);
                      }
                    }}
                  >
                    {CLIENT_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {CLIENT_TYPE_HINT[type]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <label htmlFor="client-name" className="text-sm font-medium">
                      App name
                    </label>
                    <input
                      ref={nameInputRef}
                      id="client-name"
                      className={fieldClass}
                      required
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      placeholder={
                        newAppType === "service" ? "Workforce Sync Worker" : "Remy Social"
                      }
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="client-id" className="text-sm font-medium">
                      Client ID{" "}
                      <span className="font-normal text-muted-foreground">(optional)</span>
                    </label>
                    <input
                      id="client-id"
                      className={cn(fieldClass, "font-mono")}
                      value={newClientId}
                      onChange={(e) => setNewClientId(e.target.value)}
                      placeholder="remy-social"
                    />
                  </div>
                </div>
                {newAppType === "service" ? (
                  <div className="space-y-1.5">
                    <label htmlFor="m2m-scopes" className="text-sm font-medium">
                      Service scopes
                    </label>
                    <input
                      id="m2m-scopes"
                      className={cn(fieldClass, "font-mono")}
                      required
                      aria-describedby="m2m-scopes-hint"
                      value={newM2mScopes}
                      onChange={(e) => setNewM2mScopes(e.target.value)}
                      placeholder="workforce:read workforce:sync"
                    />
                    <p id="m2m-scopes-hint" className="text-xs text-muted-foreground">
                      Comma or space separated; no wildcards or openid/profile/email.
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="space-y-1.5">
                      <label htmlFor="redirect-uris" className="text-sm font-medium">
                        Redirect URIs
                      </label>
                      <textarea
                        id="redirect-uris"
                        className={textareaClass}
                        required
                        aria-describedby="redirect-uris-hint"
                        value={newRedirectUris}
                        onChange={(e) => setNewRedirectUris(e.target.value)}
                        placeholder={
                          newAppType === "native"
                            ? "net.ubuntusoftware.remysport:/oauth/callback\nhttp://127.0.0.1/callback"
                            : "/api/auth/callback/remy-id"
                        }
                      />
                      <p id="redirect-uris-hint" className="text-xs text-muted-foreground">
                        {newAppType === "native"
                          ? "One per line: the app's bundle id as the scheme (scheme:/path), and/or http://127.0.0.1/path (any port matches). Native apps show the consent screen (another app could claim the same scheme); change it later under Manage."
                          : "One per line. http://localhost only on a local Remy ID; native apps use http://127.0.0.1/path."}
                      </p>
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="logout-uris" className="text-sm font-medium">
                        Post-logout redirect URIs{" "}
                        <span className="font-normal text-muted-foreground">(optional)</span>
                      </label>
                      <textarea
                        id="logout-uris"
                        className={textareaClass}
                        value={newLogoutUris}
                        onChange={(e) => setNewLogoutUris(e.target.value)}
                        placeholder="Origin root URL ending with /"
                      />
                    </div>
                    <label className="flex cursor-pointer items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-primary"
                        checked={newStaffOnly}
                        onChange={(e) => setNewStaffOnly(e.target.checked)}
                      />
                      <span>
                        {CLIENT_ACCESS_LABEL.staff}{" "}
                        <span className="text-muted-foreground">
                          (allow only emails in ADMIN_EMAILS)
                        </span>
                      </span>
                    </label>
                  </>
                )}
                <FeedbackNotice feedback={feedback.at("register")} onDismiss={feedback.clear} />
                <div className="flex items-center gap-2">
                  <Button type="submit" disabled={creating}>
                    {creating ? "Creating..." : "Create client"}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={creating}
                    onClick={() => {
                      setShowCreate(false);
                      feedback.clear();
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            </Card>
          ) : feedback.at("register") || issuedSecret?.at === "register" ? (
            // The register outcome stays where the form was.
            <div className="space-y-3">
              <FeedbackNotice feedback={feedback.at("register")} onDismiss={feedback.clear} />
              {issuedSecret?.at === "register" ? (
                <SecretBox
                  clientId={issuedSecret.clientId}
                  secret={issuedSecret.secret}
                  onDismiss={() => setIssuedSecret(null)}
                  onCopyFail={() => feedback.error("register", COPY_FAILED)}
                />
              ) : null}
            </div>
          ) : null}

          {clients ? (
            <SummaryLine
              items={[
                {
                  value: list.length,
                  label: list.length === 1 ? "client registered" : "clients registered",
                },
                ...(disabledCount > 0
                  ? [{ value: disabledCount, label: CLIENT_STATUS_LABEL.disabled.toLowerCase() }]
                  : []),
              ]}
            />
          ) : (
            <SkeletonText className="w-40" />
          )}

          {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}
          <FeedbackNotice feedback={feedback.at("list")} onDismiss={feedback.clear} />

          {!clients ? (
            status === "loading" ? (
              <ListSkeleton rows={4} lines={3} label="Loading registered apps" />
            ) : null
          ) : list.length > 0 ? (
            <ListCard busy={refreshing}>
              {list.map((client) => {
                const at = `client:${client.clientId}`;
                const open = openIds.has(client.clientId);
                const panelId = `client-panel-${client.clientId}`;
                const isService = client.applicationType === "service";
                const showSnippet = snippetClientId === client.clientId;
                const isNative = client.applicationType === "native";
                const snippet = !showSnippet
                  ? ""
                  : isNative
                    ? buildNativeSnippet(client, origin)
                    : buildGenericOAuthSnippet(client.clientId, origin);
                // Access and consent policy words, only when they differ from the default.
                const tags = metaLine([
                  client.staffOnly && CLIENT_ACCESS_LABEL.staff,
                  client.skipConsent && !isService && FIRST_PARTY_LABEL,
                  client.testSignIn && TEST_SIGN_IN_LABEL,
                ]);
                const summary = clientSummary(client);
                const deleteBlocker = clientDeleteBlocker(client);
                return (
                  <li key={client.clientId}>
                    <button
                      type="button"
                      aria-expanded={open}
                      aria-controls={panelId}
                      onClick={() => setOpen(client.clientId, !open)}
                      className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p
                          className={cn(
                            "text-sm font-medium",
                            client.disabled && "text-muted-foreground",
                          )}
                        >
                          {client.name}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          <span className="font-mono break-all">{client.clientId}</span>
                          {" · "}
                          {CLIENT_TYPE_LABEL[client.applicationType]}
                          {" · "}
                          <span className={cn(client.disabled && "font-medium text-red-700")}>
                            {CLIENT_STATUS_LABEL[client.disabled ? "disabled" : "active"]}
                          </span>
                          {tags ? ` · ${tags}` : null}
                        </p>
                        {summary ? (
                          // Where it sends people (hosts / native redirect / service scopes):
                          // one line, cut with an ellipsis on narrow screens, full text in the DOM.
                          <p
                            className="truncate font-mono text-xs text-muted-foreground"
                            title={summary}
                          >
                            {summary}
                          </p>
                        ) : null}
                      </div>
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                        {open ? "Hide" : "Manage"}
                        <ChevronRight
                          className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")}
                          aria-hidden="true"
                        />
                      </span>
                    </button>

                    {open ? (
                      <div
                        id={panelId}
                        className="space-y-4 border-t border-border bg-muted/20 px-4 py-4"
                      >
                        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-[8rem_minmax(0,1fr)]">
                          {isService ? (
                            <>
                              <dt className="text-muted-foreground">Service scopes</dt>
                              <dd className="font-mono break-all">
                                {client.clientCredentialsScopes.join(" ") || "—"}
                              </dd>
                            </>
                          ) : (
                            <>
                              <dt className="text-muted-foreground">Redirect URIs</dt>
                              <dd className="font-mono break-all">
                                {client.redirectUris.join(", ") || "—"}
                              </dd>
                              <dt className="mt-1 text-muted-foreground sm:mt-0">Logout URIs</dt>
                              <dd className="font-mono break-all">
                                {client.postLogoutRedirectUris.join(", ") || "—"}
                              </dd>
                              <dt className="mt-1 text-muted-foreground sm:mt-0">Scopes</dt>
                              <dd className="font-mono break-all">
                                {client.scopes.join(" ") || "—"}
                              </dd>
                              <dt className="mt-1 text-muted-foreground sm:mt-0">Consent</dt>
                              <dd>{clientConsentText(client)}</dd>
                              <dt className="mt-1 text-muted-foreground sm:mt-0">
                                {TEST_SIGN_IN_LABEL}
                              </dt>
                              <dd>{clientTestSignInText(client)}</dd>
                              <dt className="mt-1 text-muted-foreground sm:mt-0">Events URL</dt>
                              <dd className="font-mono break-all">{client.eventsUri ?? "—"}</dd>
                            </>
                          )}
                        </dl>

                        {!isService && canWrite ? (
                          <EventsUriField
                            key={client.eventsUri ?? ""}
                            client={client}
                            onSaved={replaceClient}
                          />
                        ) : null}

                        <div className="flex flex-wrap items-start gap-2">
                          {!isService ? (
                            <Button
                              variant="outline"
                              size="sm"
                              aria-expanded={showSnippet}
                              onClick={() =>
                                setSnippetClientId(showSnippet ? null : client.clientId)
                              }
                            >
                              <Code className="h-3.5 w-3.5" aria-hidden="true" />
                              {showSnippet ? "Hide snippet" : "Setup snippet"}
                            </Button>
                          ) : null}
                          {!isService && canWrite ? (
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
                          {!isService && canWrite ? (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={busyId === `consent:${client.clientId}`}
                              onClick={() => void toggleConsent(client)}
                            >
                              {busyId === `consent:${client.clientId}`
                                ? "Saving..."
                                : client.skipConsent
                                  ? "Ask for consent"
                                  : "Skip consent"}
                            </Button>
                          ) : null}
                          {!isService && canWrite ? (
                            client.testSignIn ? (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busyId === `test:${client.clientId}`}
                                onClick={() => void setTestSignIn(client, false)}
                              >
                                {busyId === `test:${client.clientId}`
                                  ? "Saving..."
                                  : `Turn ${TEST_SIGN_IN_LABEL.toLowerCase()} off`}
                              </Button>
                            ) : (
                              <ConfirmAction
                                label={`Turn ${TEST_SIGN_IN_LABEL.toLowerCase()} on`}
                                question={`Let test identities sign in to ${client.name}?`}
                                effect={TEST_SIGN_IN_EFFECT}
                                confirmLabel="Turn on"
                                busyLabel="Saving..."
                                onConfirm={() => setTestSignIn(client, true)}
                              />
                            )
                          ) : null}
                          {client.applicationType !== "native" && canWrite ? (
                            <ConfirmAction
                              icon={KeyRound}
                              label={capabilityLabel("clients.rotate")}
                              question={`Rotate the secret for ${client.name}?`}
                              effect="The current secret stops working right away; the app needs the new one."
                              confirmLabel="Rotate"
                              busyLabel="Rotating..."
                              onConfirm={() => rotateSecret(client)}
                            />
                          ) : null}
                          {!canWrite ? null : client.disabled ? (
                            // Disabled: Enable (undo) and Delete (cleanup) side by side; Delete's
                            // typed confirm takes its own line below them.
                            <>
                              <Button
                                variant="outline"
                                size="sm"
                                className="sm:ml-auto"
                                disabled={busyId === `status:${client.clientId}`}
                                onClick={() => void setDisabled(client, false)}
                              >
                                {busyId === `status:${client.clientId}`
                                  ? "Saving..."
                                  : capabilityLabel("clients.enable")}
                              </Button>
                              {!canDelete ? null : deleteBlocker === null ? (
                                <ConfirmAction
                                  icon={Trash2}
                                  label={capabilityLabel("clients.delete")}
                                  question={`${capabilityLabel("clients.delete")} ${client.name}?`}
                                  effect={withCode(CLIENT_DELETE_EFFECT)}
                                  confirmText={client.clientId}
                                  busyLabel="Deleting..."
                                  onConfirm={() => removeClient(client)}
                                />
                              ) : (
                                <p className="basis-full text-xs text-muted-foreground sm:text-right">
                                  {withCode(deleteBlocker)}
                                </p>
                              )}
                            </>
                          ) : (
                            <div className="sm:ml-auto">
                              <ConfirmAction
                                align="end"
                                icon={Ban}
                                label={capabilityLabel("clients.disable")}
                                question={`${capabilityLabel("clients.disable")} ${client.name}?`}
                                effect="Nobody can sign in to it until it is enabled again. Once it is disabled you can delete it."
                                busyLabel="Saving..."
                                onConfirm={() => setDisabled(client, true)}
                              />
                            </div>
                          )}
                        </div>

                        <FeedbackNotice feedback={feedback.at(at)} onDismiss={feedback.clear} />

                        {issuedSecret?.at === "row" && issuedSecret.clientId === client.clientId ? (
                          <SecretBox
                            clientId={issuedSecret.clientId}
                            secret={issuedSecret.secret}
                            onDismiss={() => setIssuedSecret(null)}
                            onCopyFail={() => feedback.error(at, COPY_FAILED)}
                          />
                        ) : null}

                        {showSnippet ? (
                          <div className="space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs text-muted-foreground">
                                {isNative
                                  ? `What ${client.name} does to sign in (plans/native-apps.md)`
                                  : `Paste into src/auth.ts in ${client.name}`}
                              </span>
                              <CopyTextButton
                                text={snippet}
                                label="Copy snippet"
                                onFail={() => feedback.error(at, COPY_FAILED)}
                              />
                            </div>
                            <pre className="overflow-x-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed">
                              <code>{snippet}</code>
                            </pre>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ListCard>
          ) : (
            <EmptyState>
              No OAuth clients yet. Use {capabilityLabel("clients.register")} to add the first app.
            </EmptyState>
          )}
        </>
      )}
    </AdminLayout>
  );
}
