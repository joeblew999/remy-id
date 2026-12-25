# Next.js sign-in with Auth.js

A small Next.js app (App Router) that signs people in with Remy ID, using [Auth.js](https://authjs.dev) (`next-auth`
v5) and its generic OpenID Connect provider. It shows sending the person to Remy ID, the callback Auth.js handles,
reading their email address and name from userinfo, and signing out of the app and of Remy ID.

## What you need

- Node.js 20.9 or later (Next.js 16 needs it).
- A web app registered with your Remy ID, with the redirect URI `http://localhost:3000/api/auth/callback/remy-id`
  (your `AUTH_URL` followed by `/api/auth/callback/remy-id`, Auth.js's callback for the provider `remy-id`). Its
  staff give you a client ID and a client secret.

`next-auth` v5 is published as a beta; this example pins `5.0.0-beta.32`.

## Settings

| Variable                | Value                                                                        |
| ----------------------- | ---------------------------------------------------------------------------- |
| `REMY_ID_ISSUER`        | Your issuer: the Remy ID's address followed by `/api/auth`, exactly.         |
| `REMY_ID_CLIENT_ID`     | Your client ID.                                                              |
| `REMY_ID_CLIENT_SECRET` | Your client secret. Keep it on the server.                                   |
| `AUTH_SECRET`           | A long random value that encrypts Auth.js's session cookie.                  |
| `AUTH_URL`              | Where the app is reached, with no path, for example `http://localhost:3000`. |
| `PORT`                  | Optional: the port `next start` listens on, when it differs from 3000.       |

Your issuer is, for example, `https://id.example.com/api/auth`. Give Auth.js this value, not the bare address: it
reads the discovery document there and checks the issuer the document names.

Auth.js builds its callback address from `AUTH_URL`, and in production trusts no other host. The settings are
checked when the server starts (`instrumentation.js`), not when the app is built, so `npm run build` needs none of
them.

## Run it

```sh
npm ci
npm run build
REMY_ID_ISSUER=https://id.example.com/api/auth \
REMY_ID_CLIENT_ID=your-client-id \
REMY_ID_CLIENT_SECRET=your-client-secret \
AUTH_SECRET=$(openssl rand -base64 32) \
AUTH_URL=http://localhost:3000 \
npm start
```

Open `http://localhost:3000` and choose "Sign in with Remy ID". `npm run dev` works too, with the same settings.

## What it does

- `auth.js` sets up Auth.js with Remy ID as an OpenID Connect provider (`type: "oidc"`): PKCE, a `state` and a
  `nonce` (`checks`), HTTP Basic for the client secret (`client_secret_basic`, the only way Remy ID accepts it), and
  the scopes `openid profile email offline_access`.
- `/login` starts the sign-in with Auth.js's `signIn()`. Remy ID sends the person back to
  `/api/auth/callback/remy-id`, where Auth.js checks the `state`, the `iss` Remy ID adds to the redirect, the code
  verifier, the ID token and its `nonce`.
- The email address and name come from userinfo, not from the ID token. The provider sets `idToken: false`, so
  Auth.js still checks the ID token, then builds the profile from userinfo. Only a verified email address is kept.
- The `jwt` callback keeps the person's Remy ID subject (`sub`), the refresh token and the ID token in Auth.js's
  encrypted, httpOnly session cookie. The `session` callback adds only the subject: the session the app's pages and
  the browser see (`auth()`, `/api/auth/session`) never holds a token.
- `/me` answers the signed-in person as JSON (`sub`, `email`, `name`), or 401.
- Sign-out is a POST to `/logout` from the app's own page, whose `Origin` is checked. It reads the ID token, then
  signs out with Auth.js's `signOut()`: Auth.js clears its cookie, and its `signOut` event revokes the refresh token
  at Remy ID. Then it sends the browser to Remy ID's sign-out endpoint, which ends the Remy ID session and comes back
  to `AUTH_URL`. Auth.js's own sign-out page (`/api/auth/signout`) revokes the refresh token too, but leaves the
  Remy ID session as it is.

Auth.js talks to any issuer over plain `http`; it does not refuse one. This app accepts an `http` issuer only when
Remy ID runs on your own machine (`localhost` or `127.0.0.1`) and stops at start otherwise. Remy ID, for its part,
accepts `http://localhost` redirect URIs only when it runs on your own machine.
