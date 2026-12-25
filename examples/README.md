# Examples

Small apps that use Remy ID with standard OpenID Connect libraries. Each takes its settings from environment
variables (the issuer, the client ID and the client secret), pins its dependencies, and has its own README.

Your issuer is always the Remy ID's address followed by `/api/auth`, exactly, for example
`https://id.example.com/api/auth`.

- **[node-web](node-web/)**: a web app that signs people in, with openid-client v6 on Hono (Node.js). Sign-in with
  PKCE, userinfo, and sign-out with the refresh token revoked.
- **[nextjs-authjs](nextjs-authjs/)**: a Next.js app (App Router) with Auth.js (`next-auth` v5) and its OpenID
  Connect provider. The email address and name from userinfo, and sign-out that revokes the refresh token and ends
  the Remy ID session.
- **[browser-bff](browser-bff/)**: a browser app with a backend for frontend. A static page whose script calls only
  its own backend (openid-client v6 on Hono), which keeps every token, calls Remy ID on the person's behalf and
  refuses cross-site requests.
- **[node-api](node-api/)**: an API that checks Remy ID's JWT access tokens itself, with jose, for an app whose
  clients ask for its resource `api://<app id>`.
- **[python-authlib](python-authlib/)**: the same web app in Python, with Authlib on Flask.
- **[go-oidc](go-oidc/)**: the same web app in Go, with go-oidc and golang.org/x/oauth2.

## Checking the examples

From the repository root:

```sh
bun run examples:check
```

It builds Remy ID, starts it on this machine, registers the examples' apps, and runs each example as its own
process against it, playing the browser's part:

- **node-web, node-api:** the whole sign-in and sign-out, and the API's answers to a real access token, no token
  and an ID token.
- **nextjs-authjs:** `next build`, `next start`, then the whole sign-in and sign-out.
- **browser-bff:** the whole sign-in through the page's own calls, a call the backend makes with the access token
  (refreshed once when Remy ID refuses it), and sign-out with the refresh token revoked. It also checks that no
  token reaches the browser and that calls without the page's CSRF header are refused.
- **go-oidc:** `go vet`, `go build`, then the whole sign-in and sign-out. Not run when Go isn't installed.
- **python-authlib:** a syntax check with any `python3`. The whole sign-in and sign-out runs too when a Python
  3.11 or later is found, in a virtual environment made from `requirements.txt`: set `REMY_ID_EXAMPLES_PYTHON` to
  its path, or have `python3.11` (or later) on `PATH`.

The Node.js examples' dependencies are installed with `npm ci` the first time, which needs the network.

What wasn't run is listed as skipped, with the reason. Set `REMY_ID_EXAMPLES_REQUIRE_ALL=1` to have a missing tool
fail the check instead. CI does, with Go and a Python 3.11 or later installed, so every example runs there.
