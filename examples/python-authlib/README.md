# Web app sign-in with Python (Authlib and Flask)

A small Flask app that signs people in with Remy ID, using [Authlib](https://docs.authlib.org). The same routes as
the Node.js example: `/`, `/login`, `/callback`, `/me` and `/logout`.

## What you need

- Python 3.11 or later (Authlib 1.10 needs it).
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

Your issuer is, for example, `https://id.example.com/api/auth`. The app reads the discovery document at the issuer
followed by `/.well-known/openid-configuration`.

## Run it

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
REMY_ID_ISSUER=https://id.example.com/api/auth \
REMY_ID_CLIENT_ID=your-client-id \
REMY_ID_CLIENT_SECRET=your-client-secret \
SESSION_SECRET=$(openssl rand -hex 32) \
.venv/bin/python app.py
```

Open `http://localhost:3000` and choose "Sign in with Remy ID". `app.py` runs Flask's development server; in
production, run the app with a WSGI server such as Gunicorn.

## What it does

- `/login` lets Authlib make the `state`, the `nonce` and the PKCE code verifier (S256), kept in the session.
- `/callback` exchanges the code. Authlib checks the `state` and the ID token with its `nonce`. The email address and
  name come from userinfo.
- `/me` answers the signed-in person as JSON, or 401.
- `/logout` revokes the refresh token, forgets the session, then sends the browser to Remy ID's sign-out endpoint.

Authlib authenticates with HTTP Basic (`client_secret_basic`) by default, which is the only way Remy ID accepts a
client secret; the app sets it anyway. Authlib accepts plain `http` for `localhost` and `127.0.0.1`, so a Remy ID
running on your own machine works without any extra setting.

Tokens are kept in memory and end when the app restarts. Use a real session store in production.
