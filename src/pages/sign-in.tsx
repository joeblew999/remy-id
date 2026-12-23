import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { authClient } from "../lib/auth-client";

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
    document.head.appendChild(script);
  });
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
  const [appName, setAppName] = useState<string | null>(null);
  const [turnstileSiteKey, setTurnstileSiteKey] = useState<string | null>(null);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [appleEnabled, setAppleEnabled] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState<string>("");
  const codeInputRef = useRef<HTMLInputElement>(null);
  const turnstileBoxRef = useRef<HTMLDivElement>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);

  const hasSocial = googleEnabled || appleEnabled;

  useEffect(() => {
    setAppName(readAppName());
    void fetch("/api/config")
      .then((r) =>
        r.ok
          ? (r.json() as Promise<{
              turnstileSiteKey?: string | null;
              googleEnabled?: boolean;
              appleEnabled?: boolean;
            }>)
          : { turnstileSiteKey: null, googleEnabled: false, appleEnabled: false },
      )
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
    const res = await authClient.signIn.social({
      provider,
      callbackURL: window.location.search.includes("sig=") ? callbackURL : "/account",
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
  const socialLead =
    googleEnabled && appleEnabled
      ? "Sign in with Google, Apple, or get a 6-digit code by email."
      : googleEnabled
        ? "Sign in with Google or get a 6-digit code by email."
        : appleEnabled
          ? "Sign in with Apple or get a 6-digit code by email."
          : "Enter your email address and we will send a 6-digit code to sign you in.";

  return (
    <>
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          {appName ? `Continuing to ${appName}` : "Passwordless sign-in"}
        </span>
        <h1 className="auth-h1">{step === "email" ? "Sign in to Remy" : "Check your email"}</h1>
        <p className="auth-lead">
          {step === "email" ? (
            socialLead
          ) : (
            <>
              We sent a 6-digit code to <strong>{email.trim()}</strong>.
            </>
          )}
        </p>
      </div>

      {step === "email" ? (
        <section className="step" aria-label="Sign in options">
          {hasSocial ? (
            <div className="social-block">
              {googleEnabled ? (
                <button
                  type="button"
                  className="btn btn-google lg full"
                  disabled={socialBusy !== null}
                  onClick={() => void signInWithProvider("google")}
                >
                  <svg className="google-icon" viewBox="0 0 24 24" aria-hidden="true">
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
                </button>
              ) : null}
              {appleEnabled ? (
                <button
                  type="button"
                  className="btn btn-google lg full"
                  disabled={socialBusy !== null}
                  onClick={() => void signInWithProvider("apple")}
                >
                  <svg className="google-icon" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M17.05 20.28c-.98.95-2.05.88-3.08.4-1.09-.5-2.08-.48-3.24 0-1.44.62-2.2.44-3.06-.4C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.53 4.08zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z"
                    />
                  </svg>
                  {socialBusy === "apple" ? "Redirecting to Apple..." : "Continue with Apple"}
                </button>
              ) : null}
              <div className="or-divider" role="separator">
                <span>or</span>
              </div>
            </div>
          ) : (
            <div className="step-head">
              <span className="step-n">01</span>
              <span>Your email address</span>
            </div>
          )}
          <form onSubmit={sendCode} className="form">
            <div className="field">
              <label htmlFor="email" className="flabel">
                Email
              </label>
              <input
                id="email"
                className="input"
                type="email"
                required
                autoFocus={!hasSocial}
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
              />
            </div>
            {turnstileSiteKey ? (
              <div className="turnstile-wrap">
                <div ref={turnstileBoxRef} aria-label="Verification check" />
              </div>
            ) : null}
            <button
              type="submit"
              disabled={busy || Boolean(turnstileSiteKey && !turnstileToken)}
              className="btn primary lg full"
            >
              {busy ? "Sending code..." : "Send sign-in code"}
            </button>
          </form>
        </section>
      ) : (
        <section className="step" aria-label="Step 2: Verification code">
          <div className="step-head">
            <span className="step-n">02</span>
            <span>Enter 6-digit code</span>
          </div>
          <form onSubmit={verifyCode} className="form">
            <label htmlFor="otp" className="flabel">
              One-time code
            </label>
            <div className="cboxes" onClick={() => codeInputRef.current?.focus()}>
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className={`cbox${otp[idx] ? " cbox-fill" : ""}${activeIndex === idx ? " cbox-on" : ""}`}
                >
                  {otp[idx] ?? ""}
                </div>
              ))}
              <div aria-hidden="true" />
              {[3, 4, 5].map((idx) => (
                <div
                  key={idx}
                  className={`cbox${otp[idx] ? " cbox-fill" : ""}${activeIndex === idx ? " cbox-on" : ""}`}
                >
                  {otp[idx] ?? ""}
                </div>
              ))}
              <input
                ref={codeInputRef}
                id="otp"
                className="cinput"
                type="text"
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                autoComplete="one-time-code"
                value={otp}
                onChange={(e) => handleOtpChange(e.target.value)}
                aria-label="6-digit sign-in code"
              />
            </div>

            <button
              type="submit"
              disabled={busy || otp.length !== 6}
              className="btn primary lg full"
            >
              {busy ? "Verifying..." : "Verify and sign in"}
            </button>

            {turnstileSiteKey ? (
              <div className="turnstile-wrap">
                <div ref={turnstileBoxRef} aria-label="Verification check" />
              </div>
            ) : null}

            <div className="code-footer-actions">
              <button
                type="button"
                className="link-btn"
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
                className="link-btn"
                disabled={cooldown > 0 || resending}
                onClick={resendCode}
              >
                {resending ? "Sending..." : cooldown > 0 ? `Resend in ${cooldown}s` : "Resend code"}
              </button>
            </div>
          </form>
        </section>
      )}

      {notice && <p className="notice">{notice}</p>}
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
