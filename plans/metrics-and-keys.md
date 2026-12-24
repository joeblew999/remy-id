# Metrics, alerts and signing keys

Status: **building** — Built and tested locally: Analytics Engine metrics, the health job that emails staff, scheduled key rotation and `keys.revoke` (contract and CLI; never on MCP). Left: deploy; the UI (a health card and a "Revoke now" button on the admin pages, held back this round); a read-only Analytics Engine token for dashboards.

For a provider sized for a million people (gap review items 4 and 5): staff learn that sign-in is breaking before people tell them, and a signing key can be rotated on schedule or thrown away at once.

## 1. Metrics (Analytics Engine)

`src/lib/metrics.ts` writes one data point per event to the `AUTH_EVENTS` binding (dataset `remy_id_auth`, `void.config.ts`). `writeDataPoint` is not awaited and never throws; without the binding (dev, tests, before the first deploy) nothing is written.

**Counts and labels only.** No email address, user or session id, IP or user agent. A label that doesn't look like one (an `@`, spaces, over 64 characters) is written as `other`. The client is the app's public OAuth client id; the country is Cloudflare's two-letter code.

| Column  | Value                                                                                      |
| ------- | ------------------------------------------------------------------------------------------ |
| index1  | event (sampling is per event)                                                              |
| blob1   | event: `sign_in`, `code_send`, `token`, `refused`, `admin_change`, `http`                  |
| blob2   | kind: method (`email-otp`, `google`, `apple`), grant type, gate, procedure, route          |
| blob3   | outcome: `success`, `failure`, `refused`                                                   |
| blob4   | reason: `invalid_grant`, `TURNSTILE_FAILED`, `redirect`, `rate_limit`, `NOT_FOUND`, `500`… |
| blob5   | client (public OAuth client id)                                                            |
| blob6   | country                                                                                    |
| double1 | latency in ms (`http` only)                                                                |
| double2 | HTTP status (`http` only)                                                                  |

Where they come from: `src/auth.ts` hooks (sign-ins, code sends, `/oauth2/token` by grant type, refusals by gate: `disabled`, `app_resource`, `staff_only`, `test_sign_in`, `codes_off`, `turnstile`), the audit door in `src/app/rpc.ts` (`admin_change`, procedure and oRPC code, no actor) and `src/middleware/00.auth-metrics.ts`, which wraps `00.auth-rate-limit.ts` (file-name order) and records every `/api/auth` answer, so the limiter's 429s show up as `refused` / `rate_limit`.

Queries (Cloudflare's SQL API, `https://api.cloudflare.com/client/v4/accounts/<account>/analytics_engine/sql`, a token with Account Analytics Read):

```sql
-- Sign-ins per hour by method and outcome, last day
SELECT toStartOfHour(timestamp) AS hour, blob2 AS method, blob3 AS outcome,
       SUM(_sample_interval) AS n
FROM remy_id_auth WHERE index1 = 'sign_in' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY hour, method, outcome ORDER BY hour;

-- Token failures by reason and app, last hour
SELECT blob4 AS reason, blob5 AS client, SUM(_sample_interval) AS n
FROM remy_id_auth WHERE index1 = 'token' AND blob3 = 'failure' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY reason, client ORDER BY n DESC;

-- Rate-limit refusals and p95 latency per route, last hour
SELECT blob2 AS route, SUM(_sample_interval) AS n,
       SUM(_sample_interval * if(blob4 = 'rate_limit', 1, 0)) AS limited,
       quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_ms
FROM remy_id_auth WHERE index1 = 'http' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY route ORDER BY n DESC;
```

## 2. Health job and alerts

`src/crons/health.ts` (every 5 minutes, sharing the notice job's expression) runs `src/lib/health.ts`: counts over the last 15 minutes from D1 only (no new secret), judged against `src/lib/health-spec.ts`, the one place for thresholds:

| Check                 | Trips at                                     |
| --------------------- | -------------------------------------------- |
| Sign-in failure share | ≥ 50% of ≥ 20 finished sign-ins              |
| Code sends failing    | ≥ 20% of code sends, and ≥ 10 failures       |
| Notices waiting       | ≥ 200 pending notices to apps                |
| Notices overdue       | ≥ 50 pending more than 15 min past their try |
| Notices given up      | ≥ 1 in the window                            |

Reads are bounded: the audit log's newest 10,000 rows of the window on `(createdAt, id)`, the notice queue on `(status, nextAttemptAt)`. A tripped check emails `ADMIN_EMAILS` through Void email (counts only), at most once per check per hour: the `health.alert` audit rows are the record, written even when mail fails (their detail says so).

The same numbers: `audit.health` (scope `audit:read`), `bun run admin audit health`, MCP tool `audit_health`. If sign-in success rows ever leave the audit log, the failure share must move to Analytics Engine.

## 3. Signing keys

How Better Auth's jwt plugin picks a key: the newest `createdAt` among unexpired keys; it mints one itself when none is left; `/jwks` publishes keys until `expiresAt + gracePeriod`. Remy ID keeps that and adds one rule through the plugin's documented `adapter.getJwks` hook (`src/lib/jwt-keyring.ts`): **a key's `createdAt` is when it starts signing.** Signing and verifying see only keys whose start has come; `/jwks` sees every key.

- **Rotation** (`src/crons/signing-keys.ts`, hourly at :41, `rotateSigningKeys` in `src/lib/keys.ts`, plan in `src/lib/key-schedule.ts`): 48 hours before the signer is 90 days old, mint the next key (Better Auth's `createJwk`, same encryption) with a start 48 hours ahead, so it sits in JWKS before it signs. At its start every isolate switches at once with no write. The next run expires the old key at its successor's start; it stays published for `JWKS_GRACE_DAYS` (30), then the job deletes it. Idempotent; two racing runs keep the earliest next key. A key retired by hand (`keys.retire`, 25 h) gets its successor at its expiry.
- **Revoke** (`keys.revoke`, scope `keys:revoke`: destructive, staff only, never on a bearer token; `bun run admin keys revoke <keyId> --yes`): deletes the key, so it leaves JWKS on the next request and its tokens stop verifying. Revoking the signing key also drops any waiting key and starts a fresh one at once, in one batch. Audited as `keys.revoked`.

Key-compromise runbook: `bun run admin keys list`, `bun run admin keys revoke <kid> --yes`, then tell app owners that sessions signed by that key end (apps that cache JWKS drop it on their next fetch). After a `BETTER_AUTH_SECRET` reset, `expireKeysForNewSecret` still expires every key and the plugin mints a new one.

## Deploy needs

- The Analytics Engine dataset `remy_id_auth` is created by Cloudflare on the first write after `bun run deploy` (the binding is in `void.config.ts`). Reading it needs an API token with Account Analytics Read (not stored in the Worker).
- Crons registered by `void deploy`: `*/5 * * * *` (notices, health), `41 * * * *` (keys), `17 3 * * *` (cleanup).
- Staff emails in `ADMIN_EMAILS` must be deliverable from the sender (verified destinations on the platform's shared sender; own domain: any).
- On the first run after deploy the key job only plans: the current key is younger than 88 days, so nothing changes until then.

## Left

1. Deploy (with `bun run check` green).
2. UI, held back this round (owner: don't touch the admin pages): a health card on `/admin/audit` or `/admin/setup` from `audit.health`; a "Revoke now" button behind `can(viewer, "keys:revoke")` on `/admin/keys`, and the keys page showing `next` keys' start and expired keys' "in JWKS until".
3. A read-only Analytics Engine token for dashboards (setup item with a remove, per the round-trip rule).
