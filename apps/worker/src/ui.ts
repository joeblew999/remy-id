// Clean, dependency-free Web UI for the Remy ID Worker (works alongside `apps/mobile`).
import type { Env } from "./auth";

export function renderHomePage(env: Env, hasSession: boolean, notice: string | null): Response {
  const issuer = env.REMY_ID_ISSUER.replace(/\/+$/, "");
  const audience = env.REMY_ID_AUDIENCE;
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Remy ID Worker — Web + Mobile API</title>
  <style>
    :root { color-scheme: light dark; }
    body { font: 15px/1.6 system-ui, -apple-system, sans-serif; max-width: 720px; margin: 2.5rem auto; padding: 0 1.25rem; }
    h1 { font-size: 1.5rem; margin: 0 0 0.25rem; }
    .meta { opacity: 0.75; font-size: 13px; margin-bottom: 1.25rem; }
    .row { display: flex; gap: 0.6rem; flex-wrap: wrap; margin: 1.25rem 0; }
    a.btn, button { padding: 0.6rem 1rem; border-radius: 8px; border: 1px solid currentColor; background: transparent; color: inherit; font: inherit; text-decoration: none; cursor: pointer; }
    a.primary { background: #111; color: #fff; border-color: #111; }
    pre { padding: 1rem; border-radius: 8px; border: 1px solid rgba(128,128,128,0.25); overflow-x: auto; font-size: 13px; }
    code { font-family: ui-monospace, SFMono-Regular, monospace; }
  </style>
</head>
<body>
  <h1>Remy ID Worker</h1>
  <div class="meta">
    Web (HttpOnly PKCE + auto-refresh) &amp; Mobile (<code>Authorization: Bearer</code>) backend.<br/>
    Issuer: <code>${issuer}</code> · Audience: <code>${audience}</code>
  </div>
  <div class="row">
    <a class="btn primary" href="/login">Sign in with Remy ID</a>
    <button id="me">GET /api/me</button>
    <a class="btn" href="/logout">Sign out</a>
  </div>
  <pre id="out">${notice ? notice.replaceAll("<", "&lt;") : hasSession ? "Signed in — loading /api/me..." : 'Not signed in. Click "Sign in with Remy ID" or "GET /api/me" (returns 401).'}</pre>
  <script type="module">
    const out = document.getElementById("out");
    async function loadMe() {
      const res = await fetch("/api/me");
      const data = await res.json();
      out.textContent = "GET /api/me -> HTTP " + res.status + "\\n\\n" + JSON.stringify(data, null, 2);
    }
    document.getElementById("me").onclick = () => void loadMe();
    if (${JSON.stringify(hasSession && !notice)}) { void loadMe(); }
  </script>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
