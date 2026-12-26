// "Change email address" on /account (oRPC account.email.change.start / .confirm,
// src/lib/email-change.ts): a new address, a 6-digit code sent there, the code typed back. Every
// word is the page's language; a refusal carries its reason (src/lib/account-refusal.ts).
import { useState } from "react";
import type { FormEvent } from "react";
import { InlineNotice } from "./Notice";
import { Button } from "./ui/button";
import { refusalReason } from "../lib/account/account-refusal";
import { m, serverOr } from "../lib/shared/i18n";
import { rpc } from "../lib/shared/rpc-client";
import { rpcErrorMessage } from "../lib/shared/rpc-errors";

/** A refusal in the page's language; anything else as `fallback` (the server's words in English). */
function refusalText(error: unknown, fallback: string): string {
  switch (refusalReason(error)) {
    case "stale_sign_in":
      return m.email_change_stale();
    case "current":
      return m.email_change_current();
    case "staff":
      return m.email_change_staff();
    case "rate_limited":
      return m.too_many_requests();
    case "codes_off":
      return m.email_change_codes_off();
    case "undeliverable":
      return m.email_change_undeliverable();
    case "send_failed":
      return m.email_change_send_failed();
    case "invalid_code":
      return m.code_invalid();
    case "too_many_attempts":
      return m.code_too_many_attempts();
    case "taken":
      return m.email_change_taken();
    default:
      return serverOr(rpcErrorMessage(error, ""), fallback);
  }
}

const INPUT_CLASS =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-base shadow-xs outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 sm:text-sm";

/** The button that opens the form (the email row's action on /account). */
export function EmailChangeButton({ onOpen }: { onOpen: () => void }) {
  return (
    <Button variant="ghost" size="sm" onClick={onOpen}>
      {m.email_change_open()}
    </Button>
  );
}

/** The form: a new address, then its code. `onChanged` runs with the new address once it is in use. */
export function EmailChangeForm({
  onClose,
  onChanged,
}: {
  onClose: () => void;
  onChanged: (email: string) => Promise<void>;
}) {
  const [step, setStep] = useState<"address" | "code">("address");
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function sendCode(e?: FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const sent = await rpc.account.email.change.start({ email: address });
      setAddress(sent.sentTo);
      setCode("");
      setStep("code");
      setNotice(sent.delayed ? m.code_send_delayed() : m.email_change_sent({ email: sent.sentTo }));
    } catch (error) {
      setNotice(null);
      setProblem(refusalText(error, m.email_change_send_failed()));
    } finally {
      setBusy(false);
    }
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    if (!/^\d{6}$/.test(code)) {
      setProblem(m.code_enter_all());
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const done = await rpc.account.email.change.confirm({ email: address, code });
      await onChanged(done.email);
    } catch (error) {
      setProblem(refusalText(error, m.email_change_failed()));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-md border border-border px-4 py-3">
      <p className="text-xs text-muted-foreground">{m.email_change_hint()}</p>
      {notice ? <InlineNotice tone="info">{notice}</InlineNotice> : null}
      {problem ? <InlineNotice tone="error">{problem}</InlineNotice> : null}
      {step === "address" ? (
        <form onSubmit={(e) => void sendCode(e)} className="flex items-end gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <label htmlFor="new-email" className="text-sm font-medium">
              {m.email_change_new_label()}
            </label>
            <input
              id="new-email"
              type="email"
              required
              autoFocus
              autoComplete="email"
              dir="ltr"
              maxLength={254}
              className={INPUT_CLASS}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder={m.email_placeholder()}
            />
          </div>
          <Button type="submit" variant="outline" disabled={busy || !address.trim()}>
            {busy ? m.sending() : m.email_change_send()}
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {m.cancel()}
          </Button>
        </form>
      ) : (
        <form onSubmit={(e) => void confirm(e)} className="flex flex-col gap-2">
          <div className="flex items-end gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <label htmlFor="email-change-code" className="text-sm font-medium">
                {m.email_change_code_label()}
              </label>
              <input
                id="email-change-code"
                name="one-time-code"
                type="text"
                inputMode="numeric"
                pattern="[0-9]{6}"
                required
                autoFocus
                autoComplete="one-time-code"
                dir="ltr"
                className={`${INPUT_CLASS} font-mono tracking-widest`}
                value={code}
                onChange={(e) => setCode(e.target.value.replaceAll(/\D/g, "").slice(0, 6))}
              />
            </div>
            <Button type="submit" variant="outline" disabled={busy || code.length !== 6}>
              {busy ? m.email_change_confirming() : m.email_change_confirm()}
            </Button>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void sendCode()}
            >
              {m.email_change_resend()}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setStep("address");
                setNotice(null);
                setProblem(null);
              }}
            >
              {m.use_different_email()}
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>
              {m.cancel()}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
