import { useRouter } from "@void/react";
import { Ban, ChevronRight, Code, KeyRound, Plus, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { routeUrl } from "void/routes";
import {
  EmptyState,
  ListCard,
  RefreshButton,
  SummaryLine,
  fieldClass,
  metaLine,
  plural,
  usePageRefresh,
  useWhen,
} from "../../components/AdminKit";
import { AdminLayout } from "../../components/AdminLayout";
import { ConfirmAction } from "../../components/ConfirmAction";
import { FeedbackNotice, InlineNotice, useFeedback } from "../../components/Notice";
import { Pager } from "../../components/Pager";
import { Button } from "../../components/ui/button";
import { Card } from "../../components/ui/card";
import type { OAuthClient, RegistrationCredential } from "../../contract/admin";
import {
  CLIENT_ACCESS_LABEL,
  CLIENT_DELETE_EFFECT,
  CLIENT_SAVE_OUTCOME_LABEL,
  CLIENT_STATUS_LABEL,
  CLIENT_TYPES,
  CLIENT_TYPE_HINT,
  CLIENT_TYPE_LABEL,
  DEFAULT_USER_SCOPES,
  FIRST_PARTY_EFFECT,
  FIRST_PARTY_LABEL,
  REGISTRATION_CREDENTIAL_EFFECT,
  REGISTRATION_CREDENTIAL_STATUS_LABEL,
  REGISTRATION_REVOKE_EFFECT,
  SKIP_CONSENT_LABEL,
  TEST_SIGN_IN_EFFECT,
  TEST_SIGN_IN_LABEL,
  adminArea,
  capability,
  capabilityLabel,
  clientConsentText,
  clientFirstPartyText,
  clientTestSignInText,
  clientDeleteBlocker,
  clientSummary,
} from "../../lib/admin/admin-catalog";
import type { ClientType } from "../../lib/admin/admin-catalog";
import { pagerQueries } from "../../lib/shared/paging";
import type { PageQuery } from "../../lib/shared/paging";
import { rpc } from "../../lib/shared/rpc-client";
import { rpcErrorMessage } from "../../lib/shared/rpc-errors";
import { cn } from "../../lib/shared/utils";
import { can } from "../../lib/auth/viewer";
import type { Props } from "./clients.server";

const AREA = adminArea("clients");

/** Another page of the list (src/lib/paging.ts). */
function clientsPageHref(page: PageQuery | null) {
  return page && routeUrl("/admin/clients", { query: { ...page } });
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
          scopes: [${DEFAULT_USER_SCOPES.map((scope) => `"${scope}"`).join(", ")}],
          pkce: true,
        },
      ],
    }),
  ],
}));`;
}

/**
 * What a native app (Capacitor, iOS, Android) needs: RFC 8252 public client, PKCE S256, system browser,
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
//    Discard it unless its state matches the one this app sent.

// 3. Exchange the code (form body, no client_secret):
POST ${issuer}/oauth2/token
    grant_type=authorization_code&code=<code>&redirect_uri=<redirect_uri>
    &client_id=${client.clientId}&code_verifier=<code_verifier>

// 4. Store refresh_token in the OS keychain, never in localStorage. It rotates: keep the new one each time.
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
            This secret is shown only once. Store it now in your secrets store or as a Worker
            secret.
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

const COPY_FAILED =
  "We couldn't copy it to the clipboard. Please select the text and copy it yourself.";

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
      setError(rpcErrorMessage(error_, "We couldn't save the events URL. Please try again."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(e) => void save(e)} className="flex flex-col gap-1.5">
      <label htmlFor={inputId} className="text-xs font-medium">
        Events URL{" "}
        <span className="font-normal text-muted-foreground">
          (optional: where Remy ID notifies the app when someone who has used it is disabled,
          enabled again or deleted)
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
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
      {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
    </form>
  );
}

/**
 * Registration credentials (plans/product.md stage 7): what an app's setup script sends on
 * POST /api/clients instead of Remy ID's master secret, good for one client id. Issued here, shown
 * once, revoked here; the CLI pages through every one.
 */
function CredentialsSection({
  credentials,
  more,
  loadError,
  canWrite,
  onChanged,
}: {
  credentials: ReadonlyArray<RegistrationCredential> | null;
  more: boolean;
  loadError: string | null;
  canWrite: boolean;
  onChanged: () => Promise<void>;
}) {
  const when = useWhen();
  const feedback = useFeedback();
  const [showIssue, setShowIssue] = useState(false);
  const [clientId, setClientId] = useState("");
  const [label, setLabel] = useState("");
  const [issuing, setIssuing] = useState(false);
  const [issued, setIssued] = useState<{ clientId: string; token: string } | null>(null);

  async function issue(e: FormEvent) {
    e.preventDefault();
    setIssuing(true);
    feedback.clear();
    try {
      const data = await rpc.clients.credentials.issue({
        clientId: clientId.trim(),
        label: label.trim() || undefined,
      });
      setIssued({ clientId: data.credential.clientId, token: data.token });
      setClientId("");
      setLabel("");
      setShowIssue(false);
      feedback.success(
        "credentials",
        `Issued ${data.credential.id} for ${data.credential.clientId}. Copy it now: it won't be shown again.`,
      );
      await onChanged();
    } catch (error_) {
      feedback.error("credentials", rpcErrorMessage(error_));
    } finally {
      setIssuing(false);
    }
  }

  async function revoke(credential: RegistrationCredential) {
    try {
      const data = await rpc.clients.credentials.revoke({ credentialId: credential.id });
      if (issued?.clientId === data.clientId) {
        setIssued(null);
      }
      feedback.success("credentials", `Revoked ${data.id} for ${data.clientId}.`);
      await onChanged();
    } catch (error_) {
      feedback.error("credentials", rpcErrorMessage(error_));
    }
  }

  const list = credentials ?? [];
  return (
    <section aria-labelledby="credentials-heading" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h2 id="credentials-heading" className="text-base font-semibold tracking-tight">
            {capabilityLabel("clients.credentials.list")}
          </h2>
          <p className="text-xs text-muted-foreground">{REGISTRATION_CREDENTIAL_EFFECT}</p>
        </div>
        {canWrite ? (
          <Button
            size="sm"
            variant="outline"
            aria-expanded={showIssue}
            onClick={() => setShowIssue((v) => !v)}
          >
            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
            {capabilityLabel("clients.credentials.issue")}
          </Button>
        ) : null}
      </div>
      {showIssue && canWrite ? (
        <Card className="p-4">
          <form onSubmit={(e) => void issue(e)} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="credential-client-id" className="text-sm font-medium">
                  Client ID
                </label>
                <input
                  id="credential-client-id"
                  className={cn(fieldClass, "font-mono")}
                  required
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder="remy-notes"
                  aria-describedby="credential-client-id-hint"
                />
                <p id="credential-client-id-hint" className="text-xs text-muted-foreground">
                  The one OAuth client it may register or update. It doesn&apos;t need to be
                  registered yet.
                </p>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="credential-label" className="text-sm font-medium">
                  Note <span className="font-normal text-muted-foreground">(optional)</span>
                </label>
                <input
                  id="credential-label"
                  className={fieldClass}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="Remy Notes setup script"
                />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button type="submit" disabled={issuing}>
                {issuing ? "Issuing…" : "Issue credential"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={issuing}
                onClick={() => setShowIssue(false)}
              >
                Cancel
              </Button>
            </div>
          </form>
        </Card>
      ) : null}
      <FeedbackNotice feedback={feedback.at("credentials")} onDismiss={feedback.clear} />
      {issued ? (
        <div
          role="status"
          className="space-y-2 rounded-md border border-amber-200 bg-amber-50/60 p-3"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-sm font-medium break-all">
                Registration credential for {issued.clientId}
              </p>
              <p className="text-xs text-muted-foreground">
                This credential is shown only once. Give it to the app&apos;s setup script now,
                through its secrets store.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setIssued(null)}
              aria-label="Dismiss credential"
              className="-mr-1 shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <code className="min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 py-1.5 font-mono text-xs break-all">
              {issued.token}
            </code>
            <CopyTextButton
              text={issued.token}
              onFail={() => feedback.error("credentials", COPY_FAILED)}
            />
          </div>
        </div>
      ) : null}
      {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}
      {!credentials ? null : list.length > 0 ? (
        <ListCard busy={false}>
          {list.map((credential) => (
            <li key={credential.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p
                  className={cn(
                    "font-medium",
                    credential.status === "revoked" && "text-muted-foreground",
                  )}
                >
                  <span className="font-mono">{credential.clientId}</span>
                  {credential.label ? ` · ${credential.label}` : null}
                </p>
                <p className="text-xs text-muted-foreground">
                  {metaLine([
                    credential.id,
                    REGISTRATION_CREDENTIAL_STATUS_LABEL[credential.status],
                    `issued ${when(credential.createdAt)}${credential.createdBy ? ` by ${credential.createdBy}` : ""}`,
                    `last used ${when(credential.lastUsedAt)}`,
                    credential.revokedAt
                      ? `revoked ${when(credential.revokedAt)}${credential.revokedBy ? ` by ${credential.revokedBy}` : ""}`
                      : null,
                  ])}
                </p>
              </div>
              {canWrite && credential.status === "active" ? (
                <ConfirmAction
                  align="end"
                  icon={Ban}
                  label={capabilityLabel("clients.credentials.revoke")}
                  question={`Revoke ${credential.id} for ${credential.clientId}?`}
                  effect={REGISTRATION_REVOKE_EFFECT}
                  confirmLabel="Revoke credential"
                  busyLabel="Revoking…"
                  onConfirm={() => revoke(credential)}
                />
              ) : null}
            </li>
          ))}
        </ListCard>
      ) : (
        <EmptyState>No registration credentials have been issued yet.</EmptyState>
      )}
      {more ? (
        <p className="text-xs text-muted-foreground">
          These are the newest. Run{" "}
          <code className="font-mono text-foreground">
            {capability("clients.credentials.list").cli} --all
          </code>{" "}
          to see every credential.
        </p>
      ) : null}
    </section>
  );
}

export default function AdminClientsPage({
  viewer,
  paging,
  clients,
  nextCursor,
  summary,
  loadError,
  credentials,
  moreCredentials,
  credentialsError,
}: Props) {
  const { refreshing, refresh, reload } = usePageRefresh();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(new Set());
  const [snippetClientId, setSnippetClientId] = useState<string | null>(null);
  const [issuedSecret, setIssuedSecret] = useState<IssuedSecret | null>(null);
  const feedback = useFeedback();
  // Actions show only for a viewer who may take them; the server still decides every call.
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
  const [newFirstParty, setNewFirstParty] = useState(false);
  const [creating, setCreating] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  // The router's URL: the same on the server and in the browser.
  const origin = useRouter().url.origin;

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

  async function setDisabled(client: OAuthClient, disabled: boolean) {
    const at = `client:${client.clientId}`;
    setBusyId(`status:${client.clientId}`);
    try {
      const data = await rpc.clients.update({ clientId: client.clientId, disabled });
      await reload();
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
      await reload();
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
      await reload();
      feedback.success(
        at,
        `Updated ${data.client.name}. Consent: ${clientConsentText(data.client)}.`,
      );
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    } finally {
      setBusyId(null);
    }
  }

  /** First party on or off: whether the app gets the staff claim (plans/product.md stage 7). */
  async function setFirstParty(client: OAuthClient, firstParty: boolean) {
    const at = `client:${client.clientId}`;
    setBusyId(`first-party:${client.clientId}`);
    try {
      const data = await rpc.clients.update({ clientId: client.clientId, firstParty });
      await reload();
      feedback.success(
        at,
        `${data.client.name} is ${data.client.firstParty ? "now" : "no longer"} marked as first party.`,
      );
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
      await reload();
      feedback.success(
        at,
        `Turned ${TEST_SIGN_IN_LABEL.toLowerCase()} ${data.client.testSignIn ? "on" : "off"} for ${data.client.name}.`,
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
      await reload();
      if (data.clientSecret) {
        setIssuedSecret({ clientId: client.clientId, secret: data.clientSecret, at: "row" });
      }
      feedback.success(
        at,
        `Rotated the client secret for ${client.name}. Copy the new secret now: it won't be shown again.`,
      );
    } catch (error_) {
      feedback.error(at, rpcErrorMessage(error_));
    }
  }

  /** Delete (disabled clients only, D12): the row goes away and the outcome shows above the list. */
  async function removeClient(client: OAuthClient) {
    try {
      const data = await rpc.clients.delete({ clientId: client.clientId });
      await reload();
      setOpen(client.clientId, false);
      if (snippetClientId === client.clientId) {
        setSnippetClientId(null);
      }
      if (issuedSecret?.clientId === client.clientId) {
        setIssuedSecret(null);
      }
      feedback.success(
        "list",
        `Deleted ${data.name} (${data.clientId}). Removed ${plural(data.accessTokens, "access token")}, ${plural(data.refreshTokens, "refresh token")} and ${plural(data.consents, "consent")}.`,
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
    setNewFirstParty(false);
  }

  async function createClient(e: FormEvent) {
    e.preventDefault();
    const redirectUris = splitList(newRedirectUris, /\n|,/);
    const postLogoutRedirectUris = splitList(newLogoutUris, /\n|,/);
    const clientCredentialsScopes = splitList(newM2mScopes, /[\s,]+/);

    if (!newName.trim()) {
      feedback.error("register", "Please enter the app name.");
      return;
    }
    // Register creates; an existing client is changed with its row buttons (same rule as the CLI).
    // Asked by id: the list is paged, so the client may be on another page.
    const wantedId = newClientId.trim();
    const existing = wantedId
      ? await rpc.clients.list({ clientId: wantedId }).catch(() => null)
      : null;
    if (existing && existing.items.length > 0) {
      feedback.error(
        "register",
        `An OAuth client with the ID ${wantedId} already exists. To change it, open Manage on its row, or run \`${capability("clients.update").cli} ${wantedId}\`.`,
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
              firstParty: newFirstParty,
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
        `${CLIENT_SAVE_OUTCOME_LABEL[data.outcome]} the OAuth client ${data.clientId}.${newAppType === "service" ? "" : " Its setup snippet is open in its row below."}`,
      );
      await reload();
    } catch (error_) {
      feedback.error("register", rpcErrorMessage(error_));
    } finally {
      setCreating(false);
    }
  }

  const list = clients ?? [];
  const registered = summary?.registered ?? list.length;
  const disabledCount = summary?.disabled ?? list.filter((c) => c.disabled).length;
  const pages = pagerQueries(paging, nextCursor);

  return (
    <AdminLayout
      current={AREA.page}
      title={AREA.title}
      description={AREA.description}
      actions={
        <>
          {canWrite ? (
            <Button
              size="sm"
              aria-expanded={showCreate}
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
          <RefreshButton onRefresh={refresh} refreshing={refreshing} />
        </>
      }
    >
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
                  placeholder={newAppType === "service" ? "Workforce Sync Worker" : "Remy Social"}
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="client-id" className="text-sm font-medium">
                  Client ID <span className="font-normal text-muted-foreground">(optional)</span>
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
                  Separate scopes with commas or spaces. Wildcards and the openid, profile and email
                  scopes aren&apos;t allowed.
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
                        ? "com.example.app:/oauth/callback\nhttp://127.0.0.1/callback"
                        : "/api/auth/callback/remy-id"
                    }
                  />
                  <p id="redirect-uris-hint" className="text-xs text-muted-foreground">
                    {newAppType === "native"
                      ? "Enter one per line: a URI with the app's bundle ID as its scheme (scheme:/path), http://127.0.0.1/path (any port matches), or both. Native apps show the consent screen, because another app could claim the same scheme. You can change this later under Manage."
                      : "Enter one per line. http://localhost is accepted only on a local Remy ID; native apps use http://127.0.0.1/path."}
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
                    placeholder="The app's root URL, ending in /"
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
                      (only people whose email is in ADMIN_EMAILS can sign in)
                    </span>
                  </span>
                </label>
                <label className="flex cursor-pointer items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 accent-primary"
                    checked={newFirstParty}
                    onChange={(e) => setNewFirstParty(e.target.checked)}
                  />
                  <span>
                    {FIRST_PARTY_LABEL}{" "}
                    <span className="text-muted-foreground">({FIRST_PARTY_EFFECT})</span>
                  </span>
                </label>
              </>
            )}
            <FeedbackNotice feedback={feedback.at("register")} onDismiss={feedback.clear} />
            <div className="flex items-center gap-2">
              <Button type="submit" disabled={creating}>
                {creating ? "Creating…" : "Create client"}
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
              value: registered,
              label: registered === 1 ? "client registered" : "clients registered",
            },
            ...(disabledCount > 0
              ? [{ value: disabledCount, label: CLIENT_STATUS_LABEL.disabled.toLowerCase() }]
              : []),
          ]}
        />
      ) : null}

      {loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null}
      <FeedbackNotice feedback={feedback.at("list")} onDismiss={feedback.clear} />

      {!clients ? null : list.length > 0 ? (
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
              client.firstParty && FIRST_PARTY_LABEL,
              client.skipConsent && !isService && SKIP_CONSENT_LABEL,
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
                          <dt className="mt-1 text-muted-foreground sm:mt-0">Post-logout URIs</dt>
                          <dd className="font-mono break-all">
                            {client.postLogoutRedirectUris.join(", ") || "—"}
                          </dd>
                          <dt className="mt-1 text-muted-foreground sm:mt-0">Scopes</dt>
                          <dd className="font-mono break-all">{client.scopes.join(" ") || "—"}</dd>
                          <dt className="mt-1 text-muted-foreground sm:mt-0">Consent</dt>
                          <dd>{clientConsentText(client)}</dd>
                          <dt className="mt-1 text-muted-foreground sm:mt-0">
                            {TEST_SIGN_IN_LABEL}
                          </dt>
                          <dd>{clientTestSignInText(client)}</dd>
                          <dt className="mt-1 text-muted-foreground sm:mt-0">
                            {FIRST_PARTY_LABEL}
                          </dt>
                          <dd>{clientFirstPartyText(client)}</dd>
                          <dt className="mt-1 text-muted-foreground sm:mt-0">Events URL</dt>
                          <dd className="font-mono break-all">{client.eventsUri ?? "—"}</dd>
                        </>
                      )}
                    </dl>

                    {!isService && canWrite ? (
                      <EventsUriField
                        key={client.eventsUri ?? ""}
                        client={client}
                        onSaved={() => void reload()}
                      />
                    ) : null}

                    <div className="flex flex-wrap items-start gap-2">
                      {!isService ? (
                        <Button
                          variant="outline"
                          size="sm"
                          aria-expanded={showSnippet}
                          onClick={() => setSnippetClientId(showSnippet ? null : client.clientId)}
                        >
                          <Code className="h-3.5 w-3.5" aria-hidden="true" />
                          {showSnippet ? "Hide setup snippet" : "Show setup snippet"}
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
                            ? "Saving…"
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
                            ? "Saving…"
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
                              ? "Saving…"
                              : `Turn ${TEST_SIGN_IN_LABEL.toLowerCase()} off`}
                          </Button>
                        ) : (
                          <ConfirmAction
                            label={`Turn ${TEST_SIGN_IN_LABEL.toLowerCase()} on`}
                            question={`Allow test identities to sign in to ${client.name}?`}
                            effect={TEST_SIGN_IN_EFFECT}
                            confirmLabel="Turn on"
                            busyLabel="Saving…"
                            onConfirm={() => setTestSignIn(client, true)}
                          />
                        )
                      ) : null}
                      {!isService && canWrite ? (
                        client.firstParty ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busyId === `first-party:${client.clientId}`}
                            onClick={() => void setFirstParty(client, false)}
                          >
                            {busyId === `first-party:${client.clientId}`
                              ? "Saving…"
                              : capabilityLabel("clients.not-first-party")}
                          </Button>
                        ) : (
                          <ConfirmAction
                            label={capabilityLabel("clients.first-party")}
                            question={`Mark ${client.name} as first party?`}
                            effect={FIRST_PARTY_EFFECT}
                            confirmLabel="Mark as first party"
                            busyLabel="Saving…"
                            onConfirm={() => setFirstParty(client, true)}
                          />
                        )
                      ) : null}
                      {client.applicationType !== "native" && canWrite ? (
                        <ConfirmAction
                          icon={KeyRound}
                          label={capabilityLabel("clients.rotate")}
                          question={`Rotate the client secret for ${client.name}?`}
                          effect="The current secret stops working immediately. The app needs the new secret to keep signing people in."
                          confirmLabel="Rotate secret"
                          busyLabel="Rotating…"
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
                              ? "Enabling…"
                              : capabilityLabel("clients.enable")}
                          </Button>
                          {!canDelete ? null : deleteBlocker === null ? (
                            <ConfirmAction
                              icon={Trash2}
                              label={capabilityLabel("clients.delete")}
                              question={`${capabilityLabel("clients.delete")} ${client.name}?`}
                              effect={withCode(CLIENT_DELETE_EFFECT)}
                              confirmText={client.clientId}
                              busyLabel="Deleting…"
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
                            effect="No one can sign in to this app until it is enabled again. Once it is disabled, it can be deleted."
                            busyLabel="Disabling…"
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
                              ? `The sign-in steps for ${client.name} (full guide: plans/native-apps.md)`
                              : `Paste this into src/auth.ts in ${client.name}.`}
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
          No OAuth clients are registered yet. Choose {capabilityLabel("clients.register")} to add
          the first app.
        </EmptyState>
      )}
      <Pager
        label="Client pages"
        backHref={clientsPageHref(pages.back)}
        nextHref={clientsPageHref(pages.next)}
      />
      <CredentialsSection
        credentials={credentials}
        more={moreCredentials}
        loadError={credentialsError}
        canWrite={canWrite}
        onChanged={reload}
      />
    </AdminLayout>
  );
}
