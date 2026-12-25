---
title: Add sign-in to your app
description: Connect any OpenID Connect library to Remy ID. The issuer, discovery, registration, redirects, scopes, claims, token lifetimes, sign-out, hints, signing and errors.
order: 1
nav: Add sign-in to your app
---

# Add sign-in to your app

Remy ID is a standard OpenID Connect provider. Any certified OpenID Connect or OAuth 2.1 library can sign people in
with it: you don't need a Remy ID library. This page has everything such a library needs, and short examples for
Node.js, an API that checks access tokens, and Python.

In these pages, `https://id.example.com` stands for the address of the Remy ID you use. Replace it with the real
address.

[[toc]]

## The issuer

> [!IMPORTANT]
> Your issuer is the Remy ID's address followed by `/api/auth`, exactly:
>
> ```text
> https://id.example.com/api/auth
> ```
>
> Give your library this value, not the bare address. A library given `https://id.example.com` fails its issuer
> check, because the discovery document names `https://id.example.com/api/auth` as the issuer. openid-client
> reports "discovered metadata issuer does not match the expected issuer"; go-oidc reports "issuer URL provided to
> client … did not match the issuer URL returned by provider".

The `iss` claim of every ID token and access token, and the `iss` parameter Remy ID adds to each redirect back to
your app (RFC 9207), is this same value.

## Discovery

The discovery document is at either of these addresses. Both return the same document:

```text
https://id.example.com/api/auth/.well-known/openid-configuration
https://id.example.com/.well-known/openid-configuration
```

A library that takes the issuer finds the first one by itself. The endpoints it lists:

| Endpoint      | Address                                              |
| ------------- | ---------------------------------------------------- |
| Authorization | `https://id.example.com/api/auth/oauth2/authorize`   |
| Token         | `https://id.example.com/api/auth/oauth2/token`       |
| Userinfo      | `https://id.example.com/api/auth/oauth2/userinfo`    |
| Signing keys  | `https://id.example.com/api/auth/jwks`               |
| Revocation    | `https://id.example.com/api/auth/oauth2/revoke`      |
| Introspection | `https://id.example.com/api/auth/oauth2/introspect`  |
| Sign-out      | `https://id.example.com/api/auth/oauth2/end-session` |

Remy ID supports the authorization code flow only (`response_type=code`, `response_mode=query`), with PKCE. There is
no implicit flow and no password grant.

The document lists only what an app can be registered for. Apps authenticate with `client_secret_basic` or `none`
(`token_endpoint_auth_methods_supported`); `client_secret_post` and `private_key_jwt` are not offered. There is no
back-channel logout (`backchannel_logout_supported` is `false`): Remy ID sends [notices](/docs/notices) to your
events URL instead.

## Register your app

Today, the staff of the Remy ID you use register apps for you in its admin area. There is no self-service
registration and no dynamic client registration. Send them:

- **The app's name**, as people should see it on the sign-in and consent screens.
- **Its type:**
  - **Web**: your app has a server that keeps a secret. You get a client ID and a client secret.
  - **Native**: an iPhone, Android or desktop app that can't keep a secret. You get a client ID only, and PKCE
    protects the sign-in. See [Native apps](/docs/native-apps).
  - **Service**: one server calling another, with no person involved (the `client_credentials` grant).
- **Its redirect URIs**, every address Remy ID may send a person back to after sign-in (rules below).
- **Its sign-out redirect URIs** (optional). A web app gets its redirect URIs' origins by default, for example
  `https://app.example.com/`.
- **An events URL** (optional): where Remy ID sends [notices](/docs/notices) about people who used your app.
- **Whether your API checks access tokens itself.** If it does, staff add your app with an app ID, and your access
  tokens can be JWTs for the resource `api://<app id>` ([below](#access-tokens-for-your-api)).

The client secret is shown once, when it is created. Keep it on your server, never in a browser or a phone app.
If it is lost or leaks, staff can rotate it.

Staff also decide whether people see a consent screen for your app. Native apps show it the first time a person
signs in, and again if the app asks for more scopes. Web apps registered as the operator's own usually skip it.
Staff decide, too, whether your app is **first party**: run by the operator of this Remy ID. Only first-party apps
receive the `staff` claim ([below](#claims)).

### Register from a setup script

If your app has a setup script that registers it (so its redirect URIs stay in step with its code), ask staff for a
**registration credential** for your client ID. It is shown to them once; keep it in your app's secrets store. With
it your script can register or update that one client, and nothing else:

```http
POST https://id.example.com/api/clients
Authorization: Bearer remyid_reg_…
Content-Type: application/json

{
  "clientId": "notes",
  "name": "Notes",
  "applicationType": "web",
  "redirectUris": ["https://notes.example.com/callback"],
  "eventsUri": "https://notes.example.com/remy-id/events"
}
```

- The first call creates the client and answers `201` with `{ "client_id": "notes", "client_secret": "…" }`. Keep
  the secret: it is shown only this once.
- Later calls update the name, redirect URIs, sign-out redirect URIs and events URL, and answer `200` with
  `"already_exists": true`. Add `"rotate": true` for a new client secret (`"rotated": true`).
- The credential can't change what staff decide (staff only, consent, test sign-in, first party), ask for scopes
  beyond `openid profile email offline_access`, or register a service client. Leave those fields out. A call that
  tries gets `403` with the reason, and so does a different `clientId`.
- A credential staff have revoked gets `401` `{ "error": "Invalid registration credential" }`. Deleting the client
  revokes its credentials too.

### Redirect URI rules

- A redirect URI must match exactly. There are no wildcards and no fragments (`#`).
- **Web apps** use `https://`. `http://localhost` works only against a copy of Remy ID running on your own machine
  for development, never against a deployed one.
- **Native apps** use one of:
  - a private-use scheme made from your reverse domain name, lowercase, with a path and no host, for example
    `com.example.notes:/oauth/callback`;
  - a loopback address, `http://127.0.0.1/callback`. The port may change at each sign-in (RFC 8252).

## Sign a person in

1. Make a PKCE code verifier and its S256 challenge, a `state` and a `nonce`. Keep all three with the person's
   session in your app.
2. Send the person to the authorization endpoint:

   ```text
   https://id.example.com/api/auth/oauth2/authorize
     ?response_type=code
     &client_id=YOUR_CLIENT_ID
     &redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback
     &scope=openid%20profile%20email%20offline_access
     &state=STATE
     &nonce=NONCE
     &code_challenge=CHALLENGE
     &code_challenge_method=S256
   ```

3. Remy ID signs the person in and sends them back to your redirect URI with `code`, `state` and `iss`. Check that
   `state` is yours and `iss` is your issuer.
4. Exchange the code at the token endpoint, with the code verifier and your client credentials.
5. Read the person's ID (`sub`) from the ID token. Read their email address and name from the userinfo endpoint.

PKCE with S256 is required for every app, web apps included. `plain` is refused.

### Client authentication

Web apps authenticate at the token, revocation and introspection endpoints with **HTTP Basic**
(`client_secret_basic`): `Authorization: Basic base64(client_id:client_secret)`. Sending the secret in the request
body (`client_secret_post`) is refused with `invalid_client`. Some libraries default to the body: set them to Basic
(the examples below show how). Native apps send only their `client_id`.

## Scopes

| Scope            | What it gives                                                                |
| ---------------- | ---------------------------------------------------------------------------- |
| `openid`         | Required. An ID token with the person's ID (`sub`).                          |
| `profile`        | Their display name and language (`name`, `locale`), at userinfo.             |
| `email`          | Their email address and whether it is verified, at userinfo.                 |
| `offline_access` | A refresh token, so your app stays signed in after the access token expires. |

Ask for `openid profile email offline_access` unless you need less. A request without `openid` is refused with
`invalid_scope`.

## Claims

### In the ID token

| Claim        | Value                                                                                                                                                                            |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `iss`        | Your issuer, `https://id.example.com/api/auth`.                                                                                                                                  |
| `sub`        | The person's Remy ID: stable, and the same in every app on this Remy ID. Link your records to it, never to the email address.                                                    |
| `aud`        | Your client ID.                                                                                                                                                                  |
| `iat`, `exp` | When it was issued and when it expires (10 hours later).                                                                                                                         |
| `auth_time`  | When the person last signed in at Remy ID.                                                                                                                                       |
| `nonce`      | The `nonce` you sent. Check it.                                                                                                                                                  |
| `sid`        | The person's Remy ID session.                                                                                                                                                    |
| `at_hash`    | A hash of the access token issued with it.                                                                                                                                       |
| `acr`        | Always `"0"`.                                                                                                                                                                    |
| `locale`     | The person's language (BCP 47, for example `th` or `zh-TW`), with the `profile` scope, once they have one.                                                                       |
| `staff`      | First-party apps only: `true` when the person is on this Remy ID's staff list. It is about Remy ID itself: don't use it for your app's permissions. Other apps never receive it. |

The ID token does **not** carry the email address or name. They come from userinfo.

### At userinfo

Call the userinfo endpoint with the access token (`Authorization: Bearer …`):

| Claim                       | Scope     | Value                                                                                                          |
| --------------------------- | --------- | -------------------------------------------------------------------------------------------------------------- |
| `sub`                       | `openid`  | The same `sub` as the ID token.                                                                                |
| `email`                     | `email`   | The person's email address. It can change: see [notices](/docs/notices).                                       |
| `email_verified`            | `email`   | Whether the address is verified. Check it is `true` before you trust the address.                              |
| `name`                      | `profile` | The display name. It can be empty: someone who signs in with an email code has no name until they add one.     |
| `given_name`, `family_name` | `profile` | Split from `name` when it has two or more words (the last word becomes `family_name`). A guess: prefer `name`. |
| `picture`                   | `profile` | A profile photo address, when the sign-in provider gave one.                                                   |
| `locale`                    | `profile` | The person's language, once they have one.                                                                     |
| `staff`                     | always    | First-party apps only, as in the ID token.                                                                     |

Remy ID answers only who the person is. Roles, teams and permissions belong in your app.

## Tokens and how long they last

| What                         | Lasts      | Notes                                                                           |
| ---------------------------- | ---------- | ------------------------------------------------------------------------------- |
| Authorization code           | 10 minutes | Works once. Using a code a second time also revokes the tokens it gave.         |
| Access token                 | 1 hour     | Opaque. Use it at userinfo; your server can also check it with introspection.   |
| Access token with `resource` | 15 minutes | A signed JWT your API checks itself ([below](#access-tokens-for-your-api)).     |
| ID token                     | 10 hours   | Proof of the sign-in for your app. Don't send it to APIs.                       |
| Refresh token                | 30 days    | Only with `offline_access`. Each refresh returns a new one, with a new 30 days. |

**Refresh tokens rotate.** Each refresh returns a new refresh token; store it and drop the old one. If the same
refresh token arrives again within 30 seconds (a response lost on a poor connection), Remy ID sends the same answer
again. After that, reusing an old refresh token is treated as theft: Remy ID ends every token from that sign-in,
and the person signs in again.

A refresh is refused with `invalid_grant` when the person has been disabled or deleted, or the token was revoked,
reused or has expired, and with `invalid_client` (401) when staff have disabled the app. Treat either as "signed
out". Treat a network error or a 5xx as "try again later", and keep the token.

## Access tokens for your API

If your API should check access tokens without calling Remy ID on every request, ask staff to add your app with an
app ID. Your app's clients may then send `resource=api://<app id>` on the authorization request and the code
exchange. Refreshes keep it. The access token is then a JWT (RFC 9068):

- header: `typ: at+jwt`, `alg: EdDSA`, `kid`;
- claims: `iss` (your issuer), `sub`, `aud` (your resource, plus Remy ID's userinfo address), `client_id`, `azp`,
  `scope`, `sid`, `iat`, `exp` (15 minutes) and `jti`. No email address or name.

Only your app's own clients may ask for its resource. Anyone else gets `invalid_target`.

Your API checks the signature against the signing keys, `iss` exactly, that `aud` contains your resource, `typ` is
`at+jwt` (so an ID token can't pass as an access token), and `exp`. See the [jose example](#an-api-that-checks-access-tokens).

A JWT stays valid until it expires. When a person signs out, is disabled or has a refresh token revoked, Remy ID
refuses the next refresh at once, but a JWT already issued passes local checks for up to 15 minutes. Where that
matters (deleting data, payments), ask Remy ID: call userinfo with the token, which fails once the session has
ended, or use introspection from your server. [Notices](/docs/notices) tell your server when a person is disabled
or deleted.

## Sign-out

Signing a person out of your app and out of Remy ID are two steps:

1. **Your app:** revoke the refresh token at the revocation endpoint (`token=…`, `token_type_hint=refresh_token`,
   with your client credentials), then forget your tokens. Ending the Remy ID session does not end your app's
   tokens, so do this first.
2. **Remy ID (optional):** send the browser to the sign-out endpoint to end the person's Remy ID session too:

   ```text
   https://id.example.com/api/auth/oauth2/end-session
     ?id_token_hint=ID_TOKEN
     &post_logout_redirect_uri=https%3A%2F%2Fapp.example.com%2F
     &state=STATE
   ```

   With a valid `id_token_hint` for the current session, Remy ID ends it and sends the person to
   `post_logout_redirect_uri`, which must match one of your sign-out redirect URIs exactly. Without a usable hint,
   Remy ID asks the person to confirm first.

## Hints for the sign-in page

Add these to the authorization request to shape what the person sees first. A hint never grants anything.

| Parameter          | Effect                                                                                        |
| ------------------ | --------------------------------------------------------------------------------------------- |
| `login_hint=EMAIL` | Fills in the email address. Ignored unless it looks like an email address.                    |
| `idp_hint=google`  | Starts Google sign-in at once. The other ways stay one tap away.                              |
| `idp_hint=apple`   | Starts Sign in with Apple at once.                                                            |
| `idp_hint=email`   | Shows only the email code first.                                                              |
| `prompt=login`     | Asks the person to sign in again, even if they are already signed in at Remy ID.              |
| `prompt=none`      | Never shows a page. Without a Remy ID session the answer is `error=login_required`.           |
| `ui_locales=th en` | The languages you prefer for the sign-in page, most wanted first. 27 languages are available. |

`idp_hint` is Remy ID's own parameter (other providers have similar ones). A method the Remy ID hasn't set up is
ignored.

## Signing algorithm

Remy ID signs ID tokens, JWT access tokens and notices with **EdDSA (Ed25519)** only. There is no RS256 key.

These libraries were checked against Remy ID:

| Library                          | Language   | Notes                                                           |
| -------------------------------- | ---------- | --------------------------------------------------------------- |
| openid-client 6.9 (oauth4webapi) | JavaScript | Use `ClientSecretBasic`.                                        |
| jose 6                           | JavaScript | For APIs that check JWT access tokens or notices.               |
| go-oidc 3.22                     | Go         | Verifies EdDSA ID tokens with its default settings.             |
| Authlib 1.6                      | Python     | Flask, Django and Starlette integrations; Basic is its default. |

Libraries that assume RS256 need configuration, and some can't verify Ed25519 at all. Check that your library
supports EdDSA before you start. As of December 2026, two common ones can't without extra code:

- **.NET** (`Microsoft.IdentityModel`, up to 8.25) has no EdDSA support. It skips the Ed25519 signing keys quietly
  and then rejects every token with IDX10511. The
  [ScottBrady.IdentityModel](https://www.nuget.org/packages/ScottBrady.IdentityModel) package adds an
  `EdDsaSecurityKey` you can resolve the keys with. Support is tracked in
  [issue 2426](https://github.com/AzureAD/azure-activedirectory-identitymodel-extensions-for-dotnet/issues/2426).
- **Spring Security** (up to 7.2) supports RS, ES and PS algorithms only. `NimbusJwtDecoder` and the OIDC login's
  `OidcIdTokenDecoderFactory` refuse Ed25519 keys, so you need your own `JwtDecoder` (or
  `JwtDecoderFactory<ClientRegistration>`) built on Nimbus's `Ed25519Verifier`. Support is tracked in
  [issue 17098](https://github.com/spring-projects/spring-security/issues/17098).

Remy ID doesn't offer RS256 today. Offering it beside EdDSA, chosen per app, needs the sign-in library Remy ID is
built on to sign each app's ID tokens with the algorithm that app asks for, which its next version adds.

The signing key changes every 90 days. The next key appears at the signing-keys address 48 hours before it signs
anything, and an old key stays there for 30 days after it stops. Cache the keys, and fetch them again when a token
names a key (`kid`) you don't have.

## Examples

The short examples below show the calls that matter. Complete apps you can run, set by environment variables and
checked against Remy ID, are in the `examples/` folder of Remy ID's source: a Node.js web app (openid-client), a
Next.js app (Auth.js), a browser app with a backend for frontend, an API that checks access tokens (jose), Python
(Authlib) and Go (go-oidc). To see the sign-in work before you write code, [try it](/docs/try) on this site.

### Node.js with openid-client

```js
// npm install openid-client
import * as client from "openid-client";

// The issuer, with /api/auth.
const ISSUER = new URL("https://id.example.com/api/auth");
const REDIRECT_URI = "https://app.example.com/callback";

const config = await client.discovery(
  ISSUER,
  process.env.REMY_ID_CLIENT_ID,
  undefined,
  client.ClientSecretBasic(process.env.REMY_ID_CLIENT_SECRET),
);

// 1. Send the person to Remy ID. Keep the three values in their session.
export async function startSignIn(session) {
  session.verifier = client.randomPKCECodeVerifier();
  session.state = client.randomState();
  session.nonce = client.randomNonce();
  return client.buildAuthorizationUrl(config, {
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access",
    code_challenge: await client.calculatePKCECodeChallenge(session.verifier),
    code_challenge_method: "S256",
    state: session.state,
    nonce: session.nonce,
  });
}

// 2. Remy ID sends the person back to REDIRECT_URI. `currentUrl` is that request's full URL.
export async function finishSignIn(session, currentUrl) {
  const tokens = await client.authorizationCodeGrant(config, currentUrl, {
    pkceCodeVerifier: session.verifier,
    expectedState: session.state,
    expectedNonce: session.nonce,
  });
  const { sub } = tokens.claims();
  // The email address and name come from userinfo, not from the ID token.
  const profile = await client.fetchUserInfo(config, tokens.access_token, sub);
  return {
    sub,
    email: profile.email_verified ? profile.email : null,
    name: profile.name || null,
    refreshToken: tokens.refresh_token,
    idToken: tokens.id_token,
  };
}

// 3. Later: new tokens. Store the new refresh token in place of the old one.
export function refresh(refreshToken) {
  return client.refreshTokenGrant(config, refreshToken);
}

// 4. Sign-out: revoke the refresh token, then optionally end the Remy ID session.
export async function signOut(refreshToken, idToken) {
  await client.tokenRevocation(config, refreshToken, { token_type_hint: "refresh_token" });
  return client.buildEndSessionUrl(config, {
    id_token_hint: idToken,
    post_logout_redirect_uri: "https://app.example.com/",
  });
}
```

### An API that checks access tokens

For an app added with an app ID, whose clients ask for `resource=api://<app id>`:

```js
// npm install jose
import { createRemoteJWKSet, jwtVerify } from "jose";

const ISSUER = "https://id.example.com/api/auth";
const RESOURCE = "api://notes"; // api://<your app id>
// One key set for the whole process: jose caches it and fetches again for a new key.
const keys = createRemoteJWKSet(new URL(`${ISSUER}/jwks`));

export async function personFrom(request) {
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  if (!bearer) return null;
  try {
    const { payload } = await jwtVerify(bearer, keys, {
      issuer: ISSUER,
      audience: RESOURCE,
      typ: "at+jwt", // an ID token must never pass as an access token
      algorithms: ["EdDSA"],
      clockTolerance: 60,
    });
    return {
      sub: payload.sub,
      clientId: payload.client_id,
      scope: String(payload.scope).split(" "),
    };
  } catch {
    return null; // answer 401
  }
}
```

### Python with Authlib (Flask)

```python
# pip install authlib flask requests
import os
from flask import Flask, redirect, session, url_for
from authlib.integrations.flask_client import OAuth

ISSUER = "https://id.example.com/api/auth"  # with /api/auth

app = Flask(__name__)
app.secret_key = os.environ["SESSION_SECRET"]
oauth = OAuth(app)
oauth.register(
    name="remy_id",
    server_metadata_url=f"{ISSUER}/.well-known/openid-configuration",
    client_id=os.environ["REMY_ID_CLIENT_ID"],
    client_secret=os.environ["REMY_ID_CLIENT_SECRET"],
    client_kwargs={
        "scope": "openid profile email offline_access",
        "code_challenge_method": "S256",
    },
)


@app.route("/login")
def login():
    return oauth.remy_id.authorize_redirect(url_for("callback", _external=True))


@app.route("/callback")
def callback():
    token = oauth.remy_id.authorize_access_token()  # checks state, PKCE and the ID token
    profile = oauth.remy_id.userinfo(token=token)  # the email address and name come from userinfo
    session["user"] = {"sub": token["userinfo"]["sub"], "email": profile["email"]}
    return redirect("/")
```

Authlib authenticates with HTTP Basic by default, which is what Remy ID expects.

### A web app that runs only in the browser

The token endpoint doesn't answer cross-origin requests from browsers, so a single-page app can't exchange the code
itself. Do the exchange on a server (a "backend for frontend") and keep the tokens there: the browser holds only a
session cookie, and its script calls only its own backend. The `browser-bff` example in the `examples/` folder is
one, on openid-client. (The [try-it page](/docs/try) runs the whole sign-in in the browser only because it is
served from the Remy ID's own address.)

## Errors

### Shown on Remy ID's page

When Remy ID can't trust the redirect URI, it never sends the person back to it. It shows the error on its own
sign-in page instead:

| Error              | Description            | What to do                                                           |
| ------------------ | ---------------------- | -------------------------------------------------------------------- |
| `invalid_client`   | `client not found`     | The `client_id` is wrong, or the app was deleted.                    |
| `client_disabled`  | `client is disabled`   | Staff have disabled the app. Ask them why.                           |
| `invalid_redirect` | `invalid redirect uri` | The `redirect_uri` doesn't exactly match one registered for the app. |

### Sent back to your redirect URI

These arrive as `error` and `error_description` on your redirect URI, with your `state` and `iss`:

| Error             | When                                                                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `access_denied`   | The person chose "Deny access"; or the app is for staff only and they aren't staff; or their account is disabled. The description says which. |
| `invalid_request` | PKCE is missing (`pkce is required for this client`) or isn't S256.                                                                           |
| `invalid_scope`   | `openid` is missing, or a scope isn't one the app may ask for.                                                                                |
| `invalid_target`  | The `resource` isn't your app's own.                                                                                                          |
| `login_required`  | `prompt=none` and the person isn't signed in at Remy ID.                                                                                      |

### From the token endpoint

These come back as JSON with status 400 or 401:

| Error            | When                                                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_client` | Wrong client secret (`invalid client_secret`); the secret was sent in the body (`client registered for client_secret_basic cannot use client_secret_post`); or staff have disabled the app (401). |
| `invalid_grant`  | The code is wrong, expired or already used, or the redirect URI or code verifier doesn't match; or the refresh token was revoked, expired or reused; or the person's account is disabled.         |

### Everywhere

- **401 `invalid_token`** at userinfo: the access token is wrong, expired or revoked. Refresh, or sign the person in
  again.
- **429**: too many requests. Remy ID limits requests per app, per access token, per email address and per IP
  address. Wait and try again; for token requests, share one client and avoid refreshing more often than you need.
