import { useEffect, useState } from "react";
import { authClient } from "../lib/auth-client";

export default function AccountPage() {
  const [email, setEmail] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    void authClient.getSession().then((res) => {
      setEmail(res.data?.user.email ?? null);
      setLoading(false);
    });
  }, []);

  async function signOut() {
    await authClient.signOut();
    window.location.assign("/sign-in");
  }

  return (
    <main style={{ maxWidth: 420, margin: "4rem auto", padding: "0 1rem", fontFamily: "system-ui, sans-serif" }}>
      <h1>Account</h1>
      {loading ? (
        <p>Loading...</p>
      ) : email ? (
        <>
          <p>Signed in as <strong>{email}</strong></p>
          <button type="button" onClick={signOut} style={{ padding: "0.6rem 1rem", marginTop: "1rem" }}>
            Sign out
          </button>
        </>
      ) : (
        <p>
          Not signed in. <a href="/sign-in">Sign in</a>
        </p>
      )}
    </main>
  );
}
