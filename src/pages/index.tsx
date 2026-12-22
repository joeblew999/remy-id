export default function HomePage() {
  return (
    <main style={{ maxWidth: 420, margin: "4rem auto", padding: "0 1rem", fontFamily: "system-ui, sans-serif" }}>
      <h1>Remy ID</h1>
      <p style={{ color: "#555" }}>One passwordless email sign-in for Remy apps.</p>
      <div style={{ display: "flex", gap: "0.75rem", marginTop: "1.5rem" }}>
        <a href="/sign-in">Sign in</a>
        <a href="/account">Account</a>
      </div>
    </main>
  );
}
