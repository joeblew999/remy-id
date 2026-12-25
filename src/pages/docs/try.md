<script>
import DocsTry from "../../components/DocsTry.tsx" with { island: "load" }
</script>

---
title: Try sign-in
description: Run the whole OpenID Connect sign-in against this Remy ID from your browser, and see the tokens it gives an app, decoded.
order: 7
nav: Try sign-in
---

# Try sign-in

This page signs you in to itself the way an app would, against this Remy ID, and shows what the app receives. It
uses a standard OpenID Connect library in your browser, and nothing else: no Remy ID SDK, no server of its own.

## What happens

1. The page reads the issuer's discovery document, which names every endpoint it uses below.
2. **Sign in** sends you to the authorization endpoint with a PKCE challenge (S256), a `state` and a `nonce`. The
   page is a public app: it has a client ID and no secret.
3. You sign in as usual and see the consent screen, as you would for any app that isn't the Remy ID's own.
4. Back here, the page checks the `state` and the issuer, and exchanges the code and its PKCE verifier at the token
   endpoint.
5. It checks the ID token (issuer, audience, lifetime and nonce), verifies its EdDSA signature with the issuer's
   published keys, and asks the userinfo endpoint for your details.

The page asks for `openid profile email` and no refresh token. The tokens stay in this page's memory: reload it and
they are gone. **Revoke the access token** ends it at Remy ID; **Sign out of Remy ID too** also ends your Remy ID
session and brings you back here.

<DocsTry />

## What to notice

- The ID token has no `email` or `name`: the page reads them from userinfo, as every app should.
- There is no `staff` claim, even if you are on this Remy ID's staff: only first-party apps receive it.
- The access token is opaque. An app sends it to userinfo and doesn't read it. An API that needs a token it can
  check itself asks for a JWT access token with a `resource` (see [Add sign-in to your app](/docs/add-sign-in)).
- Your browser sends the sign-in to this Remy ID only. You can see each request in your browser's developer tools.

## If it says it isn't set up

The page signs in with a public app that each Remy ID registers for itself. Its staff set it up from the admin
setup page, or with `remy-id setup docs-try` from a terminal, and can remove it the same way. Until then this page
explains and does nothing else.
