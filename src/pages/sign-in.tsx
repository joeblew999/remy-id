import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import { Button } from "../components/ui/button";
import { authClient } from "../lib/auth-client";
import { cn } from "../lib/utils";

const KNOWN_APPS: Record<string, string> = {
  "remy-workforce": "Remy Workforce",
  "remy-remotion": "Remy Remotion",
  "remy-social": "Remy Social",
  "remy-sport": "Remy Sport",
};

interface TurnstileApi {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      theme?: "light" | "dark" | "auto";
      size?: "normal" | "compact" | "flexible";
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

interface PublicConfig {
  turnstileSiteKey?: string | null;
  /** False when an admin turned 6-digit email codes off (setup.remove "email-otp"). */
  emailOtpEnabled?: boolean;
  googleEnabled?: boolean;
  appleEnabled?: boolean;
}

async function loadPublicConfig(): Promise<PublicConfig> {
  const res = await fetch("/api/config");
  if (!res.ok) {
    return {};
  }
  const cfg: PublicConfig = await res.json();
  return cfg;
}

const noopSubscribe = () => () => {};

function readAppName(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  const clientId = new URLSearchParams(window.location.search).get("client_id")?.trim();
  if (!clientId) {
    return null;
  }
  return KNOWN_APPS[clientId] ?? clientId;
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

/** Plain words for the error codes social sign-in can come back with. */
function socialErrorMessage(code: string): string {
  if (code === "access_denied") {
    return "Sign-in was cancelled. Try again, or use a 6-digit email code.";
  }
  if (code === "state_mismatch" || code === "please_restart_the_process") {
    return "That sign-in took too long or was opened in another tab. Please start again.";
  }
  return `Sign-in didn't complete (${code.replaceAll("_", " ")}). Try again, or use a 6-digit email code.`;
}

export default function SignInPage() {
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [socialBusy, setSocialBusy] = useState<"google" | "apple" | null>(null);
  const [resending, setResending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The OAuth request's client_id (from the URL); null during server render.
  const appName = useSyncExternalStore(noopSubscribe, readAppName, () => null);
  const [turnstileSiteKey, setTurnstileSiteKey] = useState<string | null>(null);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [appleEnabled, setAppleEnabled] = useState(false);
  // On until /api/config says otherwise, so the usual form never flickers away.
  const [emailOtpEnabled, setEmailOtpEnabled] = useState(true);
  const [turnstileToken, setTurnstileToken] = useState<string>("");
  const codeInputRef = useRef<HTMLInputElement>(null);
  const turnstileBoxRef = useRef<HTMLDivElement>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);

  const hasSocial = googleEnabled || appleEnabled;

  // Coming back from Google/Apple (or Better Auth) with ?error=<code>: say what happened plainly.
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get("error");
    if (code) {
      setError(socialErrorMessage(code));
    }
  }, []);

  useEffect(() => {
    void loadPublicConfig()
      .then((cfg) => {
        if (cfg.turnstileSiteKey) {
          setTurnstileSiteKey(cfg.turnstileSiteKey);
        }
        if (cfg.googleEnabled) {
          setGoogleEnabled(true);
        }
        if (cfg.appleEnabled) {
          setAppleEnabled(true);
        }
        if (cfg.emailOtpEnabled === false) {
          setEmailOtpEnabled(false);
        }
      })
      .catch(() => {
        // Optional providers.
      });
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
    const res = await authClient.signIn.social({
      provider,
      callbackURL: window.location.search.includes("sig=") ? callbackURL : "/account",
      errorCallbackURL: `${errorUrl.pathname}${errorUrl.search}`,
    });
    if (res?.error) {
      setSocialBusy(null);
      setError(
        res.error.message ??
          `Could not start ${provider === "apple" ? "Apple" : "Google"} sign-in.`,
      );
    }
  }

  async function sendCode(e: FormEvent) {
    e.preventDefault();
    const cleanEmail = email.trim();
    if (!cleanEmail) {
      return;
    }
    if (turnstileSiteKey && !turnstileToken) {
      setError("Please complete the verification check first.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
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
      setError(res.error.message ?? "Could not send a sign-in code. Please try again.");
      return;
    }
    setTurnstileToken("");
    setOtp("");
    setCooldown(30);
    setStep("code");
  }

  async function resendCode() {
    if (cooldown > 0 || resending) {
      return;
    }
    if (turnstileSiteKey && !turnstileToken) {
      setError("Please complete the verification check below to resend a code.");
      return;
    }
    setResending(true);
    setError(null);
    setNotice(null);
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
      setError(res.error.message ?? "Could not resend the code.");
      return;
    }
    setCooldown(30);
    setNotice("A new 6-digit code has been sent.");
    codeInputRef.current?.focus();
  }

  async function verifyCode(e: FormEvent) {
    e.preventDefault();
    if (otp.length !== 6) {
      setError("Enter all 6 digits from your email.");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await authClient.signIn.emailOtp({
      email: email.trim(),
      otp: otp.trim(),
    });
    setBusy(false);
    if (res.error) {
      setError(
        res.error.message ?? "Invalid or expired code. Check the latest email and try again.",
      );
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
  const inputClass =
    "h-10 w-full rounded-md border border-input bg-background px-3 text-base shadow-xs outline-none transition-[color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 sm:text-sm";
  const textButtonClass =
    "inline-flex h-8 cursor-pointer items-center rounded-sm text-sm text-muted-foreground underline underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:no-underline";
  const turnstileBox = turnstileSiteKey ? (
    <div className="flex min-h-16 w-full items-center justify-center">
      <div
        ref={turnstileBoxRef}
        className="flex w-full justify-center"
        aria-label="Verification check"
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
          {step === "email" ? "Sign in to Remy" : "Check your email"}
        </h1>
        {step === "code" ? (
          <p className="text-sm text-muted-foreground">
            We sent a 6-digit code to{" "}
            <span className="font-medium break-all text-foreground">{email.trim()}</span>.
          </p>
        ) : appName ? (
          <p className="text-sm text-muted-foreground">
            to continue to <span className="font-medium text-foreground">{appName}</span>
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
        </p>
      ) : null}

      {step === "email" && !emailOtpEnabled && !hasSocial ? (
        <section
          role="status"
          className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/40 px-3.5 py-3 text-sm"
        >
          <p className="font-medium text-foreground">Sign-in is temporarily unavailable</p>
          <p className="text-muted-foreground">
            Please try again later, or contact the Remy team if you need access now.
          </p>
        </section>
      ) : step === "email" ? (
        <section className="flex flex-col gap-4" aria-label="Sign in options">
          {hasSocial ? (
            <>
              {googleEnabled ? (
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
                  {socialBusy === "google" ? "Redirecting to Google..." : "Continue with Google"}
                </Button>
              ) : null}
              {appleEnabled ? (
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
                  {socialBusy === "apple" ? "Redirecting to Apple..." : "Continue with Apple"}
                </Button>
              ) : null}
              {emailOtpEnabled ? (
                <div
                  className="flex items-center gap-3 text-xs text-muted-foreground"
                  role="separator"
                >
                  <span className="h-px flex-1 bg-border" />
                  <span>or</span>
                  <span className="h-px flex-1 bg-border" />
                </div>
              ) : null}
            </>
          ) : null}
          {emailOtpEnabled ? (
            <form onSubmit={(e) => void sendCode(e)} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="email" className="text-sm font-medium">
                  Email
                </label>
                <input
                  id="email"
                  type="email"
                  required
                  autoFocus={!hasSocial}
                  autoComplete="email"
                  aria-describedby="email-hint"
                  className={inputClass}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                />
                <p id="email-hint" className="text-xs text-muted-foreground">
                  {"We'll email you a 6-digit code. No password needed."}
                </p>
              </div>
              {turnstileBox}
              <Button
                type="submit"
                size="lg"
                className="w-full"
                disabled={busy || Boolean(turnstileSiteKey && !turnstileToken)}
              >
                {busy ? "Sending code..." : "Send sign-in code"}
              </Button>
            </form>
          ) : null}
        </section>
      ) : (
        <section className="flex flex-col gap-4" aria-label="Verification code">
          <form onSubmit={(e) => void verifyCode(e)} className="flex flex-col gap-4">
            <label htmlFor="otp" className="sr-only">
              6-digit sign-in code
            </label>
            <div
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
              {busy ? "Verifying..." : "Verify and sign in"}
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
                Use a different email
              </button>
              <button
                type="button"
                className={textButtonClass}
                disabled={cooldown > 0 || resending}
                onClick={() => void resendCode()}
              >
                {resending ? "Sending..." : cooldown > 0 ? `Resend in ${cooldown}s` : "Resend code"}
              </button>
            </div>

            {turnstileBox}
          </form>
        </section>
      )}
    </div>
  );
}
