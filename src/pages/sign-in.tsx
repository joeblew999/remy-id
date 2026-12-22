import { useEffect, useRef, useState, type FormEvent } from "react";
import { authClient } from "../lib/auth-client";

const KNOWN_APPS: Record<string, string> = {
  "remy-workforce": "Remy Workforce",
  "remy-remotion": "Remy Remotion",
  "remy-social": "Remy Social",
  "remy-sport": "Remy Sport",
};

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

export default function SignInPage() {
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [appName, setAppName] = useState<string | null>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setAppName(readAppName());
  }, []);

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

  async function sendCode(e: FormEvent) {
    e.preventDefault();
    const cleanEmail = email.trim();
    if (!cleanEmail) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await authClient.emailOtp.sendVerificationOtp({
      email: cleanEmail,
      type: "sign-in",
    });
    setBusy(false);
    if (res.error) {
      setError(res.error.message ?? "Could not send a sign-in code. Please try again.");
      return;
    }
    setOtp("");
    setCooldown(30);
    setStep("code");
  }

  async function resendCode() {
    if (cooldown > 0 || resending) {
      return;
    }
    setResending(true);
    setError(null);
    setNotice(null);
    const res = await authClient.emailOtp.sendVerificationOtp({
      email: email.trim(),
      type: "sign-in",
    });
    setResending(false);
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
      setError(res.error.message ?? "Invalid or expired code. Check the latest email and try again.");
      return;
    }
    // If no OAuth authorization redirect was triggered by oauthProviderClient, go to /account.
    if (window.location.pathname === "/sign-in" && !window.location.search.includes("sig=")) {
      window.location.assign("/account");
    }
  }

  function handleOtpChange(raw: string) {
    const digits = raw.replace(/\D/g, "").slice(0, 6);
    setOtp(digits);
    if (error) {
      setError(null);
    }
  }

  const activeIndex = Math.min(otp.length, 5);

  return (
    <>
      <div className="auth-header-block">
        <span className="auth-eyebrow">
          <span className="auth-eyebrow-dot" />
          {appName ? `Continuing to ${appName}` : "Passwordless sign-in"}
        </span>
        <h1 className="auth-h1">{step === "email" ? "Sign in to Remy" : "Check your email"}</h1>
        <p className="auth-lead">
          {step === "email"
            ? "Enter your email address and we will send a 6-digit code to sign you in."
            : (
              <>
                We sent a 6-digit code to <strong>{email.trim()}</strong>.
              </>
            )}
        </p>
      </div>

      {step === "email" ? (
        <section className="step" aria-label="Step 1: Email">
          <div className="step-head">
            <span className="step-n">01</span>
            <span>Your email address</span>
          </div>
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
                autoFocus
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
              />
            </div>
            <button type="submit" disabled={busy} className="btn primary lg full">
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

            <button type="submit" disabled={busy || otp.length !== 6} className="btn primary lg full">
              {busy ? "Verifying..." : "Verify and sign in"}
            </button>

            <div className="code-footer-actions">
              <button
                type="button"
                className="link-btn"
                onClick={() => {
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
