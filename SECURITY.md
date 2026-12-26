# Security

Remy ID is a minimal, passwordless OpenID Connect / OAuth 2.1 identity provider built on Cloudflare Workers + D1. It answers one question — _who is this person?_ — so apps never handle passwords or build their own auth.

## Security Model

1. **Passwordless OAuth 2.1 + PKCE**
   - No password database to leak or brute-force. Users sign in with 6-digit single-use email codes, passkeys (WebAuthn), Google, or Sign in with Apple.
   - Web clients use `client_secret_basic`; native/mobile clients use PKCE (`S256`) with no embedded secret.
   - Staff-only clients (`staffOnly: true`) reject non-staff accounts before issuing any code or token.

2. **EdDSA (Ed25519) signing keys with automated rotation**
   - Tokens are signed with Ed25519 (`EdDSA`) and published at `/api/auth/jwks`.
   - New keys are published two days before they begin signing; retired keys keep a 25-hour grace period before pruning (`bun run admin keys list`).

3. **Default-deny oRPC contract + audit door**
   - Every capability is a typed oRPC procedure (`src/contract/`) with an explicit scope rule (`src/lib/scopes.ts`, enforced by `tests/access.test.ts`). Anything without a matching scope is denied by default.
   - Every mutating or destructive procedure declares `audits(...)`, recording an immutable audit entry before execution (`src/app/rpc.ts`).
   - `/api/mcp` is locked down with RFC 9728 (`HTTP 401` + `WWW-Authenticate` protected resource metadata) and requires staff scopes.

4. **Bot & abuse protection**
   - Cloudflare Turnstile gates `/sign-in` to block automated email-code floods.
   - Dedicated Cloudflare rate-limit namespaces protect sign-in, token, registration, and admin endpoints (isolated per instance via `rateLimitOffset`).

5. **Hardened HTTP headers**
   - Every response carries `Strict-Transport-Security`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, and a per-request nonce Content-Security-Policy.

6. **Signed lifecycle notices**
   - Account disable, enable, and purge events are delivered to registered apps as signed Security Event Tokens (SETs) via Cloudflare Queues.

## Prove It Against Any Live Instance

Run the automated live security verifier against production, staging, or any self-hosted Remy ID:

```sh
bun run verify:security                                      # production (from remy-id.instance.json)
bun run verify:security -- --target staging                  # staging
bun run verify:security -- --url https://id.example.com      # any self-hosted instance
```

What `cli/verify-security.ts` verifies live:

1. `GET /health` responds `200`.
2. `GET /.well-known/openid-configuration` and `GET /api/auth/jwks` publish valid OIDC discovery + Ed25519 JWKS.
3. Unauthenticated `GET /api/mcp` returns `401` with RFC 9728 `WWW-Authenticate`.
4. Forged bearer tokens on `/api/mcp` return `401`.
5. Unauthenticated `GET /admin` redirects (`302`) to `/sign-in`.
6. Unauthenticated admin oRPC procedures (`clients/list`, `users/list`, `audit/list`, `keys/list`) are denied (`401`).
7. Unauthenticated `POST /api/clients` is denied (`401`/`403`).
8. All 5 HTTP security headers (`HSTS`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`) plus nonce CSP are present on `/sign-in`.
9. Cloudflare Turnstile is rendered on `/sign-in`.
