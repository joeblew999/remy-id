# Identity lifecycle: disable, delete, and telling the apps

Status: **done** — deployed 2026-12-23: disable/enable/delete (staff and self-service), RFC 8417 notices to apps with retries (cron every 5 minutes), provider revokers (Apple registered). Follow-ups moved: each app registering its events URL → [apps-on-remy-id.md](apps-on-remy-id.md) ("add app"); a retry queue for a failed Apple revoke → [mobile-sign-in.md](mobile-sign-in.md).

Gaps 4 and 5 of [remy-sport-on-remy-id.md](remy-sport-on-remy-id.md) (owner approved all six gaps on 2026-12-23).
Remy ID stays identity-only (AGENTS.md): it decides whether an _identity_ exists and may sign
in, and tells the apps; each app decides what that means for its own data and roles.

## What it does

| Action                                               | Who                       | Effect                                                                                                                                                                                        | Apps are told      |
| ---------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| **Disable** (`users.disable`)                        | admin                     | No sign-in by any method (email code, Google, Apple); every session and app token revoked; `/oauth2/authorize` gives no code, `/oauth2/token` refuses codes and refresh tokens; consents kept | `account-disabled` |
| **Enable** (`users.enable`)                          | admin                     | Sign-in works again (apps sign the person in afresh; consents were kept)                                                                                                                      | `account-enabled`  |
| **Delete** (`users.delete`)                          | admin, only once disabled | The identity, its sessions, linked Google/Apple sign-ins, app tokens, consents and unused codes are deleted; audit entries stay                                                               | `account-purged`   |
| **Delete my Remy ID** (`account.delete`, `/account`) | the person                | Same as Delete; no disable needed (their own decision)                                                                                                                                        | `account-purged`   |

Refusals (server-side; the Web hides what the server would refuse, CLI and MCP get the same messages):

- `ADMIN_EMAILS` addresses can't be disabled or deleted by an admin (lockout protection: staff is defined by the
  Worker secret, so "remove it from ADMIN_EMAILS first"). The gates also let an `ADMIN_EMAILS` address through
  even if a disabled row exists.
- An admin can delete only an identity that is already **disabled** ("Disable is the reversible off switch; Delete
  is the cleanup", the same rule as `clients.delete`, D12).
- Self-service delete needs the person's email address typed exactly, and a sign-in on this device within the last
  24 hours (Better Auth's default `freshAge`); the **last staff account** can never delete itself.
- Disabling something already disabled, or enabling something that isn't, is a 400 with a plain message.

Deleting frees the email address: signing in with it later creates a **new** identity with a new `sub`, which no
app links to the old one. To keep someone out, keep them disabled; don't delete them.

## Decisions

1. **Disabled flag: our own `disabled_user` table + the session-create hook**, not Better Auth's `banned`. `banned`
   is enforced only by Better Auth's admin plugin (its `databaseHooks.session.create.before`); remy-id doesn't use
   that plugin (it brings roles, impersonation and user-management endpoints that don't belong in an identity-only
   IdP), so remy-id does what the plugin does, in `src/auth.ts`: every sign-in creates a session, and
   `refuseDisabledSession` refuses it. A separate table keeps Better Auth's `user` table and generated schema
   untouched and records who disabled whom, when, and why (the reason is for admins only).
2. **Gates** at the two places every app token passes through, in `hooks.before` next to the staff-only gate
   (`src/lib/staff-gate.ts`): `/oauth2/authorize` (a session left over from a race gets `access_denied` back at the
   app, never a code) and `/oauth2/token` (authorization_code and refresh_token grants get `invalid_grant`).
3. **Notices are Security Event Tokens** (RFC 8417) with OpenID **RISC** event types, Shared Signals style subjects
   (RFC 9493 `iss_sub`), pushed over HTTP (RFC 8935). Signed with Remy ID's own JWKS key, resolved exactly like
   `@better-auth/oauth-provider` resolves it for back-channel logout tokens, so apps verify notices with the same
   `/api/auth/jwks` they already use for id_tokens. No `exp` (a SET records an event; retries keep verifying) and no
   top-level `sub` (RFC 8417 §4.5: it can't pass as an id_token).
4. **Recipients: only apps the person actually used** — a consent, a token (live or not), or a code/refresh token
   redeemed for them. Consents and tokens get revoked and expire, but the app still holds the person's data, so
   `/oauth2/token` records each redemption in `user_client_link`. Apps without an events URL are listed in the
   result and the audit entry ("1 app has no events URL (Remy Docs)") instead of being silently skipped.
5. **Reliability**: sign first (a signing failure changes nothing), apply the change, store each SET as `pending`
   in D1 (`security_event_delivery`), and hand each one to the `notices` Void queue (`src/queues/notices.ts`) as its
   own message (one per app and notice), retried on its own clock with backoff 1m, 5m, 15m, 1h, 3h, 6h… until 24
   hours after it was queued; then `failed` and an audit entry `event.delivery_failed` (the row is the dead-letter
   record: Void-managed queues have none). An app that is down delays only its own notices (changed 2026-12-24 for
   1M people: the cron alone let one app's failures hold up the others and capped retries near 14k a day). The
   cron (`src/crons/security-events.ts`, every 5 minutes) re-sends a message a pending row lost; without a queue
   (`createTestEnv`, or the queue refusing) the first attempt goes in `waitUntil` and the cron retries, as before.
   A claim is a 2-minute lease, so no two senders send one notice at once. The same signed SET (same `jti`) goes out on every attempt. A newer notice about the same person
   for the same app marks an older undelivered one `superseded` (the app only needs the latest state). Delivered and
   superseded rows are pruned after 30 days, failed ones after 90 (as long as the audit log).
6. **Events URL** is a client field (`eventsUri` on `clients.register` / `clients.update`, stored in
   `client_event_receiver`): `https://`, or `http://` on localhost only, no fragment or credentials. It is read at
   send time, so fixing a broken URL makes the next retry work.
7. **Scopes** (`src/lib/scopes.ts`): `users:disable` (disable and enable; destructive because it revokes sessions,
   like `users:revoke`) and `users:delete` (destructive), both `bearer: never` (AGENTS.md: destructive scopes stay off
   tokens unless the owner decides otherwise) — disabling or deleting a person is a human decision in the Web admin
   or CLI, not an agent's. `account.delete` is self-service under `account:write`. The delivery list is
   `audit.notices` under `audit:read` (the MCP read tool `audit_notices`, like `audit_list`).
8. **The signer reaches oRPC through the context**: `/api/rpc` puts the request's Better Auth instance in the
   context (`auth`, from `getAuth(c)`); `src/app/lifecycle.ts` builds the procedures' deps from it. The new fields on
   existing outputs (`eventsUri` on clients, `disabled`/`disabledAt` on users, `summary.disabledUsers`) are optional
   in the schemas and joined in by the routers, so `src/lib/clients.ts` and `src/lib/users.ts` stay unaware of these
   tables; the legacy REST face gains them too (additive; `tests/goldens/rest-face.json` re-recorded for that only).
9. **A blocked sign-in is audited once**, as `auth.sign_in_blocked` (a failure in the Auth category); the email-code
   and social after-hooks skip their "invalid code" / "failed to sign in" entry for it.

## Surfaces (CLI = Web = MCP, one contract)

| Capability              | oRPC                                    | CLI                                                                                                            | Web                                       | MCP                     |
| ----------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------- |
| Disable                 | `users.disable`                         | `bun run admin users disable <email\|id> [--reason <text>] --yes`                                              | /admin/users → Disable (two-step confirm) | —                       |
| Enable                  | `users.enable`                          | `bun run admin users enable <email\|id>`                                                                       | /admin/users → Enable                     | —                       |
| Delete (admin)          | `users.delete`                          | `bun run admin users delete <email\|id> --yes` (disabled only)                                                 | /admin/users → Delete (type the email)    | —                       |
| Delete my Remy ID       | `account.delete`                        | —                                                                                                              | /account → Delete my Remy ID (type email) | —                       |
| Notices to apps         | `audit.notices`                         | `bun run admin audit notices [--status pending\|failed\|…] [--limit <n>]`                                      | /admin/audit → Notices to apps            | `audit_notices`         |
| App's events URL        | `clients.register/update` (`eventsUri`) | `bun run admin clients register\|update … --events-uri <url>` (`""` clears); shown by `clients list --details` | /admin/clients → Manage → Events URL      | `clients_list` shows it |
| Disabled state in lists | `users.list`                            | `[Disabled]` badge                                                                                             | Disabled badge                            | `users_list`            |

## The notice (example; ids are made up)

```http
POST https://sport.example/remy-id/events
Content-Type: application/secevent+jwt
Accept: application/json

eyJhbGciOiJFZERTQSIsImtpZCI6IjNmTzlwIiwidHlwIjoic2VjZXZlbnQrand0In0.eyJpc3MiOi…
```

Protected header and claims:

```json
{ "alg": "EdDSA", "kid": "3fO9p…", "typ": "secevent+jwt" }
```

```json
{
  "iss": "https://remy-id.ubuntusoftware.net/api/auth",
  "aud": "remy-sport",
  "jti": "6f1c2a0e-7d6b-4f43-9a51-0c8f6e2d4b11",
  "iat": 1798012345,
  "sub_id": {
    "format": "iss_sub",
    "iss": "https://remy-id.ubuntusoftware.net/api/auth",
    "sub": "Xk3vQ9…"
  },
  "events": {
    "https://schemas.openid.net/secevent/risc/event-type/account-purged": {
      "subject": {
        "format": "iss_sub",
        "iss": "https://remy-id.ubuntusoftware.net/api/auth",
        "sub": "Xk3vQ9…"
      }
    }
  }
}
```

- `iss` is exactly the `iss` of Remy ID's id_tokens; `sub` is the `sub` the app got in them (the Remy ID user id).
- `aud` is the app's own `client_id`; one SET per app.
- Exactly one event per SET: `…/account-disabled`, `…/account-enabled` or `…/account-purged`. No `reason` (RISC's
  `hijacking`/`bulk-account` don't apply, and why someone was disabled is not the app's business).
- The subject is both top-level (`sub_id`, Shared Signals Framework) and inside the event (`subject`, RISC style):
  read either.

## For apps: receiving a notice

Register the endpoint once: `bun run admin clients update <clientId> --events-uri https://<app>/remy-id/events`
(or Manage → Events URL). Answer **202** for every SET you accept — including duplicates and subjects you don't
know (don't reveal who your users are). Answer **400** with `{"err": "invalid_request" | "invalid_key" |
"authentication_failed", "description": "…"}` (RFC 8935 §2.3) when the SET doesn't verify. Anything that isn't
2xx is retried for 24 hours.

```ts
import { createRemoteJWKSet, jwtVerify } from "jose";

const REMY_ID_ISSUER = "https://remy-id.ubuntusoftware.net/api/auth";
// The same key set the app already uses for Remy ID id_tokens (jwks_uri in /.well-known/openid-configuration).
const REMY_ID_JWKS = createRemoteJWKSet(new URL(`${REMY_ID_ISSUER}/jwks`));
const RISC = "https://schemas.openid.net/secevent/risc/event-type/";

export async function remyIdEvents(request: Request, env: Env): Promise<Response> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== "application/secevent+jwt") {
    return Response.json(
      { err: "invalid_request", description: "Expected application/secevent+jwt" },
      { status: 400 },
    );
  }
  let payload;
  try {
    ({ payload } = await jwtVerify(await request.text(), REMY_ID_JWKS, {
      issuer: REMY_ID_ISSUER,
      audience: env.REMY_ID_CLIENT_ID, // this app's client_id
      typ: "secevent+jwt", // never accept an id_token or access token here
    }));
  } catch {
    return Response.json(
      { err: "authentication_failed", description: "SET did not verify" },
      { status: 400 },
    );
  }
  // Dedupe: the same SET (same jti) arrives again if a 202 got lost. Keep jtis for 48 hours or more.
  const fresh = await env.DB.prepare(
    "INSERT OR IGNORE INTO remy_id_event (jti, receivedAt) VALUES (?, ?)",
  )
    .bind(String(payload.jti), Date.now())
    .run();
  if (fresh.meta.changes === 0) {
    return new Response(null, { status: 202 });
  }
  const [eventUri] = Object.keys((payload.events ?? {}) as Record<string, unknown>);
  const sub = (payload.sub_id as { sub?: string } | undefined)?.sub;
  if (!eventUri?.startsWith(RISC) || !sub) {
    return new Response(null, { status: 202 }); // a newer event type this app doesn't handle yet
  }
  await applyRemyIdEvent(env, eventUri.slice(RISC.length), sub, Number(payload.iat));
  return new Response(null, { status: 202 });
}
```

What to do per event (find the local user by the Remy ID `sub`, never by email):

| Event              | Better Auth app (remy-workforce: `genericOAuth` provider `remy-id`)                                                        | Remy Sport                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `account-disabled` | `SELECT userId FROM account WHERE providerId = 'remy-id' AND accountId = ?sub`; delete that user's sessions; keep the data | Delete the person's sessions and push subscriptions; keep the account and its lifecycle state (SUSPENDED etc. is Remy Sport's own) |
| `account-enabled`  | Nothing to undo (they sign in again through Remy ID). Never lift the app's own suspensions because of it                   | Same: Remy Sport's own lifecycle state is untouched                                                                                |
| `account-purged`   | Delete or anonymise the user per the app's retention rules, and the `account` row linking it to Remy ID                    | Run Remy Sport's account deletion (`plans/account-deletion.md`): delete or anonymise per its rules, drop the link                  |

Apply events in `iat` order per `sub`: ignore one older than the last applied for that person (a retried
`account-disabled` must not undo a later `account-enabled`). Remy ID already drops an undelivered older notice when a
newer one is queued for the same app, so this is a second line of defence.

A JWT access token Remy ID already issued stays valid until it expires (at most 1 hour) for apps that verify it
locally; `account-disabled` is how such an app cuts the person off at once.

## Data (`src/db/schema/identity-lifecycle.ts`)

- `disabled_user(userId PK, disabledAt, disabledBy, reason)`
- `client_event_receiver(clientId PK, eventsUri, updatedAt)`
- `user_client_link(userId, clientId, firstSeenAt, lastSeenAt; PK userId+clientId)`
- `security_event_delivery(id = jti PK, clientId, event, subject, email, token, status, attempts, lastStatus,
  lastError, createdAt, lastAttemptAt, nextAttemptAt, deliveredAt)`

The code also creates them at runtime (`CREATE TABLE IF NOT EXISTS`, like `client_policy`), so the generated
migration is edited to `IF NOT EXISTS` (as `runtime_setting`'s was). `clients.delete` removes an app's rows from the
last three tables. Deleting an identity clears `oauthClient.userId` first: that foreign key would otherwise delete
every app the person had registered.

## Sign-in providers (Apple now, Google later)

Apple requires Sign in with Apple tokens to be revoked when a person deletes their account. Deleting an identity
(both routes) runs every entry of `PROVIDER_REVOKERS` (`src/lib/provider-revokers.ts`) for the providers the person
has an `account` row with, **before** those rows are deleted (they hold the tokens a revoke needs). Each revoker is
best effort: a failure is returned in `providers` and written to the audit entry ("could not revoke Apple sign-in
(…)"), and the deletion goes ahead (a provider outage must not keep someone's data). Disabling doesn't revoke
provider tokens (it is reversible).

The Apple work registers itself with one entry: `{ provider: "apple", label: "Apple", revoke: revokeAppleForUser }`
where `revokeAppleForUser(db, userId, env?)` resolves once Apple has been told (or there was nothing to revoke) and
throws on failure.

Apple's server-to-server notices (and any other provider's) use the same functions as the admin surface, with no
actor and a reason:

```ts
import { deleteUserByAdmin, disableUser } from "./identity-lifecycle";
import { setSignerFromContext } from "./security-events"; // inside a Better Auth endpoint: ctx.context

const deps = { db, env, signer: () => setSignerFromContext(ctx.context), defer: waitUntil, meta };
await disableUser(deps, { userId, actorEmail: null, reason: "Apple: account-delete" });
await deleteUserByAdmin(deps, { userId, actorEmail: null, reason: "Apple: account-delete" }); // if deleting
```

Both refuse an `ADMIN_EMAILS` address (an `AdminError` with status 400). Recommendation: Apple `consent-revoked` →
unlink the Apple `account` row only (the person may sign in another way); `account-delete` → the same unlink, and
`disableUser` only when no other sign-in method is left (an Apple private-relay address stops receiving email codes).

**Stable names** (other code calls these; keep them): `disableUser`, `enableUser`, `deleteUserByAdmin`,
`deleteOwnIdentity`, `isUserDisabled`, `refuseDisabledSession`, `enforceIdentityGate` (`src/lib/identity-lifecycle.ts`);
`setSignerFromAuth`, `setSignerFromContext`, `deliverSecurityEvents`, `pruneSecurityEvents`, `validateEventsUri`,
`setClientEventsUri`, `deleteClientEventRows` (`src/lib/security-events.ts`); `PROVIDER_REVOKERS`, `ProviderRevoker`,
`revokeProviders` (`src/lib/provider-revokers.ts`).

## Proven locally (2026-12-23, dev server on :5174, seed users, a Bun receiver on a free port)

The receiver verified every notice with jose `createRemoteJWKSet` on `http://localhost:5174/api/auth/jwks`
(issuer and `typ: secevent+jwt` checked; header `EdDSA`, the same `kid` as the id_tokens; body
`application/secevent+jwt`).

1. `clients update seed-remy-docs --events-uri http://localhost:<port>/events` saved it (shown by
   `clients list --details`); `--events-uri http://evil.example/events` was refused with the https rule.
2. `users disable <seed user> --yes` (without `--yes` it only explains): 1 session removed, "Told 1 app (Remy Docs)";
   the receiver got and verified `account-disabled` with `aud: seed-remy-docs` and `sub_id.sub` = the seed user id.
3. That person's email-code sign-in: the code was sent, redeeming it gave **403**
   `{"code":"account_disabled",…}`; the audit log has one `auth.sign_in_blocked`.
4. `users enable` → `account-enabled`, verified.
5. Retry: a receiver answering 500 once. `users disable <another seed user> --yes` → the first attempt (waitUntil)
   got 500; `audit notices --status pending` showed "1 attempt · next try … · last error: HTTP 500"; 62 s later
   `POST /__void/scheduled` ran the cron (log: `{"attempted":1,"delivered":1,…}`), the same `jti` arrived and was
   verified; the notice shows Delivered after 2 attempts. Apps without an events URL were named ("Not told (no
   events URL): Remy iOS, Remy Social").
6. `users delete <active user> --yes` was refused ("Disable … first"); `users delete <disabled user> --yes` removed
   the user and its 3 consents → `account-purged`, verified; `user.disabled` and `user.deleted` stay in the audit log.
7. Self-service over oRPC with a real session cookie: `account.delete` with the wrong email → 400 "Type your email
   address exactly…"; with the right one → 200 (3 sessions, 1 consent removed, Remy Docs told), then `account.me`
   answered signed out; the receiver verified `account-purged`.

Afterwards the events URL was cleared and `bun run db:seed` restored the seed users.

## Production

- `bun run deploy` already runs `db:generate` and applies migrations; the new migration
  (`src/db/migrations/20261223102236_bright_leper_queen.sql`) only adds the four tables, with `IF NOT EXISTS` (the
  code may already have created them).
- The `notices` queue (`remy-id-notices` on Cloudflare) is created by `void deploy`, like the
  `provider-revocations` and `sign-in-codes` queues.
- The cron (`*/5 * * * *`) is registered by `void deploy` (Cloudflare Cron Triggers on the Worker; `vp build` already
  writes `triggers.crons` into `dist/ssr/wrangler.json`, nothing to add to `.void-wrangler.jsonc`); check with the
  Cloudflare dashboard after the first deploy. Locally it runs only when triggered:
  `curl -X POST localhost:5174/__void/scheduled -H 'x-void-dev-trigger: …' -d '{"cron":"*/5 * * * *"}'`.
- Each app that wants notices registers its events URL (above) and adds the receiver.

## Files

`src/lib/identity-lifecycle.ts` (procedures, refusal rules, gates) · `src/lib/security-events.ts` (SET, signing,
recipients, queue, delivery, retries, events URL, listing) · `src/lib/security-event-types.ts` (format constants,
browser-safe) · `src/lib/provider-revokers.ts` · `src/contract/identity.ts` (schemas) · `src/app/lifecycle.ts`
(deps from the oRPC context) · `src/db/schema/identity-lifecycle.ts` · `src/queues/notices.ts` · `src/crons/security-events.ts` ·
`tests/identity-lifecycle.test.ts` (real `src/auth.ts` on node:sqlite via `tests/auth-harness.ts`). Wired into
`src/auth.ts`, the contract (`admin.ts`, `account.ts`), the routers (`users`, `clients`, `audit`, `account`),
`src/lib/admin-catalog.ts`, `cli/admin-commands.ts` and the pages (`/account`, `/admin/users`, `/admin/clients`,
`/admin/audit`).
