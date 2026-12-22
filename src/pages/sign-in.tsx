import { useState, type FormEvent } from "react";
import { authClient } from "../lib/auth-client";

export default function SignInPage() {
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function sendCode(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await authClient.emailOtp.sendVerificationOtp({
      email: email.trim(),
      type: "sign-in",
    });
    setBusy(false);
    if (res.error) {
      setError(res.error.message ?? "Could not send code.");
      return;
    }
    setStep("code");
  }

  async function verifyCode(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await authClient.signIn.emailOtp({
      email: email.trim(),
      otp: otp.trim(),
    });
    setBusy(false);
    if (res.error) {
      setError(res.error.message ?? "Invalid or expired code.");
      return;
    }
    // If no OAuth authorization redirect was triggered by oauthProviderClient, go to /account.
    if (window.location.pathname === "/sign-in" && !window.location.search.includes("sig=")) {
      window.location.assign("/account");
    }
  }

  return (
    <main style={{ maxWidth: 420, margin: "4rem auto", padding: "0 1rem", fontFamily: "system-ui, sans-serif" }}>
      <h1>Sign in to Remy</h1>
      {step === "email" ? (
        <form onSubmit={sendCode} style={{ display: "grid", gap: "0.75rem", marginTop: "1rem" }}>
          <label htmlFor="email">Email address</label>
          <input
            id="email"
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            style={{ padding: "0.5rem" }}
          />
          <button type="submit" disabled={busy} style={{ padding: "0.6rem" }}>
            {busy ? "Sending..." : "Send sign-in code"}
          </button>
        </form>
      ) : (
        <form onSubmit={verifyCode} style={{ display: "grid", gap: "0.75rem", marginTop: "1rem" }}>
          <p style={{ color: "#555" }}>We sent a 6-digit code to {email}.</p>
          <label htmlFor="otp">6-digit code</label>
          <input
            id="otp"
            type="text"
            inputMode="numeric"
            pattern="[0-9]{6}"
            maxLength={6}
            required
            autoComplete="one-time-code"
            value={otp}
            onChange={(e) => setOtp(e.target.value)}
            placeholder="123456"
            style={{ padding: "0.5rem", letterSpacing: "0.2em" }}
          />
          <button type="submit" disabled={busy} style={{ padding: "0.6rem" }}>
            {busy ? "Checking..." : "Sign in"}
          </button>
          <button type="button" onClick={() => setStep("email")} style={{ padding: "0.4rem" }}>
            Use a different email
          </button>
        </form>
      )}
      {error && <p style={{ color: "#b91c1c", marginTop: "0.75rem" }}>{error}</p>}
    </main>
  );
}
