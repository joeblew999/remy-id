import { useRouter } from "@void/react";
import { ArrowUpRight, Download, Link as LinkIcon, Trash2, Unlink } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Badge } from "../components/ui/badge";
import { Button, buttonVariants } from "../components/ui/button";
import { ConfirmAction } from "../components/ConfirmAction";
import { EmailChangeButton, EmailChangeForm } from "../components/EmailChange";
import { LanguagePicker } from "../components/LanguagePicker";
import { FeedbackNotice, InlineNotice, useFeedback } from "../components/Notice";
import { Passkeys } from "../components/Passkeys";
import { Card } from "../components/ui/card";
import { DISPLAY_NAME_MAX } from "../lib/auth/sign-in-method-types";
import type {
  AccountSession,
  SignInEvent,
  SignInMethodItem,
  SignInMethodList,
} from "../contract/account";
import type { UserDeleteResult } from "../contract/identity";
import { HISTORY_MORE_PAGE } from "../lib/account/account-data-types";
import { authClient } from "../lib/auth/auth-client";
import { deviceParts } from "../lib/auth/device";
import {
  around,
  formatCount,
  formatDateTime,
  formatSince,
  intlLocale,
  m,
  pageLocale,
  serverOr,
} from "../lib/shared/i18n";
import type { Locale } from "../lib/shared/locale";
import { useHydrated, usePageTime } from "../lib/shared/page-time";
import type { TimeValue } from "../lib/shared/page-time";
import { countryName, placeLabel } from "../lib/shared/place";
import { rpc } from "../lib/shared/rpc-client";
import { rpcErrorMessage } from "../lib/shared/rpc-errors";
import {
  LINK_CONFLICT_CODE,
  METHODS_ANCHOR,
  isConnectableProvider,
  isMaskedEmail,
} from "../lib/auth/sign-in-method-types";
import type { ConnectableProvider } from "../lib/auth/sign-in-method-types";
import { can } from "../lib/auth/viewer";
import type { Props } from "./account.server";

/** An oRPC failure in words: the server's own on an English page, the page's language otherwise. */
function failure(error: unknown, translated: string): string {
  return serverOr(rpcErrorMessage(error, ""), translated);
}

/** "Chrome on macOS" in the page's language; the browser and system names stay as they are. */
function deviceText(userAgent: string | null): string {
  const { browser, system } = deviceParts(userAgent);
  if (browser && system) {
    return m.device_on_os({ browser, os: system });
  }
  return browser ?? system ?? m.device_unknown();
}

/** Where a session started, with the country in the page's language; null when unknown. */
function placeText(session: AccountSession): string | null {
  return placeLabel(session.place, intlLocale(pageLocale()), m.tor_network());
}

/** How a sign-in in the history ended, in the page's language. */
function outcomeText(event: SignInEvent): string {
  switch (event.outcome) {
    case "success":
      return m.history_signed_in();
    case "refused":
      return m.history_refused();
    default:
      return m.history_failed();
  }
}

/** How a sign-in was made: an email code, Google, Apple or a passkey; null when the row doesn't say. */
function signInMethodText(event: SignInEvent): string | null {
  if (event.method === "email-otp") {
    return m.methods_email_code();
  }
  if (event.method === "passkey") {
    return m.passkeys_method();
  }
  return event.method ? providerName(event.method) : null;
}

/** The export's file name: "remy-id-data-2026-12-24.json". */
function exportFileName(exportedAt: number): string {
  return `remy-id-data-${new Date(exportedAt).toISOString().slice(0, 10)}.json`;
}

/** Saves `data` as a JSON file through the browser's own download. */
function saveJson(data: unknown, fileName: string): void {
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  // After the click has started the download.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** "5 minutes ago" for a time in ms (formatSince), the date for anything else. */
function sinceText(value: TimeValue): string {
  return typeof value === "number" ? formatSince(value) : formatDateTime(value);
}

/** The account's language, saved through oRPC (the `locale` claim apps get). */
async function saveLocale(locale: Locale): Promise<void> {
  await rpc.account.setLocale({ locale });
}

/** Muted "a · b · c" line that skips empty parts. */
function metaLine(parts: Array<string | null | undefined | false>): string {
  return parts.filter(Boolean).join(" · ");
}

/** Google and Apple keep their names in every language. */
const PROVIDER_NAMES: Record<ConnectableProvider, string> = { google: "Google", apple: "Apple" };

function providerName(provider: string): string {
  return isConnectableProvider(provider) ? PROVIDER_NAMES[provider] : provider;
}

/** "Google", "Apple" or "Apple · Hide My Email" in the page's language. */
function methodLabel(method: SignInMethodItem): string {
  return method.relayAddress ? m.methods_hide_my_email() : providerName(method.provider);
}

/** Why email codes are no way in, in the page's language; null when they are. */
function codesProblem(codes: SignInMethodList["emailCodes"]): string | null {
  if (codes.usable) {
    return null;
  }
  switch (codes.reason) {
    case "off":
      return m.methods_codes_off();
    case "relay_forwarding_off":
      return m.methods_codes_relay_off();
    default:
      return m.methods_codes_relay_unlinked();
  }
}

/** Why a method can't be disconnected, in the page's language. */
function blockedText(method: SignInMethodItem): string {
  return method.blockedReason === "relay_needs_apple"
    ? m.methods_relay_needs_apple()
    : m.methods_last_way_in();
}

/** The "Used Remy before with another sign-in?" hint shows once per person. */
const HINT_KEY = "remy-id.connect-hint-dismissed";

function hintDismissed(userId: string): boolean {
  try {
    return window.localStorage.getItem(HINT_KEY)?.split(",").includes(userId) ?? false;
  } catch {
    return false;
  }
}

function dismissHint(userId: string): void {
  try {
    const seen = window.localStorage.getItem(HINT_KEY)?.split(",") ?? [];
    window.localStorage.setItem(HINT_KEY, [...seen, userId].slice(-20).join(","));
  } catch {
    // Private mode: the hint shows again next time, nothing worse.
  }
}

/**
 * What a provider round trip came back with (/account?connected=… or ?link=…&error=…), as the
 * methods section's feedback; the query is then dropped so a reload doesn't repeat it.
 */
function linkOutcome(): { tone: "success" | "error"; text: string } | null {
  const params = new URLSearchParams(window.location.search);
  const connected = params.get("connected");
  const link = params.get("link");
  if (!connected && !link) {
    return null;
  }
  window.history.replaceState(null, "", `${window.location.pathname}#${METHODS_ANCHOR}`);
  if (connected) {
    return { tone: "success", text: m.methods_connected({ provider: providerName(connected) }) };
  }
  const provider = providerName(link ?? "");
  const description = params.get("error_description") ?? "";
  if (params.get("error") === LINK_CONFLICT_CODE && isMaskedEmail(description)) {
    return { tone: "error", text: m.methods_link_conflict({ provider, email: description }) };
  }
  return { tone: "error", text: m.methods_connect_failed({ provider }) };
}

function Section({
  id,
  title,
  hint,
  action,
  children,
}: {
  id?: string;
  title: string;
  hint?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="flex scroll-mt-6 flex-col gap-3" aria-label={title}>
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold tracking-tight">{title}</h2>
          {hint ? <p className="text-sm text-muted-foreground">{hint}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

/** One row in a bordered list: text on the left, an optional action on the right. */
function Row({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 space-y-0.5">{children}</div>
      {action}
    </li>
  );
}

export default function AccountPage({
  viewer,
  apps,
  grants,
  sessions,
  methods,
  passkeys,
  signIns,
  loadError: loadProblem,
}: Props) {
  const router = useRouter();
  const user = viewer.user;
  const isAdmin = viewer.isAdmin;
  const [nameDraft, setNameDraft] = useState(user?.name ?? "");
  const [savingName, setSavingName] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [deleted, setDeleted] = useState<UserDeleteResult | null>(null);
  const [connecting, setConnecting] = useState<ConnectableProvider | null>(null);
  const [hintClosed, setHintClosed] = useState(false);
  const [changingEmail, setChangingEmail] = useState(false);
  // The sign-in history: the loader's first page, then what each "Show more" added to that page.
  // A reload of the page's data (a new first page) starts it again.
  const [more, setMore] = useState<{
    after: Props["signIns"];
    items: Array<SignInEvent>;
    nextCursor: string | null;
  } | null>(null);
  const shownMore = more?.after === signIns ? more : null;
  const history = shownMore
    ? {
        ...signIns,
        items: [...signIns.items, ...shownMore.items],
        nextCursor: shownMore.nextCursor,
      }
    : signIns;
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [exporting, setExporting] = useState(false);
  const feedback = useFeedback();
  // Changes show only for a viewer who may make them (every session may); the server decides.
  const canWrite = can(viewer, "account:write");
  // Times as the server rendered them until the page is live, then local (src/lib/page-time.ts).
  const dateTime = usePageTime(formatDateTime);
  const since = usePageTime(sinceText);
  // Load failures show under the header; each action's outcome shows in its own section.
  const loadError = loadProblem === "partial" ? m.account_partial_load_failed() : null;

  // The "used Remy before?" hint, once per person: remembered in this browser's localStorage, so it
  // is read once the page is live (the server and the first render leave it out).
  const hydrated = useHydrated();
  const showHint =
    hydrated &&
    !hintClosed &&
    Boolean(user && methods?.newIdentity && methods.connectable.length > 0) &&
    !hintDismissed(user?.id ?? "");

  // Once, in the browser: what a provider round trip came back with (?connected=… / ?link=…), and
  // back at /account#methods, that section.
  useEffect(() => {
    if (!user) {
      return;
    }
    const outcome = linkOutcome();
    if (outcome) {
      feedback.show("methods", outcome.tone, outcome.text);
    }
    if (window.location.hash === `#${METHODS_ANCHOR}`) {
      document.getElementById(METHODS_ANCHOR)?.scrollIntoView();
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once, on load (feedback is per render)
  }, []);

  /** The page's data again from its loader (Void's router.refresh), after a change. */
  async function reload(): Promise<void> {
    router.flushAll();
    await router.refresh();
  }

  async function reloadMethods() {
    await reload();
  }

  async function connectMethod(provider: ConnectableProvider) {
    setConnecting(provider);
    feedback.clear();
    try {
      const { url } = await rpc.account.methods.connect({ provider });
      window.location.assign(url);
    } catch (error_) {
      setConnecting(null);
      feedback.error(
        "methods",
        failure(error_, m.methods_connect_failed({ provider: providerName(provider) })),
      );
    }
  }

  async function disconnectMethod(method: SignInMethodItem) {
    feedback.clear();
    try {
      await rpc.account.methods.disconnect({ methodId: method.id });
      await reloadMethods();
      feedback.success("methods", m.methods_disconnected({ provider: methodLabel(method) }));
    } catch (error_) {
      await reloadMethods();
      feedback.error("methods", failure(error_, m.methods_disconnect_failed()));
    }
  }

  async function switchAddress(method: SignInMethodItem) {
    feedback.clear();
    try {
      const done = await rpc.account.email.use({ methodId: method.id });
      await reloadMethods();
      feedback.success("methods", m.methods_address_used({ email: done.email }));
    } catch (error_) {
      await reloadMethods();
      feedback.error("methods", failure(error_, m.methods_address_failed()));
    }
  }

  async function emailChanged(email: string) {
    setChangingEmail(false);
    await reloadMethods();
    feedback.success("methods", m.email_change_done({ email }));
  }

  async function saveName(e: FormEvent) {
    e.preventDefault();
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      feedback.error("profile", m.name_empty());
      return;
    }
    setSavingName(true);
    feedback.clear();
    try {
      const saved = await rpc.account.profile.update({ name: trimmed });
      setNameDraft(saved.name);
      await reload();
      feedback.success("profile", m.name_saved());
    } catch (error_) {
      feedback.error("profile", failure(error_, m.name_save_failed()));
    } finally {
      setSavingName(false);
    }
  }

  async function revokeGrant(clientId: string, name: string) {
    setRevokingId(`grant:${clientId}`);
    feedback.clear();
    try {
      await rpc.account.grants.revoke({ clientId });
      await reload();
      feedback.success("grants", m.access_revoked({ name }));
    } catch (error_) {
      feedback.error("grants", failure(error_, m.revoke_failed()));
    } finally {
      setRevokingId(null);
    }
  }

  async function revokeSession(id: string) {
    setRevokingId(id);
    feedback.clear();
    try {
      await rpc.account.sessions.revoke({ sessionId: id });
      await reload();
      feedback.success("sessions", m.session_revoked());
    } catch (error_) {
      feedback.error("sessions", failure(error_, m.session_revoke_failed()));
    } finally {
      setRevokingId(null);
    }
  }

  async function revokeOthers() {
    setRevokingId("others");
    feedback.clear();
    try {
      await rpc.account.sessions.revokeOthers({});
      await reload();
      feedback.success("sessions", m.signed_out_others());
    } catch (error_) {
      feedback.error("sessions", failure(error_, m.sign_out_others_failed()));
    } finally {
      setRevokingId(null);
    }
  }

  async function moreHistory() {
    if (!history.nextCursor) {
      return;
    }
    setLoadingHistory(true);
    feedback.clear();
    try {
      const next = await rpc.account.signIns.list({
        cursor: history.nextCursor,
        limit: HISTORY_MORE_PAGE,
      });
      setMore({
        after: signIns,
        items: [...(shownMore?.items ?? []), ...next.items],
        nextCursor: next.nextCursor,
      });
    } catch (error_) {
      feedback.error("history", failure(error_, m.history_load_failed()));
    } finally {
      setLoadingHistory(false);
    }
  }

  async function downloadData() {
    setExporting(true);
    feedback.clear();
    try {
      const data = await rpc.account.export({});
      saveJson(data, exportFileName(data.exportedAt));
    } catch (error_) {
      feedback.error("export", failure(error_, m.export_failed()));
    } finally {
      setExporting(false);
    }
  }

  async function deleteAccount(email: string) {
    feedback.clear();
    try {
      setDeleted(await rpc.account.delete({ confirm: email }));
    } catch (error_) {
      feedback.error("delete", failure(error_, m.delete_failed()));
    }
  }

  async function signOut() {
    setSigningOut(true);
    await authClient.signOut();
    window.location.assign("/sign-in");
  }

  const banners = loadError ? <InlineNotice tone="error">{loadError}</InlineNotice> : null;

  if (deleted) {
    // The session went with the identity: nothing else on this page applies any more.
    const told = deleted.notified.map((app) => app.name);
    const apps = new Intl.ListFormat(intlLocale(), { type: "conjunction" }).format(told);
    return (
      <div className="mx-auto flex w-full max-w-md flex-col gap-6 sm:mt-4">
        <header className="flex flex-col gap-1.5">
          <h1 className="text-2xl font-semibold tracking-tight">{m.deleted_title()}</h1>
          <p className="text-sm text-muted-foreground">
            {[
              m.deleted_body({ email: deleted.email }),
              told.length > 0 ? m.deleted_apps_told({ apps }) : null,
              m.deleted_new_account(),
            ]
              .filter(Boolean)
              .join(" ")}
          </p>
        </header>
        <div>
          <a href="/sign-in" className={buttonVariants({ variant: "outline" })}>
            {m.back_to_sign_in()}
          </a>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="mx-auto flex w-full max-w-md flex-col gap-6 sm:mt-4">
        <header className="flex flex-col gap-1.5">
          <h1 className="text-2xl font-semibold tracking-tight">{m.not_signed_in()}</h1>
          <p className="text-sm text-muted-foreground">{m.not_signed_in_hint()}</p>
        </header>
        {banners}
        <div>
          <a href="/sign-in" className={buttonVariants({ size: "lg" })}>
            {m.sign_in()}
          </a>
        </div>
      </div>
    );
  }

  const displayName = user.name?.trim() || null;
  const initial = (displayName?.[0] ?? user.email[0] ?? "R").toUpperCase();
  // The server lists this device first, then the most recently active.
  const otherSessionsCount = sessions.filter((s) => !s.current).length;

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-10">
      <div className="flex flex-col gap-4">
        <header className="flex items-center gap-4">
          <div
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-muted text-base font-medium text-foreground"
            aria-hidden="true"
          >
            {initial}
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-xl font-semibold tracking-tight break-all">
              {displayName ?? user.email}
            </h1>
            <p className="text-sm text-muted-foreground">
              {metaLine([
                displayName ? user.email : null,
                user.emailVerified && m.verified_email(),
                isAdmin && m.role_staff(),
              ])}
            </p>
          </div>
          <Button variant="outline" size="sm" disabled={signingOut} onClick={() => void signOut()}>
            {signingOut ? m.signing_out() : m.sign_out()}
          </Button>
        </header>
        {banners}
      </div>

      <Section title={m.profile()} hint={m.profile_hint()}>
        <form onSubmit={(e) => void saveName(e)} className="flex items-end gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <label htmlFor="display-name" className="text-sm font-medium">
              {m.display_name()}
            </label>
            <input
              id="display-name"
              type="text"
              autoComplete="name"
              maxLength={DISPLAY_NAME_MAX}
              readOnly={!canWrite}
              className="h-9 w-full rounded-md border border-input bg-background px-3 text-base shadow-xs outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 sm:text-sm"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              placeholder={m.your_name()}
            />
          </div>
          {canWrite ? (
            <Button type="submit" variant="outline" disabled={savingName}>
              {savingName ? m.saving() : m.save()}
            </Button>
          ) : null}
        </form>
        <FeedbackNotice feedback={feedback.at("profile")} onDismiss={feedback.clear} />
        {canWrite ? (
          <div className="flex flex-col gap-1.5">
            <LanguagePicker save={saveLocale} />
            <p className="text-xs text-muted-foreground">{m.language_hint()}</p>
          </div>
        ) : null}
      </Section>

      {methods ? (
        <Section id={METHODS_ANCHOR} title={m.methods_title()} hint={m.methods_hint()}>
          {showHint ? (
            <InlineNotice
              tone="info"
              onDismiss={() => {
                dismissHint(user.id);
                setHintClosed(true);
              }}
            >
              {m.methods_new_hint()}
            </InlineNotice>
          ) : null}
          <FeedbackNotice feedback={feedback.at("methods")} onDismiss={feedback.clear} />
          <Card>
            <ul className="divide-y divide-border">
              <Row
                action={
                  // A new address by code (src/lib/email-change.ts): after a recent sign-in, and
                  // never for staff, whose address is how Remy ID knows them.
                  canWrite && methods.signInFresh && !isAdmin && !changingEmail ? (
                    <EmailChangeButton
                      onOpen={() => {
                        feedback.clear();
                        setChangingEmail(true);
                      }}
                    />
                  ) : null
                }
              >
                <p className="text-sm font-medium">{m.methods_email_code()}</p>
                <p dir="ltr" className="text-start text-xs break-all text-muted-foreground">
                  {methods.email}
                </p>
                {codesProblem(methods.emailCodes) ? (
                  <p className="text-xs text-foreground/80">{codesProblem(methods.emailCodes)}</p>
                ) : null}
              </Row>
              {methods.methods.map((method) => (
                <Row
                  key={method.id}
                  action={
                    canWrite && method.canDisconnect && methods.signInFresh ? (
                      <ConfirmAction
                        align="end"
                        variant="ghost"
                        icon={Unlink}
                        label={m.methods_disconnect()}
                        question={m.methods_disconnect_question({ provider: methodLabel(method) })}
                        effect={
                          method.provider === "apple"
                            ? m.methods_disconnect_apple_effect()
                            : m.methods_disconnect_effect()
                        }
                        confirmLabel={m.methods_disconnect()}
                        busyLabel={m.methods_disconnecting()}
                        cancelLabel={m.cancel()}
                        onConfirm={() => disconnectMethod(method)}
                      />
                    ) : null
                  }
                >
                  <p className="text-sm font-medium">{methodLabel(method)}</p>
                  <p className="text-xs break-words text-muted-foreground">
                    {metaLine([
                      method.address ? method.address : null,
                      m.methods_connected_on({ when: dateTime(method.linkedAt) }),
                    ])}
                  </p>
                  {!method.canDisconnect ? (
                    <p className="text-xs text-foreground/80">{blockedText(method)}</p>
                  ) : null}
                  {method.addressBlockedReason === "taken" && method.address ? (
                    <p className="text-xs text-foreground/80">
                      {m.methods_address_taken({ email: method.address })}
                    </p>
                  ) : null}
                  {canWrite && method.canUseAddress && method.address ? (
                    <ConfirmAction
                      variant="ghost"
                      label={m.methods_use_address()}
                      question={m.methods_use_address_question({ email: method.address })}
                      effect={m.methods_use_address_effect()}
                      confirmLabel={m.methods_use_address()}
                      busyLabel={m.methods_using_address()}
                      cancelLabel={m.cancel()}
                      onConfirm={() => switchAddress(method)}
                      className="-ms-3 mt-1"
                    />
                  ) : null}
                </Row>
              ))}
            </ul>
          </Card>
          {changingEmail ? (
            <EmailChangeForm
              onClose={() => setChangingEmail(false)}
              onChanged={(email) => emailChanged(email)}
            />
          ) : null}
          {methods.methods.length === 0 ? <Empty>{m.methods_none()}</Empty> : null}
          {canWrite && !methods.signInFresh && methods.methods.some((x) => x.canDisconnect) ? (
            <p className="text-xs text-muted-foreground">{m.methods_stale_sign_in()}</p>
          ) : null}
          {canWrite && methods.connectable.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {methods.connectable.map((provider) => (
                <Button
                  key={provider}
                  variant="outline"
                  size="sm"
                  disabled={connecting !== null}
                  onClick={() => void connectMethod(provider)}
                >
                  <LinkIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  {connecting === provider
                    ? m.methods_connecting({ provider: providerName(provider) })
                    : m.methods_connect({ provider: providerName(provider) })}
                </Button>
              ))}
            </div>
          ) : null}
        </Section>
      ) : null}

      {passkeys ? (
        <Section id="passkeys" title={m.passkeys_title()} hint={m.passkeys_hint()}>
          <Passkeys
            list={passkeys}
            canWrite={canWrite}
            feedback={feedback}
            dateTime={dateTime}
            reload={reload}
          />
        </Section>
      ) : null}

      <Section title={m.remy_apps()}>
        {apps.length > 0 ? (
          <Card className="overflow-hidden">
            <ul className="divide-y divide-border">
              {apps.map((app) => (
                <li key={app.clientId}>
                  <a
                    href={app.launchUrl}
                    className="flex items-center justify-between gap-3 px-4 py-3 text-foreground no-underline outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <span className="min-w-0">
                      <span className="block text-sm font-medium">{app.name}</span>
                      <span
                        dir="ltr"
                        className="block truncate text-start text-xs text-muted-foreground"
                      >
                        {app.launchUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}
                      </span>
                    </span>
                    <ArrowUpRight
                      className="h-4 w-4 shrink-0 text-muted-foreground rtl:-scale-x-100"
                      aria-hidden="true"
                    />
                  </a>
                </li>
              ))}
            </ul>
          </Card>
        ) : (
          <Empty>{m.no_apps()}</Empty>
        )}
      </Section>

      <Section title={m.connected_apps()} hint={m.connected_apps_hint()}>
        <FeedbackNotice feedback={feedback.at("grants")} onDismiss={feedback.clear} />
        {grants.length > 0 ? (
          <Card>
            <ul className="divide-y divide-border">
              {grants.map((g) => {
                const busy = revokingId === `grant:${g.clientId}`;
                return (
                  <Row
                    key={g.clientId}
                    action={
                      canWrite ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => void revokeGrant(g.clientId, g.name)}
                        >
                          {busy ? m.revoking() : m.revoke_access()}
                        </Button>
                      ) : null
                    }
                  >
                    <p className="truncate text-sm font-medium">{g.name}</p>
                    <p className="text-xs break-words text-muted-foreground">
                      {metaLine([
                        g.clientId !== g.name && g.clientId,
                        g.scopes.join(", ") || "openid",
                        g.updatedAt ? dateTime(g.updatedAt) : null,
                      ])}
                    </p>
                  </Row>
                );
              })}
            </ul>
          </Card>
        ) : (
          <Empty>{m.no_grants()}</Empty>
        )}
      </Section>

      <Section
        title={m.active_sessions()}
        hint={m.sessions_hint()}
        action={
          otherSessionsCount > 0 && canWrite ? (
            <Button
              variant="outline"
              size="sm"
              disabled={revokingId === "others"}
              onClick={() => void revokeOthers()}
            >
              {revokingId === "others"
                ? m.signing_out()
                : m.sign_out_others({ shown: formatCount(otherSessionsCount) })}
            </Button>
          ) : null
        }
      >
        <FeedbackNotice feedback={feedback.at("sessions")} onDismiss={feedback.clear} />
        {sessions.length > 0 ? (
          <Card>
            <ul className="divide-y divide-border">
              {sessions.map((s) => (
                <Row
                  key={s.id}
                  action={
                    s.current || !canWrite ? null : (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={revokingId === s.id}
                        onClick={() => void revokeSession(s.id)}
                      >
                        {revokingId === s.id ? m.signing_out() : m.revoke()}
                      </Button>
                    )
                  }
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{deviceText(s.userAgent)}</span>
                    {s.current ? <Badge variant="secondary">{m.this_device_badge()}</Badge> : null}
                  </div>
                  {/* Where it started answers "was that me?"; an IP address does not, so the
                      address is only the fallback (and the tooltip). Nothing known: no line. */}
                  {placeText(s) || s.ipAddress ? (
                    <p
                      className="text-xs break-words text-foreground/80"
                      title={
                        placeText(s) && s.ipAddress ? m.ip_address({ ip: s.ipAddress }) : undefined
                      }
                    >
                      {placeText(s) ?? m.ip_address({ ip: s.ipAddress ?? "" })}
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    {metaLine([
                      m.session_signed_in({ when: dateTime(s.createdAt) }),
                      s.current
                        ? m.session_active_now()
                        : m.session_last_active({ when: since(s.updatedAt) }),
                    ])}
                  </p>
                </Row>
              ))}
            </ul>
          </Card>
        ) : (
          <Empty>{m.no_sessions()}</Empty>
        )}
      </Section>

      <Section
        title={m.history_title()}
        hint={m.history_hint({ days: formatCount(history.keptDays) })}
      >
        <FeedbackNotice feedback={feedback.at("history")} onDismiss={feedback.clear} />
        {history.items.length > 0 ? (
          <Card>
            <ul className="divide-y divide-border">
              {history.items.map((event) => (
                <Row key={event.id}>
                  <p className="text-sm font-medium">{outcomeText(event)}</p>
                  <p
                    className="text-xs break-words text-foreground/80"
                    title={event.ip ? m.ip_address({ ip: event.ip }) : undefined}
                  >
                    {metaLine([
                      signInMethodText(event),
                      deviceText(event.userAgent),
                      countryName(event.country, intlLocale(pageLocale()), m.tor_network()),
                    ])}
                  </p>
                  <p className="text-xs text-muted-foreground">{dateTime(event.createdAt)}</p>
                </Row>
              ))}
            </ul>
          </Card>
        ) : (
          <Empty>{m.history_none({ days: formatCount(history.keptDays) })}</Empty>
        )}
        {history.nextCursor ? (
          <div>
            <Button
              variant="outline"
              size="sm"
              disabled={loadingHistory}
              onClick={() => void moreHistory()}
            >
              {loadingHistory ? m.history_loading() : m.history_more()}
            </Button>
          </div>
        ) : null}
      </Section>

      <Section title={m.export_title()} hint={m.export_hint()}>
        <FeedbackNotice feedback={feedback.at("export")} onDismiss={feedback.clear} />
        <div>
          <Button
            variant="outline"
            size="sm"
            disabled={exporting}
            onClick={() => void downloadData()}
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {exporting ? m.export_preparing() : m.export_download()}
          </Button>
        </div>
      </Section>

      {canWrite ? (
        <Section title={m.delete_account()} hint={m.delete_account_hint()}>
          <FeedbackNotice feedback={feedback.at("delete")} onDismiss={feedback.clear} />
          <Card className="flex flex-col gap-3 p-4">
            <div className="space-y-2 text-sm">
              <p>{m.delete_removes()}</p>
              <ul className="list-disc space-y-1 ps-5 text-muted-foreground">
                <li>{m.delete_removes_identity()}</li>
                <li>{m.delete_removes_sessions()}</li>
                <li>{m.delete_removes_tokens()}</li>
              </ul>
              <p className="text-muted-foreground">{m.delete_apps_told()}</p>
            </div>
            <ConfirmAction
              icon={Trash2}
              label={m.delete_account()}
              question={m.delete_question()}
              effect={m.delete_effect()}
              confirmText={user.email}
              confirmLabel={m.delete_account()}
              busyLabel={m.deleting()}
              cancelLabel={m.cancel()}
              typeToConfirm={around((text) => m.type_to_confirm({ text }))}
              onConfirm={() => deleteAccount(user.email)}
              className="self-start"
            />
          </Card>
        </Section>
      ) : null}
    </div>
  );
}
