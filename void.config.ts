import { defineConfig } from "void/config";

export default defineConfig({
  sourceDir: "src",
  routing: { typedRoutes: true },
  head: {
    title: "remy-id",
    htmlAttrs: { lang: "en", "data-theme": "light" },
    meta: [
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { name: "theme-color", content: "#FAF8F4" },
    ],
    link: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
    bodyAttrs: { class: "root" },
  },
  worker: { compatibility_date: "2026-03-24" },
  email: { from: "remy-id <remy-id@ubuntusoftware.net>" },
  cloudflare: {
    observability: { enabled: true },
    routes: [{ pattern: "remy-id.ubuntusoftware.net", custom_domain: true }],
    workers_dev: true,
    preview_urls: true,
  },
});
