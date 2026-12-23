import { ArrowUpRight, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Badge } from "../components/ui/badge";
import { Button, buttonVariants } from "../components/ui/button";
import { ConfirmAction } from "../components/ConfirmAction";
import { LanguagePicker } from "../components/LanguagePicker";
import { FeedbackNotice, InlineNotice, useFeedback } from "../components/Notice";
import { Card } from "../components/ui/card";
import { DISPLAY_NAME_MAX } from "../contract/account";
import type { AccountSession, Grant, LauncherAppItem, MeUser } from "../contract/account";
import type { UserDeleteResult } from "../contract/identity";
import { authClient } from "../lib/auth-client";
import { deviceParts } from "../lib/device";
import {
  around,
  formatCount,
  formatDateTime,
  formatSince,
  intlLocale,
  m,
  pageLocale,
  serverOr,
} from "../lib/i18n";
import type { Locale } from "../lib/locale";
import { placeLabel } from "../lib/place";
import { rpc } from "../lib/rpc-client";
import { rpcAccessProblem, rpcErrorMessage } from "../lib/rpc-errors";
import { useViewer } from "../lib/use-viewer";
import { can, loadViewer } from "../lib/viewer";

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

/** The account's language, saved through oRPC (the `locale` claim apps get). */
async function saveLocale(locale: Locale): Promise<void> {
  await rpc.account.setLocale({ locale });
}

/** Muted "a · b · c" line that skips empty parts. */
function metaLine(parts: Array<string | null | undefined | false>): string {
  return parts.filter(Boolean).join(" · ");
}

function Section({
  title,
  hint,
  action,
  children,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3" aria-label={title}>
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

export default function AccountPage() {
  const [user, setUser] = useState<MeUser | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [apps, setApps] = useState<Array<LauncherAppItem>>([]);
  const [grants, setGrants] = useState<Array<Grant>>([]);
  const [sessions, setSessions] = useState<Array<AccountSession>>([]);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [loading, setLoading] = useState(true);
  const [signingOut, setSigningOut] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [deleted, setDeleted] = useState<UserDeleteResult | null>(null);
  // Load failures show under the header; each action's outcome shows in its own section.
  const [loadError, setLoadError] = useState<string | null>(null);
  const feedback = useFeedback();
  // Changes show only for a viewer who may make them (every session may); the server decides.
  const canWrite = can(useViewer(), "account:write");

  useEffect(() => {
    let active = true;
    async function loadAll() {
      try {
        // account.me says who is looking (signed out is the signed-out page, not an error); the
        // lists answer for the signed-in session only, so they are asked only then. One list
        // failing still shows the rest.
        const me = await loadViewer();
        if (!active || !me.user || !can(me, "account:read")) {
          return;
        }
        const [appsRes, grantsRes, sessionsRes] = await Promise.all([
          rpc.account.apps({}).catch(() => null),
          rpc.account.grants.list({}).catch(() => null),
          rpc.account.sessions.list({}).catch(() => null),
        ]);
        if (!active) {
          return;
        }
        setUser(me.user);
        setNameDraft(me.user.name ?? "");
        setIsAdmin(me.isAdmin);
        setApps(appsRes?.apps ?? []);
        setGrants(grantsRes?.grants ?? []);
        setSessions(sessionsRes?.sessions ?? []);
        if (!appsRes || !grantsRes || !sessionsRes) {
          setLoadError(m.account_partial_load_failed());
        }
      } catch (error_) {
        if (active && rpcAccessProblem(error_) !== "signed_out") {
          setLoadError(m.account_load_failed());
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }
    void loadAll();
    return () => {
      active = false;
    };
  }, []);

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
      setUser((prev) => (prev ? { ...prev, name: saved.name } : prev));
      setNameDraft(saved.name);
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
      setGrants((prev) => prev.filter((g) => g.clientId !== clientId));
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
      setSessions((prev) => prev.filter((s) => s.id !== id));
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
      setSessions((prev) => prev.filter((s) => s.current));
      feedback.success("sessions", m.signed_out_others());
    } catch (error_) {
      feedback.error("sessions", failure(error_, m.sign_out_others_failed()));
    } finally {
      setRevokingId(null);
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

  if (loading) {
    // Same shape as the signed-in header, so nothing jumps when the details arrive.
    return (
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-10" aria-busy="true">
        <div className="flex items-center gap-4">
          <div className="h-11 w-11 shrink-0 animate-pulse rounded-full bg-muted" />
          <div className="flex-1 space-y-2">
            <div className="h-5 w-48 max-w-full animate-pulse rounded bg-muted" />
            <div className="h-4 w-32 max-w-full animate-pulse rounded bg-muted" />
          </div>
          <span className="sr-only">{m.loading_account()}</span>
        </div>
      </div>
    );
  }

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
                        g.updatedAt ? formatDateTime(g.updatedAt) : null,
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
                        {revokingId === s.id ? m.revoking() : m.revoke()}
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
                      m.session_signed_in({ when: formatDateTime(s.createdAt) }),
                      s.current
                        ? m.session_active_now()
                        : m.session_last_active({ when: formatSince(s.updatedAt) }),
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
