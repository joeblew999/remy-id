---
title: Remy ID documentation
description: Add Remy ID sign-in to an app with any OpenID Connect library, receive notices about people, and run your own Remy ID.
order: 0
nav: Overview
---

# Remy ID documentation

Remy ID is a small, standard OpenID Connect provider. People sign in with a code sent to their email, with passkeys,
with Google, or with Apple, on the web and in native apps. Apps get a verified identity, and keep their own roles,
teams and permissions.

**Try the live end-to-end demo:** [Remy ID Protected API](https://remy-id-protected-api.gedw99.workers.dev) (OAuth 2.1 + PKCE sign-in against live Remy ID → local Ed25519 JWT verification on Cloudflare Workers).

These pages are for developers who connect an app to a Remy ID, and for the people who run one. They are in
English.

## Start here

| If you want to                                                                 | Read                                         |
| ------------------------------------------------------------------------------ | -------------------------------------------- |
| Add sign-in to a web app or a server, with any OpenID Connect library          | [Add sign-in to your app](/docs/add-sign-in) |
| Add sign-in to an iPhone, Android or desktop app                               | [Native apps](/docs/native-apps)             |
| Hear when a person is disabled, deleted, merged or changes their email address | [Notices to your app](/docs/notices)         |
| Run Remy ID for your own apps                                                  | [Run your own Remy ID](/docs/run-your-own)   |
| Look after a Remy ID as a member of staff                                      | [Staff guide](/docs/staff-guide)             |
| Understand how Remy ID protects accounts                                       | [Security model](/docs/security)             |

## In five minutes

In these pages, `https://id.example.com` stands for the address of the Remy ID you use. If you are reading this on
a Remy ID site, it is the address in your browser.

1. **Register your app.** Ask the Remy ID's staff to register it, with its name, type (web, native or service) and
   redirect URIs. You get a client ID, and a client secret for an app with a server.
2. **Set the issuer** in your OpenID Connect library to `https://id.example.com/api/auth`, exactly. The bare
   address fails the library's issuer check.
3. **Sign in** with the authorization code flow, PKCE (S256) and the scopes `openid profile email offline_access`.
   Web apps authenticate with HTTP Basic.
4. **Read the person:** their ID (`sub`) from the ID token, their email address and name from the userinfo
   endpoint.

## Common questions

**Does Remy ID store passwords?** No. There are no passwords: people sign in with an email code, Google or Apple.

**What does my app learn about a person?** Their Remy ID (`sub`, the same in every app on that Remy ID), email
address and whether it is verified, display name and language. An app the operator runs itself (first party) also
learns whether they are on the Remy ID's staff. Nothing about which other apps they use.

**Can my app get roles or permissions from Remy ID?** No. Remy ID answers only who the person is. Roles, teams and
permissions stay in your app, keyed by `sub`.

**Which languages do people see?** The sign-in pages and emails are in 27 languages, including Arabic, Persian and
Urdu written right to left. Your app can ask for one with `ui_locales`, and the person's choice reaches your app
as the `locale` claim.

**Which libraries work?** Any that supports EdDSA (Ed25519) signatures. See the
[list we checked](/docs/add-sign-in#signing-algorithm).

**Is there a library for my app?** Yes: `@joeblew999/remy-id-client` (`sdk/` in the repo) covers Capacitor 9 mobile apps (`./capacitor`) and Node 20+ / Cloudflare Workers / Deno / Bun API JWT verification (`./verify`). See [Native apps](/docs/native-apps) and the working apps in `apps/protected-api/` and `apps/mobile/`. Everyone else uses a standard OpenID Connect library.
