// "Passkeys" on /account: add one (Better Auth's WebAuthn ceremony through the passkey client),
// name, list and remove them (oRPC account.passkeys.*, src/lib/passkeys.ts). Every word is the
// page's language; a refusal carries its reason (src/lib/account-refusal.ts).
import { KeyRound, Trash2 } from "lucide-react";
import { useState } from "react";
import type { FormEvent } from "react";
import { ConfirmAction } from "./ConfirmAction";
import { FeedbackNotice } from "./Notice";
import type { useFeedback } from "./Notice";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import type { PasskeyItem, PasskeyList } from "../contract/account";
import { refusalReason } from "../lib/account/account-refusal";
import { authClient } from "../lib/auth/auth-client";
import { deviceParts } from "../lib/auth/device";
import { m, serverOr } from "../lib/shared/i18n";
import { PASSKEY_ERROR, PASSKEY_NAME_MAX } from "../lib/auth/passkey-types";
import { useHydrated } from "../lib/shared/page-time";
import { rpc } from "../lib/shared/rpc-client";
import { rpcErrorMessage } from "../lib/shared/rpc-errors";

const AT = "passkeys";

/** A refused rename or removal in the page's language. */
function refusalText(error: unknown, fallback: string): string {
  switch (refusalReason(error)) {
    case "stale_sign_in":
      return m.passkeys_stale_sign_in();
    case "last_way_in":
      return m.passkeys_last_way_in();
    case "not_found":
      return m.passkeys_not_found();
    default:
      return serverOr(rpcErrorMessage(error, ""), fallback);
  }
}

/** Why adding a passkey failed, from Better Auth's passkey client, in the page's language. */
function addFailureText(
  error: { code?: string | undefined; message?: string | undefined; status?: number },
  limit: number,
): string {
  switch (error.code) {
    case PASSKEY_ERROR.limit:
      return m.passkeys_limit({ limit: String(limit) });
    case "SESSION_NOT_FRESH":
      return m.passkeys_stale_sign_in();
    case "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED":
      return m.passkeys_already_added();
    case "ERROR_CEREMONY_ABORTED":
    case "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY":
      return m.passkeys_add_cancelled();
    default:
      return error.status === 429 ? m.too_many_requests() : m.passkeys_add_failed();
  }
}

/** A name for a new passkey: this browser and system ("Chrome on macOS"), renamed later at will. */
function deviceName(): string {
  const { browser, system } = deviceParts(navigator.userAgent);
  const name =
    browser && system
      ? m.device_on_os({ browser, os: system })
      : (browser ?? system ?? m.passkeys_method());
  return name.slice(0, PASSKEY_NAME_MAX);
}

const INPUT_CLASS =
  "h-8 w-full rounded-md border border-input bg-background px-2.5 text-base shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 sm:text-sm";

export function Passkeys({
  list,
  canWrite,
  feedback,
  dateTime,
  reload,
}: {
  list: PasskeyList;
  canWrite: boolean;
  feedback: ReturnType<typeof useFeedback>;
  dateTime: (value: number) => string;
  reload: () => Promise<void>;
}) {
  const hydrated = useHydrated();
  // WebAuthn is in the browser only: the button shows once the page is live, where it works.
  const supported = hydrated && typeof window.PublicKeyCredential === "function";
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const full = list.passkeys.length >= list.limit;

  async function add() {
    setAdding(true);
    feedback.clear();
    const res = await authClient.passkey.addPasskey({ name: deviceName() });
    setAdding(false);
    if (res?.error) {
      feedback.error(AT, addFailureText(res.error, list.limit));
      return;
    }
    await reload();
    feedback.success(AT, m.passkeys_added());
  }

  async function rename(e: FormEvent, passkey: PasskeyItem) {
    e.preventDefault();
    const name = draft.trim();
    if (!name) {
      return;
    }
    setSaving(true);
    feedback.clear();
    try {
      await rpc.account.passkeys.rename({ passkeyId: passkey.id, name });
      setRenaming(null);
      await reload();
      feedback.success(AT, m.passkeys_renamed());
    } catch (error) {
      feedback.error(AT, refusalText(error, m.passkeys_rename_failed()));
    } finally {
      setSaving(false);
    }
  }

  async function remove(passkey: PasskeyItem) {
    feedback.clear();
    try {
      await rpc.account.passkeys.remove({ passkeyId: passkey.id });
      await reload();
      feedback.success(AT, m.passkeys_removed());
    } catch (error) {
      await reload();
      feedback.error(AT, refusalText(error, m.passkeys_remove_failed()));
    }
  }

  return (
    <>
      <FeedbackNotice feedback={feedback.at(AT)} onDismiss={feedback.clear} />
      {list.passkeys.length > 0 ? (
        <Card>
          <ul className="divide-y divide-border">
            {list.passkeys.map((passkey) => {
              const name = passkey.name ?? m.passkeys_method();
              return (
                <li key={passkey.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    {renaming === passkey.id ? (
                      <form
                        onSubmit={(e) => void rename(e, passkey)}
                        className="flex items-center gap-2"
                      >
                        <label htmlFor={`passkey-name-${passkey.id}`} className="sr-only">
                          {m.passkeys_name_label()}
                        </label>
                        <input
                          id={`passkey-name-${passkey.id}`}
                          type="text"
                          required
                          autoFocus
                          maxLength={PASSKEY_NAME_MAX}
                          className={INPUT_CLASS}
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                        />
                        <Button
                          type="submit"
                          variant="outline"
                          size="sm"
                          disabled={saving || !draft.trim()}
                        >
                          {saving ? m.saving() : m.save()}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={saving}
                          onClick={() => setRenaming(null)}
                        >
                          {m.cancel()}
                        </Button>
                      </form>
                    ) : (
                      <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                        <KeyRound
                          className="h-3.5 w-3.5 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className="break-all">{name}</span>
                        {passkey.backedUp ? (
                          <Badge variant="secondary">{m.passkeys_synced()}</Badge>
                        ) : null}
                      </p>
                    )}
                    <p className="text-xs break-words text-muted-foreground">
                      {[
                        passkey.authenticator,
                        passkey.createdAt
                          ? m.passkeys_added_on({ when: dateTime(passkey.createdAt) })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    {!passkey.canRemove ? (
                      <p className="text-xs text-foreground/80">{m.passkeys_last_way_in()}</p>
                    ) : null}
                    {canWrite && renaming !== passkey.id ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="-ms-3 mt-1"
                        onClick={() => {
                          setDraft(passkey.name ?? "");
                          setRenaming(passkey.id);
                        }}
                      >
                        {m.passkeys_rename()}
                      </Button>
                    ) : null}
                  </div>
                  {canWrite && passkey.canRemove && list.signInFresh ? (
                    <ConfirmAction
                      align="end"
                      variant="ghost"
                      icon={Trash2}
                      label={m.passkeys_remove()}
                      question={m.passkeys_remove_question({ name })}
                      effect={m.passkeys_remove_effect()}
                      confirmLabel={m.passkeys_remove()}
                      busyLabel={m.passkeys_removing()}
                      cancelLabel={m.cancel()}
                      onConfirm={() => remove(passkey)}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
        </Card>
      ) : (
        <p className="text-sm text-muted-foreground">{m.passkeys_none()}</p>
      )}
      {canWrite && !list.signInFresh ? (
        <p className="text-xs text-muted-foreground">{m.passkeys_stale_sign_in()}</p>
      ) : null}
      {canWrite && full ? (
        <p className="text-xs text-muted-foreground">
          {m.passkeys_limit({ limit: String(list.limit) })}
        </p>
      ) : null}
      {canWrite && hydrated && !supported ? (
        <p className="text-xs text-muted-foreground">{m.passkeys_unsupported()}</p>
      ) : null}
      {canWrite && supported && list.signInFresh && !full ? (
        <div>
          <Button variant="outline" size="sm" disabled={adding} onClick={() => void add()}>
            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
            {adding ? m.passkeys_adding() : m.passkeys_add()}
          </Button>
        </div>
      ) : null}
    </>
  );
}
