# An API that checks access tokens (Node.js and jose)

A small API that checks Remy ID access tokens itself, with [jose](https://github.com/panva/jose), without calling
Remy ID on every request.

This works for an app that staff added with an app ID. When its clients send `resource=api://<app id>` on the
authorization request and the code exchange, the access token is a signed JWT (RFC 9068) for that resource. The
API checks:

- the signature, against the Remy ID's signing keys (fetched once and cached; a new key is fetched when a token
  names one);
- `iss`, exactly your issuer;
- `aud`, which must contain your resource;
- `typ: at+jwt`, so an ID token can't pass as an access token;
- `exp`, with a minute's leeway for clocks.

## What you need

- Node.js 20 or later.
- Your app's ID, so your resource is `api://<app id>`.

## Settings

| Variable           | Value                                                                |
| ------------------ | -------------------------------------------------------------------- |
| `REMY_ID_ISSUER`   | Your issuer: the Remy ID's address followed by `/api/auth`, exactly. |
| `REMY_ID_RESOURCE` | Your resource, `api://<app id>`.                                     |
| `PORT`             | The port to listen on. Default `4000`.                               |

## Run it

```sh
npm ci
REMY_ID_ISSUER=https://id.example.com/api/auth REMY_ID_RESOURCE=api://notes npm start
curl -H "Authorization: Bearer $ACCESS_TOKEN" http://localhost:4000/me
```

`GET /me` answers `{ "sub", "clientId", "scope" }` for a valid token, and 401 for anything else. Link your records
to `sub`, never to an email address.

A JWT stays valid until it expires, 15 minutes after it was issued. Where that matters (deleting data, payments),
also ask Remy ID: call userinfo with the token, or use introspection from your server.
