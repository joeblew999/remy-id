# Logs and traces at a million people

Status: **building** — code in (2026-12-24); left: deploy, the owner's read-only token (steps below), and a look at
the week's ingestion after the first deploy. Counts and alerts are [metrics-and-keys.md](metrics-and-keys.md)'s
(Analytics Engine); this plan is the log lines and traces only.

## What is logged

One JSON line per event worth finding later, through Void's logger (`void/log`) into Cloudflare Workers Logs, written
by `src/lib/log.ts` at three doors only:

| Door                              | Event (`msg`)                                                                                                        | Fields                                                    |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| The audit door (`src/app/rpc.ts`) | `rpc.change`, one per write or destructive procedure                                                                 | `procedure`, `outcome`, `code`, `durationMs`, `auditId`   |
| `logAudit` (`src/lib/audit.ts`)   | the audit action: `auth.sign_in`, `auth.sign_in_failed`, `auth.otp_sent`, `auth.turnstile_failed`, `keys.published`… | `outcome`, `auditId`, `method` (email-otp, google, apple) |
| The crons (`logJob`)              | `cron.cleanup`, `cron.security_events`, `cron.signing_keys`, one per run                                             | `outcome`, `durationMs`, `counts.*`; on a throw, `error`  |

`outcome` is `ok`, `failed` (the caller's mistake), `refused` (a gate) or `error` (a bug or an outage; logged at error
level, so Workers Issues picks it up). Cloudflare adds `rayId` and `requestId` columns to every line of a request.
Hot paths (token, userinfo, JWKS, session reads) write no audit row and log nothing: their rates and latency are in
Analytics Engine and Cloudflare's Workers metrics. The metrics and the log line of a staff change sit in the same
`close()` of the audit door; sign-in metrics are in `src/auth.ts`'s hooks, sign-in log lines in `logAudit`, which those
hooks call.

**No personal data, and no user ids.** No email address, name, IP, user agent, token, user or session id. Every field
is a short label (else `other`); an error's message and stack have addresses blanked and Drizzle's `params:` (the row's
values) hidden; nothing else of an error is logged. Workers Logs can be read by anyone with Observability Read on the
account, which is wider than Remy ID's staff, so user ids stay out: to follow an event to the person, open its
`auditId` at `/admin/audit` (staff only). Before this change, Void's logger spread a Drizzle error's `params` into the
two audit-door error lines.

## Settings (`void.config.ts` `cloudflare.observability`)

Void passes the object to Cloudflare unchanged on a direct deploy (`@void/deploy-cloudflare` sends it as the Worker's
script settings), so every Workers Logs field works:

- `logs.invocation_logs: false`. One invocation log per request, about 4 KB each on this Worker, carrying the caller's
  IP (`cf-connecting-ip`), city and coordinates, user agent and the query string: OAuth `code`, `state`, `nonce`,
  `redirect_uri`. Checked on the account 2026-12-24. Cloudflare redacts only names with auth/jwt/key/pass/secret/token.
- `logs.head_sampling_rate: 1`. Sampling is per request and drops custom lines too, so a sampled security event would
  be lost; the lines are few enough to keep all.
- `traces` on at `head_sampling_rate: 0.01` (open beta): D1, KV and outbound fetch timings of 1 request in 100. A
  trace's root span has the user agent and city-level location (no IP, per Cloudflare's attribute list);
  `redact_query_string: true` keeps queries out of its URLs (and out of logs).
- `issues.enabled: true`: groups uncaught exceptions, failed invocations, 5xx answers and error lines, without
  invocation logs.

**Cost at a million people** (Workers Paid, from 2026-12-01: 50 GB ingestion and 10 GB-month storage included, then
$0.25/GB and $0.10/GB-month, 7 days kept). Guess: 2–5 million audited events a month at about 1 KB a line (measured:
1.0 KB) = 2–5 GB; crons about 9,000 lines; traces at 1% of 50–100 million requests, about 5 KB each = 2.5–5 GB.
About 5–10 GB a month, inside the included 50 GB: **$0 extra**. With invocation logs on it would be 200–400 GB a month
(about $40–$95 extra), most of it IPs and OAuth codes. If ingestion grows past the allowance, lower
`traces.head_sampling_rate` first.

## Reading them

- `bun run logs` (cli/logs.ts): the SQL API over `logs.workersLogs`, the last hour newest first. Flags: `--since 6h`,
  `--event auth.sign_in_failed` (or `'auth.*'`), `--level error`, `--outcome failed`, `--procedure clients.update`,
  `--counts`, `--worker remy-id-staging`, `--limit`, `--json`. Never prints the token.
- `bun run logs:tail`: Void's live tail (`void project logs`), every line as it happens, no history.
- The dashboard: Workers & Pages → remy-id → Observability (Logs, Traces, Issues).

The Workers Observability query API (`/workers/observability/telemetry/query`) needs Observability **Write**, so the
script uses the SQL API, which a read-only token can use.

## The owner's read-only token

`bun run logs` uses `CLOUDFLARE_API_TOKEN` (the deploy token) until this exists. A token that can only read logs:

1. Cloudflare dashboard → My Profile → API Tokens → Create Token → Create Custom Token.
2. Name: `remy-id observability read`.
3. Permissions: Account · **Observability** · Read. (If `bun run logs` then answers 403, add Account · Account
   Analytics · Read.)
4. Account Resources: Include → the account Remy ID runs in (only that one). Optionally a client IP filter and an end
   date.
5. Create, and copy the token once.
6. In the nodewarden repo: `mise run vault:set CLOUDFLARE_OBSERVABILITY_TOKEN --folder Shared` and paste it.
   (`fnox.toml` already names it, `if_missing = "ignore"`.)
7. `bun run logs -- --since 1h` prints `(CLOUDFLARE_OBSERVABILITY_TOKEN)` in its first line.

For a person instead of a script: Manage Account → Members → their role → **Observability Read** (new on 2026-12-21;
no Admin or Workers rights needed).

## Not for Remy ID

Agent Traces (the `otlp` binding, removing `observability.agents`) are for Agents SDK apps with LLM calls. Remy ID
has neither, and a Void platform deploy refuses `otlp`; nothing to add.

## Open

- [ ] Deploy, then `bun run logs -- --counts --since 1d` shows `rpc.change`, `auth.*` and `cron.*` lines and no
      invocation logs.
- [ ] The owner creates the read-only token (above).
- [ ] After a week: Observability → usage. If ingestion is far above the guess, look at which `msg` is loudest
      (`--counts`).
