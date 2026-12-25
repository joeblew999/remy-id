# A browser app with a backend for frontend

A static page (plain HTML and a small script) with a small Node.js backend that signs people in with Remy ID, using
[openid-client](https://github.com/panva/openid-client) v6 on [Hono](https://hono.dev). The backend keeps every
token. The browser gets the page, its script and one opaque, httpOnly session cookie; the page's script calls only
the backend, which calls Remy ID (or your own API) on the person's behalf.

## What you need

- Node.js 22.12 or later.
- A web app registered with your Remy ID, with the redirect URI `http://localhost:3000/bff/callback` (or your
  `APP_URL` followed by `/bff/callback`). Its staff give you a client ID and a client secret.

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

- `/` and `/app.js` serve the page (`public/index.html`) and its script (`public/app.js`).
- `/bff/login`, a link on the page, makes a PKCE code verifier, a `state` and a `nonce`, keeps them in the session
  and sends the person to Remy ID.
- `/bff/callback` exchanges the code when Remy ID sends the person back. openid-client checks the `state`, the
  `iss` Remy ID adds to the redirect, the code verifier, the ID token and its `nonce`. The email address and name
  come from userinfo; the tokens stay in the session.
- `/bff/me` answers the signed-in person as JSON, or 401.
- `/bff/api/userinfo` calls Remy ID's userinfo with the person's access token and passes on the answer. The access
  token is refreshed when it has expired, or once when Remy ID refuses it. Your own API is called the same way.
- `POST /bff/logout` revokes the refresh token, forgets the session and answers the address of Remy ID's sign-out,
  which the page then opens.

**Tokens stay on the backend.** The session cookie holds only a random session id, signed; the tokens are in the
backend's session, never in an answer to the browser. The cookie is `HttpOnly` (the page's script can't read it),
`SameSite=Lax`, and `Secure` when `APP_URL` is `https`. Answers under `/bff/` are not cached, and the page's
Content-Security-Policy lets it run only its own script and talk only to its own backend.

**Cross-site requests.** Every call the page's script makes carries the header `X-CSRF: 1`, and the backend refuses
any `/bff/` call without it except the two navigations, `/bff/login` and `/bff/callback`. A link or a form on
another site can't add a header, and a script on another site can't send one to the backend without a CORS
preflight, which the backend never approves. Sign-in and its callback change nothing until Remy ID answers, and the
`state`, PKCE and `nonce` tie that answer to this browser. A signed-in person who follows a link to `/bff/login`
stays signed in.

**Sign-out.** The backend revokes the refresh token and forgets the session first. To end the Remy ID session too,
the page sends the browser to Remy ID's sign-out with the app's client ID rather than the ID token, so no token
reaches the browser even then; Remy ID asks the person to confirm. To skip that question, keep the ID token in the
session and send it as `id_token_hint`, as the node-web example does; it then passes through the browser's address
bar.

The backend authenticates with HTTP Basic (`ClientSecretBasic`), the only way Remy ID accepts a client secret. It
allows plain `http` only when the issuer itself is `http`, which means a Remy ID running on your own machine.

Sessions are kept in memory and end when the app restarts. Use a real session store in production.
