import { useRouter } from "@void/react";
import { KeyRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { LanguagePicker } from "../components/LanguagePicker";
import { Button } from "../components/ui/button";
import { authClient } from "../lib/auth/auth-client";
import {
  around,
  authErrorText,
  formatCount,
  handOverSignInLocale,
  m,
  serverOr,
  turnstileLanguage,
} from "../lib/shared/i18n";
import {
  autoStartProvider,
  focusedMethod,
  isTestAddress,
  readIdpHint,
  readLoginHint,
} from "../lib/auth/sign-in-hints";
import { useHydrated } from "../lib/shared/page-time";
import type { SignInError } from "../lib/auth/sign-in-errors";
import { cn } from "../lib/shared/utils";
import type { Props } from "./sign-in.server";

interface TurnstileApi {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      theme?: "light" | "dark" | "auto";
      size?: "normal" | "compact" | "flexible";
      /** Cloudflare's language code for the check's own words (src/lib/i18n.ts). */
      language?: string;
      callback?: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: () => void;
    },
  ): string;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

function loadTurnstileScript(): Promise<void> {
  if (typeof window === "undefined" || window.turnstile) {
    return Promise.resolve();
  }
  const existing = document.querySelector<HTMLScriptElement>('script[data-remy-turnstile="1"]');
  if (existing) {
    return new Promise((resolve) => {
      existing.addEventListener("load", () => resolve(), { once: true });
      if (window.turnstile) {
        resolve();
      }
    });
  }
  return new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.dataset.remyTurnstile = "1";
    script.onload = () => resolve();
    document.head.insertAdjacentElement("beforeend", script);
  });
}

/**
 * Plain words for the `?error=` Google or Apple (or Better Auth) sent the person back with, as the
 * loader sorted it (src/lib/sign-in-errors.ts). A failure's reference is shown after these words.
 */
function socialErrorMessage(error: SignInError): string {
  switch (error.kind) {
    case "cancelled":
      return m.sign_in_cancelled();
    case "disabled":
      return m.account_disabled();
    case "restart":
      return m.sign_in_restart();
    case "no_email":
      return m.sign_in_no_email();
    case "unverified":
      return m.sign_in_email_unverified();
    case "not_linked":
      return m.sign_in_not_linked();
    case "failed":
      return m.sign_in_failed();
  }
}

/**
 * The code email didn't go out at once and is being retried (src/lib/sign-in-code-email.ts): the
 * send answered `{ success: true, delayed: true }`.
 */
function sendWasDelayed(data: unknown): boolean {
  return typeof data === "object" && data !== null && "delayed" in data && data.delayed === true;
}

const PROVIDER_NAME = { google: "Google", apple: "Apple" } as const;

/**
 * Why "Sign in with a passkey" didn't sign the person in, in the page's language: Better Auth's
 * passkey client answers a closed or refused prompt with a WebAuthn code (or AUTH_CANCELLED), and
 * a passkey the server doesn't know or can't verify with its own code.
 */
function passkeyErrorText(error: { code?: string; message?: string; status?: number }): string {
  switch (error.code) {
    case "account_disabled":
      return m.account_disabled();
    case "AUTH_CANCELLED":
    case "ERROR_CEREMONY_ABORTED":
    case "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY":
      return m.sign_in_passkey_cancelled();
    default:
      return error.status === 429 ? m.too_many_requests() : m.sign_in_passkey_failed();
  }
}

export default function SignInPage({ config, appName, signInError }: Props) {
  // The OAuth request's query, from the router: the same on the server and in the browser, so the
  // app's hints are in the first HTML. The app's name (`appName`, its registered client_name, for
  // a request Better Auth signed) and the meaning of a provider's `?error=` come from the loader.
  const search = useRouter().url.search;
  const [step, setStep] = useState<"email" | "code">("email");
  // What the person typed; until then the app's login_hint (N3), so the address is filled in.
  const [typedEmail, setEmail] = useState<string | null>(null);
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [socialBusy, setSocialBusy] = useState<"google" | "apple" | "passkey" | null>(null);
  const [resending, setResending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<string | null>(null);
  // Coming back from Google/Apple with ?error=<code>: shown until the person does something else
  // (every action sets or clears the error). From the loader, so no effect is needed.
  const [socialErrorSeen, setSocialErrorSeen] = useState(false);
  const socialError = errorState === null && !socialErrorSeen ? signInError : null;
  const error = errorState ?? (socialError ? socialErrorMessage(socialError) : null);
  // An unknown code's reference, for staff to find it (src/pages/sign-in.server.ts).
  const errorReference = socialError?.kind === "failed" ? socialError.reference : null;
  function setError(message: string | null) {
    setSocialErrorSeen(true);
    setErrorState(message);
  }
  // The ways in (oRPC `public.config`, from the loader): email codes unless an admin turned them off.
  const turnstileSiteKey = config.turnstileSiteKey ?? null;
  const googleEnabled = Boolean(config.googleEnabled);
  const appleEnabled = Boolean(config.appleEnabled);
  const emailOtpEnabled = config.emailOtpEnabled !== false;
  // What the app asked for (N3): an address to fill in, and a method to go straight to.
  const loginHint = readLoginHint(search);
  const idpHint = readIdpHint(search);
  const [showAllMethods, setShowAllMethods] = useState(false);
  const email = typedEmail ?? loginHint ?? "";
  // Test identities (`.test`) sign in with the published test code and no Turnstile (src/auth.ts).
  const turnstileNeeded = Boolean(turnstileSiteKey) && !isTestAddress(email);
  const [turnstileToken, setTurnstileToken] = useState<string>("");
  const codeInputRef = useRef<HTMLInputElement>(null);
  const turnstileBoxRef = useRef<HTMLDivElement>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);

  const enabled = { google: googleEnabled, apple: appleEnabled, email: emailOtpEnabled };
  const focus = showAllMethods ? null : focusedMethod(idpHint, enabled);
  const showGoogle = googleEnabled && (!focus || focus === "google");
  const showApple = appleEnabled && (!focus || focus === "apple");
  const showEmailForm = emailOtpEnabled && (!focus || focus === "email");
  // Passkeys (src/lib/passkeys.ts): WebAuthn is in the browser only, so the button shows once the
  // page is live and the browser has it; never when the app asked for one method (idp_hint).
  const hydrated = useHydrated();
  const showPasskey = hydrated && !focus && typeof window.PublicKeyCredential === "function";
  const hasSocial = googleEnabled || appleEnabled || showPasskey;
  const showsSocial = showGoogle || showApple || showPasskey;

  useEffect(() => {
    // idp_hint=google|apple: start that provider at once (not when it just sent the person back
    // with an error: then they choose). The other methods stay one tap away.
    const provider = autoStartProvider(
      readIdpHint(window.location.search),
      { google: googleEnabled, apple: appleEnabled, email: emailOtpEnabled },
      window.location.search,
    );
    if (provider) {
      void signInWithProvider(provider);
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once, on load
  }, []);

  useEffect(() => {
    if (!turnstileSiteKey) {
      return;
    }
    let cancelled = false;
    void loadTurnstileScript().then(() => {
      if (cancelled || !turnstileBoxRef.current || !window.turnstile) {
        return;
      }
      if (turnstileWidgetIdRef.current) {
        window.turnstile.remove(turnstileWidgetIdRef.current);
      }
      turnstileWidgetIdRef.current = window.turnstile.render(turnstileBoxRef.current, {
        sitekey: turnstileSiteKey,
        theme: "light",
        size: "flexible",
        language: turnstileLanguage(),
        callback: (tok) => setTurnstileToken(tok),
        "expired-callback": () => setTurnstileToken(""),
        "error-callback": () => setTurnstileToken(""),
      });
    });
    return () => {
      cancelled = true;
      if (turnstileWidgetIdRef.current && window.turnstile) {
        window.turnstile.remove(turnstileWidgetIdRef.current);
        turnstileWidgetIdRef.current = null;
      }
    };
  }, [turnstileSiteKey, step]);

  useEffect(() => {
    if (step === "code") {
      codeInputRef.current?.focus();
    }
  }, [step]);

  useEffect(() => {
    if (cooldown <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  function resetTurnstile() {
    setTurnstileToken("");
    if (turnstileWidgetIdRef.current && window.turnstile) {
      window.turnstile.reset(turnstileWidgetIdRef.current);
    }
  }

  async function signInWithProvider(provider: "google" | "apple") {
    setSocialBusy(provider);
    setError(null);
    setNotice(null);
    const callbackURL = `${window.location.pathname}${window.location.search}` || "/account";
    // Errors (e.g. consent cancelled at Google) come back here with ?error=..., keeping any
    // OAuth request parameters, so the person can pick another way to sign in.
    const errorUrl = new URL(window.location.href);
    errorUrl.searchParams.delete("error");
    // A new account takes this page's language (src/auth.ts), also across Google's or Apple's pages.
    handOverSignInLocale();
    // The app's login_hint (N3) goes on to Google / Apple, so the right account comes up first.
    const hint = readLoginHint(window.location.search);
    const res = await authClient.signIn.social({
      provider,
      callbackURL: window.location.search.includes("sig=") ? callbackURL : "/account",
      errorCallbackURL: `${errorUrl.pathname}${errorUrl.search}`,
      ...(hint ? { loginHint: hint } : null),
    });
    if (res?.error) {
      setSocialBusy(null);
      setError(
        serverOr(res.error.message, m.social_start_failed({ provider: PROVIDER_NAME[provider] })),
      );
    }
  }

  async function signInWithPasskey() {
    setSocialBusy("passkey");
    setError(null);
    setNotice(null);
    // After a passkey from an app's sign-in, Better Auth continues the app's request (its signed
    // query travels with the request), as after a code.
    const res = await authClient.signIn.passkey();
    if (res?.error) {
      setSocialBusy(null);
      setError(passkeyErrorText(res.error));
      return;
    }
    if (window.location.pathname === "/sign-in" && !window.location.search.includes("sig=")) {
      window.location.assign("/account");
    }
  }

  async function sendCode(e: FormEvent) {
    e.preventDefault();
    const cleanEmail = email.trim();
    if (!cleanEmail) {
      return;
    }
    if (turnstileNeeded && !turnstileToken) {
      setError(m.turnstile_first());
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    // The code email (and a new account) in this page's language (src/auth.ts).
    handOverSignInLocale();
    const res = await authClient.emailOtp.sendVerificationOtp(
      {
        email: cleanEmail,
        type: "sign-in",
      },
      turnstileToken ? { headers: { "x-turnstile-token": turnstileToken } } : undefined,
    );
    setBusy(false);
    if (res.error) {
      resetTurnstile();
      setError(authErrorText(res.error, m.code_send_failed()));
      return;
    }
    setTurnstileToken("");
    setOtp("");
    setCooldown(30);
    setStep("code");
    if (sendWasDelayed(res.data)) {
      setNotice(m.code_send_delayed());
    }
  }

  async function resendCode() {
    if (cooldown > 0 || resending) {
      return;
    }
    if (turnstileNeeded && !turnstileToken) {
      setError(m.turnstile_to_resend());
      return;
    }
    setResending(true);
    setError(null);
    setNotice(null);
    handOverSignInLocale();
    const res = await authClient.emailOtp.sendVerificationOtp(
      {
        email: email.trim(),
        type: "sign-in",
      },
      turnstileToken ? { headers: { "x-turnstile-token": turnstileToken } } : undefined,
    );
    setResending(false);
    resetTurnstile();
    if (res.error) {
      setError(authErrorText(res.error, m.code_resend_failed()));
      return;
    }
    setCooldown(30);
    setNotice(sendWasDelayed(res.data) ? m.code_send_delayed() : m.code_resent());
    codeInputRef.current?.focus();
  }

  async function verifyCode(e: FormEvent) {
    e.preventDefault();
    if (otp.length !== 6) {
      setError(m.code_enter_all());
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    handOverSignInLocale();
    const res = await authClient.signIn.emailOtp({
      email: email.trim(),
      otp: otp.trim(),
    });
    setBusy(false);
    if (res.error) {
      setError(authErrorText(res.error, m.code_invalid()));
      return;
    }
    if (window.location.pathname === "/sign-in" && !window.location.search.includes("sig=")) {
      window.location.assign("/account");
    }
  }

  function handleOtpChange(raw: string) {
    const digits = raw.replaceAll(/\D/g, "").slice(0, 6);
    setOtp(digits);
    if (error) {
      setError(null);
    }
  }

  const activeIndex = Math.min(otp.length, 5);
  // Each message split around its value, so the value can be bold in any word order.
  const codeSentTo = around((value) => m.code_sent_to({ email: value }));
  const continueTo = around((value) => m.continue_to_app({ app: value }));
  const referenceLine = around((value) => m.error_reference({ reference: value }));
  const inputClass =
    "h-10 w-full rounded-md border border-input bg-background px-3 text-base shadow-xs outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 sm:text-sm";
  const textButtonClass =
    "inline-flex h-8 cursor-pointer items-center rounded-sm text-sm text-muted-foreground underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:no-underline";
  const turnstileBox = turnstileSiteKey ? (
    <div className="flex min-h-16 w-full items-center justify-center">
      <div
        ref={turnstileBoxRef}
        className="flex w-full justify-center"
        aria-label={m.turnstile_label()}
      />
    </div>
  ) : null;

  function otpBox(idx: number) {
    return (
      <div
        key={idx}
        className={cn(
          "flex h-12 items-center justify-center rounded-md border bg-background font-mono text-xl font-medium shadow-xs sm:h-14 sm:text-2xl",
          otp[idx] ? "border-foreground/40" : "border-input",
          activeIndex === idx && "border-ring ring-[3px] ring-ring/30",
        )}
      >
        {otp[idx] ?? ""}
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-6 sm:mt-4 sm:rounded-xl sm:border sm:border-border sm:bg-card sm:p-8 sm:shadow-xs">
      <header className="flex flex-col gap-1.5">
        <h1 className="text-2xl font-semibold tracking-tight">
          {step === "email" ? m.sign_in_title() : m.check_email()}
        </h1>
        {step === "code" ? (
          <p className="text-sm text-muted-foreground">
            {codeSentTo[0]}
            <bdi dir="ltr" className="font-medium break-all text-foreground">
              {email.trim()}
            </bdi>
            {codeSentTo[1]}
          </p>
        ) : appName ? (
          <p className="text-sm text-muted-foreground">
            {continueTo[0]}
            <bdi className="font-medium text-foreground">{appName}</bdi>
            {continueTo[1]}
          </p>
        ) : null}
      </header>

      {notice ? (
        <p
          role="status"
          className="rounded-md border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-sm text-emerald-800"
        >
          {notice}
        </p>
      ) : null}
      {error ? (
        <p
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
        >
          {error}
          {errorReference ? (
            <>
              {" "}
              {referenceLine[0]}
              <bdi dir="ltr" className="font-mono text-xs break-all">
                {errorReference}
              </bdi>
              {referenceLine[1]}
            </>
          ) : null}
        </p>
      ) : null}

      {step === "email" && !emailOtpEnabled && !hasSocial ? (
        <section
          role="status"
          className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/40 px-3.5 py-3 text-sm"
        >
          <p className="font-medium text-foreground">{m.sign_in_unavailable_title()}</p>
          <p className="text-muted-foreground">{m.sign_in_unavailable_body()}</p>
        </section>
      ) : step === "email" ? (
        <section className="flex flex-col gap-4" aria-label={m.sign_in_options()}>
          {showsSocial ? (
            <>
              {showGoogle ? (
                <Button
                  variant="outline"
                  size="lg"
                  className="w-full"
                  disabled={socialBusy !== null}
                  onClick={() => void signInWithProvider("google")}
                >
                  <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="#4285F4"
                      d="M23.52 12.27c0-.85-.08-1.68-.22-2.48H12v4.69h6.46a5.52 5.52 0 0 1-2.4 3.62v3.01h3.88c2.27-2.09 3.58-5.17 3.58-8.84z"
                    />
                    <path
                      fill="#34A853"
                      d="M12 24c3.24 0 5.96-1.07 7.94-2.9l-3.88-3.01c-1.07.72-2.45 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.96H1.28v3.11A12 12 0 0 0 12 24z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.28 14.28a7.16 7.16 0 0 1 0-4.56V6.61H1.28a12 12 0 0 0 0 10.78l4-3.11z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12 4.76c1.76 0 3.34.6 4.58 1.79l3.44-3.44C17.95 1.19 15.23 0 12 0A12 12 0 0 0 1.28 6.61l4 3.11C6.23 6.87 8.88 4.76 12 4.76z"
                    />
                  </svg>
                  {socialBusy === "google"
                    ? m.redirecting_to({ provider: "Google" })
                    : m.continue_with({ provider: "Google" })}
                </Button>
              ) : null}
              {showApple ? (
                <Button
                  variant="outline"
                  size="lg"
                  className="w-full"
                  disabled={socialBusy !== null}
                  onClick={() => void signInWithProvider("apple")}
                >
                  <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M17.05 20.28c-.98.95-2.05.88-3.08.4-1.09-.5-2.08-.48-3.24 0-1.44.62-2.2.44-3.06-.4C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.53 4.08zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z"
                    />
                  </svg>
                  {socialBusy === "apple"
                    ? m.redirecting_to({ provider: "Apple" })
                    : m.continue_with({ provider: "Apple" })}
                </Button>
              ) : null}
              {showPasskey ? (
                <Button
                  variant="outline"
                  size="lg"
                  className="w-full"
                  disabled={socialBusy !== null}
                  onClick={() => void signInWithPasskey()}
                >
                  <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {socialBusy === "passkey" ? m.sign_in_passkey_busy() : m.sign_in_passkey()}
                </Button>
              ) : null}
              {showEmailForm ? (
                <div
                  className="flex items-center gap-3 text-xs text-muted-foreground"
                  role="separator"
                >
                  <span className="h-px flex-1 bg-border" />
                  <span>{m.or()}</span>
                  <span className="h-px flex-1 bg-border" />
                </div>
              ) : null}
            </>
          ) : null}
          {showEmailForm ? (
            <form onSubmit={(e) => void sendCode(e)} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="email" className="text-sm font-medium">
                  {m.email_label()}
                </label>
                <input
                  id="email"
                  type="email"
                  required
                  autoFocus={!showsSocial}
                  autoComplete="email"
                  dir="ltr"
                  aria-describedby="email-hint"
                  className={inputClass}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={m.email_placeholder()}
                />
                <p id="email-hint" className="text-xs text-muted-foreground">
                  {m.sign_in_sub()}
                </p>
              </div>
              {turnstileBox}
              <Button
                type="submit"
                size="lg"
                className="w-full"
                disabled={busy || (turnstileNeeded && !turnstileToken)}
              >
                {busy ? m.sending_code() : m.send_code()}
              </Button>
            </form>
          ) : null}
          {focus ? (
            <button
              type="button"
              className={cn(textButtonClass, "self-center")}
              onClick={() => setShowAllMethods(true)}
            >
              {m.other_ways_to_sign_in()}
            </button>
          ) : null}
        </section>
      ) : (
        <section className="flex flex-col gap-4" aria-label={m.verification_code()}>
          <form onSubmit={(e) => void verifyCode(e)} className="flex flex-col gap-4">
            <label htmlFor="otp" className="sr-only">
              {m.six_digit_code()}
            </label>
            <div
              dir="ltr"
              className="relative grid grid-cols-[repeat(3,minmax(0,1fr))_10px_repeat(3,minmax(0,1fr))] gap-1.5 sm:gap-2"
              onClick={() => codeInputRef.current?.focus()}
            >
              {[0, 1, 2].map((idx) => otpBox(idx))}
              <div aria-hidden="true" />
              {[3, 4, 5].map((idx) => otpBox(idx))}
              <input
                ref={codeInputRef}
                id="otp"
                type="text"
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                autoComplete="one-time-code"
                className="absolute inset-0 h-full w-full cursor-text text-base opacity-0"
                value={otp}
                onChange={(e) => handleOtpChange(e.target.value)}
              />
            </div>

            <Button type="submit" size="lg" className="w-full" disabled={busy || otp.length !== 6}>
              {busy ? m.signing_in() : m.verify_and_sign_in()}
            </Button>

            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                className={textButtonClass}
                onClick={() => {
                  resetTurnstile();
                  setStep("email");
                  setError(null);
                  setNotice(null);
                }}
              >
                {m.use_different_email()}
              </button>
              <button
                type="button"
                className={textButtonClass}
                disabled={cooldown > 0 || resending}
                onClick={() => void resendCode()}
              >
                {resending
                  ? m.sending()
                  : cooldown > 0
                    ? m.resend_in({ seconds: formatCount(cooldown) })
                    : m.resend_code()}
              </button>
            </div>

            {turnstileBox}
          </form>
        </section>
      )}

      <LanguagePicker variant="compact" className="self-start" />
    </div>
  );
}
