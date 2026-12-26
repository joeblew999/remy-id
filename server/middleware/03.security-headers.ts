// Security headers on everything the Worker answers (pages, API, discovery). A middleware with
// `paths`, not `routing.headers` in void.config.ts or a public/_headers file: either turns off
// Void's static file bypass, so Cloudflare would start the Worker for every hashed asset (Void's
// asset-worker-bypass; guide/edge/static-assets.md), and `_headers` never reaches Worker responses.
// Sign-in, consent, account and admin carry codes, client ids and states: never framed, never stored.
import { defineMiddleware } from "void";

// Literal, without `satisfies MiddlewarePaths`: /api/auth is Better Auth's (served by Void), not a
// generated route, so the check would refuse it.
export const paths = [
  "/",
  "/sign-in",
  "/consent",
  "/account",
  "/admin/**",
  "/docs",
  "/docs/**",
  "/health",
  "/api/**",
  "/.well-known/**",
];

const PRIVATE_PAGE = /^\/(?:sign-in|consent|account|admin(?:\/.*)?)$/;

export default defineMiddleware(async (c, next) => {
  await next();
  c.header("Referrer-Policy", "same-origin");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Strict-Transport-Security", "max-age=31536000");
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  c.header("X-Frame-Options", "DENY");
  if (PRIVATE_PAGE.test(c.req.path)) {
    c.header("Cache-Control", "no-store");
  } else if (c.req.path.startsWith("/api/rpc")) {
    c.header("Cache-Control", "private, no-store");
  }
});
