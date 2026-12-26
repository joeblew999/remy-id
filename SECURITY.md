# Security

Remy ID is a minimal, passwordless OpenID Connect / OAuth 2.1 identity provider built on Cloudflare Workers + D1. It answers one question — _who is this person?_ — so apps never handle passwords or build their own auth.

## Security Model

1. **Passwordless OAuth 2.1 + PKCE**
   - No password database to leak or brute-force. Users sign in with 6-digit single-use email codes, passkeys (WebAuthn), Google, or Sign in with Apple.
   - Web clients use `client_secret_basic`; native/mobile clients use PKCE (`S256`) with no embedded secret.
   - Staff-only clients (`staffOnly: true`) reject non-staff accounts before issuing any code or token.

2. **EdDSA (Ed25519) signing keys with automated rotation**
   - Tokens are signed with Ed25519 (`EdDSA`) and published at `/api/auth/jwks`.
   - New keys are published two days before they begin signing; retired keys keep a 25-hour grace period before pruning (`remy-id admin keys list`).

3. **Default-deny oRPC contract + audit door**
   - Every capability is a typed oRPC procedure (`server/contract/`) with an explicit scope rule (`server/lib/admin/scopes.ts`, enforced by `tests/access.test.ts`). Anything without a matching scope is denied by default.
   - Every mutating or destructive procedure declares `audits(...)`, recording an immutable audit entry before execution (`server/app/rpc.ts`).
   - `/api/mcp` is locked down with RFC 9728 (`HTTP 401` + `WWW-Authenticate` protected resource metadata) and requires staff scopes.

4. **Bot & abuse protection**
   - Cloudflare Turnstile gates `/sign-in` to block automated email-code floods.
   - Dedicated Cloudflare rate-limit namespaces protect sign-in, token, registration, and admin endpoints (isolated per instance via `rateLimitOffset`).

5. **Hardened HTTP headers**
   - Every response carries `Strict-Transport-Security`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, and a per-request enforced nonce Content-Security-Policy.

6. **Signed lifecycle notices**
   - Account disable, enable, and purge events are delivered to registered apps as signed Security Event Tokens (SETs) via Cloudflare Queues.

## Prove It Against Any Live Instance

Run the automated live check (needs no secrets) against production, staging, or any self-hosted Remy ID:

```sh
remy-id status                                      # production (from remy-id.instance.json)
remy-id status --target staging                     # staging
remy-id status --url https://id.example.com         # any self-hosted instance
```

From a repo checkout, `bun run status` runs the exact same [cli/status.ts](cli/status.ts) verifier:

1. `GET /health` responds `200` with version and commit; public pages (`/sign-in`, `/consent`, `/account`, `/docs`) respond cleanly.
2. `GET /.well-known/openid-configuration` and `GET /api/auth/jwks` publish valid OIDC discovery + Ed25519 JWKS.
3. Unauthenticated `GET /api/mcp` returns `401` with RFC 9728 `WWW-Authenticate`, and forged bearer tokens return `401`.
4. Unauthenticated `GET /admin` redirects (`302`) to `/sign-in`.
5. Unauthenticated admin oRPC procedures (`setup.status`, `clients.list`, `users.list`, `audit.list`, `keys.list`) are denied (`UNAUTHORIZED`).
6. Unauthenticated `POST /api/clients` is denied (`401`/`403`).
7. All 5 HTTP security headers (`HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`) plus enforced nonce CSP are present on `/sign-in`.
8. Cloudflare Turnstile is active on `/sign-in`.
