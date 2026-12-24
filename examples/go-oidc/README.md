# Web app sign-in with Go (go-oidc)

A small Go web app that signs people in with Remy ID, using [go-oidc](https://github.com/coreos/go-oidc) and
[golang.org/x/oauth2](https://pkg.go.dev/golang.org/x/oauth2) on `net/http`. The same routes as the Node.js
example: `/`, `/login`, `/callback`, `/me` and `/logout`.

## What you need

- Go 1.26 or later.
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

Your issuer is, for example, `https://id.example.com/api/auth`. go-oidc refuses a bare address: "issuer URL provided
to client … did not match the issuer URL returned by provider".

## Run it

```sh
REMY_ID_ISSUER=https://id.example.com/api/auth \
REMY_ID_CLIENT_ID=your-client-id \
REMY_ID_CLIENT_SECRET=your-client-secret \
SESSION_SECRET=$(openssl rand -hex 32) \
go run .
```

Open `http://localhost:3000` and choose "Sign in with Remy ID".

## What it does

- `/login` makes a `state`, a `nonce` and a PKCE code verifier (`oauth2.GenerateVerifier`, sent as an S256
  challenge), keeps them in the person's session and sends them to Remy ID.
- `/callback` checks the `state` and the `iss` Remy ID adds to the redirect, exchanges the code with the verifier,
  checks the ID token (EdDSA, taken from discovery) and its `nonce`, then reads the email address and name from
  userinfo.
- `/me` answers the signed-in person as JSON, or 401.
- `/logout` revokes the refresh token, forgets the session, then sends the browser to Remy ID's sign-out endpoint.

The app sets `oauth2.AuthStyleInHeader`: Remy ID accepts a client secret only as HTTP Basic (`client_secret_basic`).

Sessions are kept in memory and end when the app restarts. Use a real session store in production.
