import { existsSync, readFileSync } from "node:fs";
import { defineConfig } from "void/config";
import {
  WORKER_TARGET_VAR,
  cloudflareTargetConfig,
  deployTarget,
  targetRateLimits,
} from "./src/lib/deploy-targets";
import {
  EMPTY_INSTANCE_STATE,
  instanceStateFile,
  parseInstanceState,
} from "./src/lib/instance-state";

// The target (AGENTS.md "Staging: deploy there first"): the fnox profile sets REMY_ID_TARGET, and
// src/lib/deploy-targets.ts derives each target's Worker, domain, D1, KV, rate-limit namespaces,
// Analytics Engine dataset and email sender from the instance (remy-id.instance.json) and its
// name. The D1 and KV ids are the ones those names resolve to on Cloudflare, from the instance's
// state (instance-state/, written by the Setup CLI; src/lib/instance-state.ts says why every
// command needs them).
const target = deployTarget(process.env.REMY_ID_TARGET);
const stateFile = new URL(`./${instanceStateFile()}`, import.meta.url);
const state = existsSync(stateFile)
  ? parseInstanceState(readFileSync(stateFile, "utf8"))
  : EMPTY_INSTANCE_STATE;

export default defineConfig({
  sourceDir: "src",
  routing: {
    typedRoutes: true,
    alwaysUseHttps: true,
    // No ISR: every page carries the CSP nonce, so Void renders each one per request anyway (it says
    // so at deploy for the /docs pages), and an ISR cache would be one more KV namespace per target
    // that nothing reads and the Setup CLI would have to make and remove.
    isr: false,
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
    // Each page's head() names it (translated on the public pages, English on staff pages); the
    // tab reads "<page> · Remy ID", and "Remy ID" alone where a page names nothing.
    title: "Remy ID",
    titleTemplate: "%s · Remy ID",
    htmlAttrs: { lang: "en", "data-theme": "light" },
    meta: [
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { name: "theme-color", content: "#ffffff" },
    ],
    link: [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }],
    bodyAttrs: { class: "root" },
  },
  worker: {
    compatibility_date: "2026-03-24",
    // The Worker knows which target it is (src/lib/worker-site.ts): for a request to a host that
    // isn't one of the instance's (a local dev server), it answers as this target.
    vars: { [WORKER_TARGET_VAR]: target.name },
  },
  // The target's sender (src/lib/deploy-targets.ts `sender`; AGENTS.md "Email sender"). A new
  // sending domain must read ready in `bun run email:status` before it deploys: until then
  // `bun run deploy` (--require-email) uploads nothing and the live Worker keeps its sender.
  email: { from: target.sender },
  // D1 read replicas (plans/typed-data.md): sessions and bookmarks in src/middleware/00.database.ts.
  database: { readReplication: true },
  cloudflare: {
    // Workers Logs and traces (plans/observability.md; Void hands this to Cloudflare as it is).
    // Logs: only Remy ID's own lines (src/lib/log.ts), every one kept (sampling would drop
    // security events too). Invocation logs are off: one per request, each with the caller's IP,
    // location, user agent and the URL's query (OAuth codes and states); request counts, errors
    // and CPU are in Workers metrics and Analytics Engine (src/lib/metrics.ts). Traces: 1 request
    // in 100, URLs without their query. Issues groups uncaught exceptions, failed invocations, 5xx
    // answers and error lines (it needs neither invocation logs nor traces).
    observability: {
      enabled: true,
      redact_query_string: true,
      logs: { enabled: true, invocation_logs: false, head_sampling_rate: 1, persist: true },
      traces: { enabled: true, head_sampling_rate: 0.01, persist: true },
      issues: { enabled: true },
    },
    // Sign-in, token and staff-change counts (src/lib/metrics.ts; guide/analytics-engine.md):
    // Cloudflare creates the dataset on the first write. Queries: plans/metrics-and-keys.md.
    // Each target writes to its own dataset (staging: remy_id_auth_staging).
    analytics_engine_datasets: [{ binding: "AUTH_EVENTS", dataset: target.dataset }],
    // The Worker's name, custom domain, D1 database and KV namespace, all set here so that
    // void.lock.json, which holds whichever target ran last, can't fill one in from the other.
    ...cloudflareTargetConfig(target, state.cloudflareIds[target.name]),
    workers_dev: false,
    preview_urls: false,
    // Rate limits on /api/auth/* (src/middleware/00.auth-rate-limit.ts), keyed by client id, email
    // address, access token or IP. The same list, with the reasons, is AUTH_LIMITERS in
    // src/lib/auth-rate-limits.ts (tests/auth-rate-limits.test.ts fails on drift). Staging counts in
    // namespaces of its own (targetRateLimits).
    ratelimits: targetRateLimits(target, [
      { name: "AUTH_IP_LIMITER", namespace_id: "1001", simple: { limit: 1000, period: 60 } },
      {
        name: "AUTH_CODE_SEND_EMAIL_LIMITER",
        namespace_id: "1002",
        simple: { limit: 3, period: 60 },
      },
      {
        name: "AUTH_CODE_SEND_IP_LIMITER",
        namespace_id: "1003",
        simple: { limit: 60, period: 60 },
      },
      {
        name: "AUTH_CODE_CHECK_EMAIL_LIMITER",
        namespace_id: "1004",
        simple: { limit: 10, period: 60 },
      },
      { name: "OAUTH_CLIENT_LIMITER", namespace_id: "1005", simple: { limit: 10_000, period: 60 } },
      { name: "OAUTH_BEARER_LIMITER", namespace_id: "1006", simple: { limit: 300, period: 60 } },
      { name: "OAUTH_REGISTER_LIMITER", namespace_id: "1007", simple: { limit: 5, period: 60 } },
      { name: "HEALTH_DEEP_LIMITER", namespace_id: "1008", simple: { limit: 10, period: 60 } },
    ]),
  },
});
