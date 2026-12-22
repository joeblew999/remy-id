import { useState } from "react";
import { authClient } from "../lib/auth-client";

export default function ConsentPage() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function decide(accept: boolean) {
    setBusy(true);
    setError(null);
    const res = await authClient.oauth2.consent({ accept });
    setBusy(false);
    if (res.error) {
      setError(res.error.message ?? "Could not record your choice.");
      return;
    }
    if (res.data?.redirect && res.data.uri) {
      window.location.assign(res.data.uri);
    }
  }

  return (
    <main style={{ maxWidth: 420, margin: "4rem auto", padding: "0 1rem", fontFamily: "system-ui, sans-serif" }}>
      <h1>Authorize app</h1>
      <p style={{ color: "#555" }}>
        This Remy app is requesting access to your basic identity (ID, name, and verified email).
      </p>
      <div style={{ display: "flex", gap: "0.75rem", marginTop: "1.5rem" }}>
        <button type="button" disabled={busy} onClick={() => decide(true)} style={{ padding: "0.6rem 1.2rem" }}>
          Allow
        </button>
        <button type="button" disabled={busy} onClick={() => decide(false)} style={{ padding: "0.6rem 1.2rem" }}>
          Deny
        </button>
      </div>
      {error && <p style={{ color: "#b91c1c", marginTop: "0.75rem" }}>{error}</p>}
    </main>
  );
}
