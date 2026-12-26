# `apps/protected-api` — Cloudflare Worker API protected by Remy ID

Real Cloudflare Worker API verifying Remy ID Ed25519 JWT access tokens locally via `@joeblew999/remy-id-client/verify` (zero per-request calls to Remy ID).

## Run & Deploy

```sh
npm install
npx wrangler dev      # local Worker on http://localhost:8787
npx wrangler deploy   # deploy to your Cloudflare account
```

Configure `REMY_ID_ISSUER` and `REMY_ID_AUDIENCE` in [`wrangler.jsonc`](wrangler.jsonc).

## Endpoints

- `GET /health` — `{ ok: true, service: "remy-id-worker-api" }`
- `GET /api/me` — requires `Authorization: Bearer <remy-id-access-token>` (`typ: "at+jwt"`, `alg: "EdDSA"`), returns `{ sub, clientId, scope, sid, canWrite }` (`401` on invalid/missing token, `503` if JWKS discovery is unreachable).
