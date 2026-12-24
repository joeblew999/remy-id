# Web app sign-in with Node.js (openid-client and Hono)

A small web app that signs people in with Remy ID, using [openid-client](https://github.com/panva/openid-client)
v6 on [Hono](https://hono.dev). It shows the whole authorization code flow with PKCE: sending the person to Remy ID,
the code exchange, reading their email address and name from userinfo, and signing out.

## What you need

- Node.js 22.12 or later.
- A web app registered with your Remy ID, with the redirect URI `http://localhost:3000/callback` (or your
  `APP_URL` followed by `/callback`). Its staff give you a client ID and a client secret.

## Settings

| Variable                | Value                                                                       |
| ----------------------- | --------------------------------------------------------------------------- |
| `REMY_ID_ISSUER`        | Your issuer: the Remy ID's address followed by `/api/auth`, exactly.        |
| `REMY_ID_CLIENT_ID`     | Your client ID.                                                             |
| `REMY_ID_CLIENT_SECRET` | Your client secret. Keep it on the server.                                  |
| `SESSION_SECRET`        | A long random value that signs the session cookie.                          |
| `APP_URL`               | Where the app is reached. Default `http://localhost:3000`.                  |
| `PORT`                  | Optional: the port to listen on, when it differs from the one in `APP_URL`. |

Your issuer is, for example, `https://id.example.com/api/auth`. Give the library this value, not the bare address:
the discovery document names the issuer with `/api/auth`, and openid-client checks it.

## Run it

```sh
npm ci
REMY_ID_ISSUER=https://id.example.com/api/auth \
REMY_ID_CLIENT_ID=your-client-id \
REMY_ID_CLIENT_SECRET=your-client-secret \
SESSION_SECRET=$(openssl rand -hex 32) \
npm start
```

Open `http://localhost:3000` and choose "Sign in with Remy ID".

## What it does

- `/login` makes a PKCE code verifier, a `state` and a `nonce`, keeps them in the person's session and sends them to
  Remy ID.
- `/callback` exchanges the code. openid-client checks the `state`, the `iss` Remy ID adds to the redirect, the code
  verifier, the ID token and its `nonce`. The email address and name come from userinfo.
- `/me` answers the signed-in person as JSON, or 401.
- `/logout` revokes the refresh token, forgets the session, then sends the browser to Remy ID's sign-out endpoint.

The app authenticates with HTTP Basic (`ClientSecretBasic`), the only way Remy ID accepts a client secret. It
allows plain `http` only when the issuer itself is `http`, which means a Remy ID running on your own machine.

Sessions are kept in memory and end when the app restarts. Use a real session store in production.
