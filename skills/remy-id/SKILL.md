---
name: remy-id
description: Add Remy ID sign-in (OpenID Connect) to an app, check its tokens in an API, or receive its notices about people. Use when an app should sign people in with a Remy ID, verify Remy ID access tokens or ID tokens, or handle Remy ID security events.
---

# Remy ID

Remy ID is a standard OpenID Connect provider. Add sign-in with the app's usual OpenID Connect library; don't write
the protocol by hand and don't look for a Remy ID SDK (mobile apps use `capacitor-remy-id` in `clients/capacitor/`).

The Remy ID's own docs are the reference, served by every Remy ID at `<origin>/docs` and summarised at
`<origin>/llms.txt`. Read `<origin>/docs/add-sign-in` before you write code, and `<origin>/docs/notices` before you
write a notice receiver.

## 1. Find the values

- **Origin:** ask the user which Remy ID the app uses (for example `https://id.example.com`).
- **Issuer:** `<origin>/api/auth`, exactly. Never the bare origin: the library's issuer check fails with it.
- **Discovery:** `<origin>/api/auth/.well-known/openid-configuration`. Let the library discover endpoints.
- **Client ID and secret:** the Remy ID's staff register apps; there is no self-service or dynamic registration.
  If the user has no client yet, tell them what to send staff (next step) and stop there. Keep the secret in the
  app's server-side secrets (environment variable), never in code, a browser bundle or a phone app.

## 2. What to ask staff for

- The app's name and type: **web** (has a server; gets a secret), **native** (phone or desktop; public client, no
  secret) or **service** (server to server).
- Redirect URIs, matched exactly: `https://…` for web apps; `com.example.app:/oauth/callback` (lowercase reverse
  domain, path, no host) or `http://127.0.0.1/callback` for native apps.
- Optional: sign-out redirect URIs; an events URL for notices; an app ID if the app's API should check JWT access
  tokens itself (its resource becomes `api://<app id>`).

## 3. Configure the library

- Authorization code flow with **PKCE S256** (required for every client) plus `state` and `nonce`.
- Scopes: `openid profile email offline_access`.
- Web clients authenticate with **HTTP Basic** (`client_secret_basic`). `client_secret_post` is refused with
  `invalid_client`. In openid-client 6: `client.discovery(issuer, clientId, undefined,
  client.ClientSecretBasic(secret))`. Authlib uses Basic by default.
- Signing is **EdDSA (Ed25519) only**. openid-client 6, jose 6, go-oidc 3.22 and Authlib 1.6 work. .NET and
  Spring need EdDSA support configured; check before you pick them.
- A browser-only single-page app can't call the token endpoint (no CORS): do the code exchange on a server.

## 4. Read the person

- `sub` from the ID token is the person's stable ID: key the app's user records by it, never by email.
- The ID token has **no email or name**. Call userinfo with the access token for `email`, `email_verified`,
  `name` (may be empty), `locale`.
- Ignore `staff` for the app's permissions; it is about Remy ID itself, and only first-party apps receive it. Roles
  and permissions stay in the app.

## 5. Tokens

- Access token: opaque, 1 hour. With `resource=api://<app id>` on the authorization request and code exchange it is
  a 15-minute JWT the app's API verifies itself.
- Refresh token: 30 days, rotated on every use. Store the new one each time; reusing an old one after 30 seconds
  ends the whole token family. `invalid_grant` or `invalid_client` on refresh means signed out.
- Sign-out: revoke the refresh token at the revocation endpoint, forget the tokens, then optionally redirect to the
  `end_session_endpoint` with `id_token_hint` and a registered `post_logout_redirect_uri`. Ending the Remy ID
  session alone doesn't end the app's tokens.

## 6. Verify JWT access tokens in an API

With jose (any JWT library with EdDSA works):

```ts
import { createRemoteJWKSet, jwtVerify } from "jose";
const ISSUER = "https://id.example.com/api/auth";
const keys = createRemoteJWKSet(new URL(`${ISSUER}/jwks`));
const { payload } = await jwtVerify(bearer, keys, {
  issuer: ISSUER,
  audience: "api://<app id>",
  typ: "at+jwt", // an ID token must never pass as an access token
  algorithms: ["EdDSA"],
  clockTolerance: 60,
});
// payload.sub, payload.client_id, payload.scope
```

## 7. Handle notices

If the app has an events URL, Remy ID POSTs Security Event Tokens (`Content-Type: application/secevent+jwt`) to it.
Verify each one like an access token but with `typ: "secevent+jwt"` and `audience` set to the app's client ID. Then:

- answer 202 for every notice that verifies, including repeats (dedupe by `jti`) and unknown people; 400 with
  `{"err": "authentication_failed", "description": "…"}` when it doesn't verify;
- apply notices per `sub` in `iat` order;
- handle all five events, and log (never silently drop) any other:
  - `…/risc/event-type/account-disabled`: end the person's sessions, keep their data;
  - `…/risc/event-type/account-enabled`: nothing to undo;
  - `…/risc/event-type/account-purged`: delete or anonymise the person's data;
  - `…/risc/event-type/identifier-changed`: their email changed; re-read it from userinfo later;
  - `https://remy-id.ubuntusoftware.net/secevent/identity-merged`: move records from `subject.sub` to `into.sub`.

`<origin>/docs/notices` has a complete receiver to copy.

## Checklist before you finish

- Issuer ends in `/api/auth`; PKCE S256, `state` and `nonce` are checked; HTTP Basic for web clients.
- Email and name come from userinfo; records are keyed by `sub`.
- Refresh tokens are replaced on every refresh, and revoked on sign-out.
- Secrets are in environment variables, not in the repository.
