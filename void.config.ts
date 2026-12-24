import { defineConfig } from "void/config";

export default defineConfig({
  sourceDir: "src",
  routing: {
    typedRoutes: true,
    alwaysUseHttps: true,
    // Sign-in and consent pages carry codes, client ids and states in their URLs: never send them to
    // another site, never sniff, always HTTPS.
  },
  // Void's nonce-based policy (guide/pages-routing/content-security-policy.md), report-only until the
  // reports at /_void/csp-report are quiet. Turnstile runs in Cloudflare's frame; no site may frame
  // Remy ID (the consent page above all).
  csp: {
    reportOnly: true,
    directives: {
      frameSrc: ["https://challenges.cloudflare.com"],
      frameAncestors: ["'none'"],
    },
  },
  head: {
    title: "remy-id",
    htmlAttrs: { lang: "en", "data-theme": "light" },
    meta: [
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { name: "theme-color", content: "#ffffff" },
    ],
    link: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
    bodyAttrs: { class: "root" },
  },
  worker: { compatibility_date: "2026-03-24" },
  email: { from: "remy-id <remy-id@ubuntusoftware.net>" },
  // D1 read replicas (plans/typed-data.md): sessions and bookmarks in src/middleware/00.database.ts.
  database: { readReplication: true },
  cloudflare: {
    observability: { enabled: true },
    routes: [{ pattern: "remy-id.ubuntusoftware.net", custom_domain: true }],
    workers_dev: true,
    preview_urls: true,
  },
});
