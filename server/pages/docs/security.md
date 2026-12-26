---
title: Security model
description: How Remy ID protects accounts and apps. Sign-in codes, passkeys, rate limits, tokens, signing keys, the audit log and the admin area.
order: 6
nav: Security model
---

# Security model

Remy ID holds as little as it can, and every change to it leaves a record. This page describes how it protects
the people who sign in, the apps that rely on it, and its own admin area.

[[toc]]

## Signing in

- **No passwords.** People sign in with a code sent to their email, with Google, with Apple, or with a passkey.
  There is no password to steal or reuse.
- **Sign-in codes** are 6 digits, work for 10 minutes and allow 3 tries. Remy ID stores only a hash of each code,
  so reading the database never reveals a usable one.
- **Turnstile** checks that a person, not a script, asks for each code on the sign-in page.
- **Passkeys** are added from the account page and sign in with the device's own check (a fingerprint, a face or a
  PIN), with no address and no code. A passkey works only on the site it was made on, so a look-alike site can't
  use it. Remy ID keeps only its public key. Adding or removing one needs a sign-in on that device within the last
  24 hours, each person may have up to 20, and the last way into an account can't be removed.
- **Changing the email address** sends a code to the new address; the change happens only when that code comes
  back, and only within 24 hours of signing in on that device. An address that already belongs to another account
  gets no code and the same answer, so the form can't be used to find out who has an account. Staff addresses
  can't be changed this way. The apps the person uses are told the new address through [notices](/docs/notices).
- **Rate limits** count requests before they reach the sign-in logic: codes sent per email address and per IP
  address, code checks per email address, token requests per app, userinfo calls per access token, and a loose
  limit per IP address on everything else. A request over a limit gets 429.
- **Linking providers** never joins two accounts by accident. A Google or Apple account that already belongs to
  another Remy ID is refused, and only staff can merge the two.
- **Security emails** tell the person, in their language, when their account's email address changes (both the
  old and the new address are told), when Google or Apple is connected or disconnected, when a passkey is added or
  removed, and when the account is deleted or merged. They never contain a link or a code, so a message that does is not from Remy ID.
- **Their own record** is on their account page: recent sign-ins and failed attempts, and "Download my data", a
  JSON copy of what Remy ID keeps about them.

## Apps and tokens

- **Only staff register apps.** There is no self-service or dynamic registration. Redirect URIs must match exactly:
  `https://` for web apps, a private-use scheme or `http://127.0.0.1` for native apps. An app's setup script uses a
  registration credential staff issued for its one client, never Remy ID's own secret; it is stored hashed and can
  be revoked at once.
- **The `staff` claim** goes only to apps staff mark as first party, so an outside app can't learn who runs Remy ID.
- **PKCE with S256** is required for every app. Each redirect carries `iss` (RFC 9207) so an app can't be tricked
  into sending a code to the wrong provider.
- **Client secrets and tokens are stored hashed.** A client secret is shown once, when it is created.
- **Authorization codes** work once, for 10 minutes. Presenting a code again revokes the tokens it gave.
- **Refresh tokens rotate.** Reusing an old one (after a 30-second grace for lost responses) ends every token from
  that sign-in.
- **Staff-only apps** give no code or token to anyone outside the staff list.
- **A disabled account** gets no session, no code and no refreshed token, and the apps it used are told at once
  through [notices](/docs/notices).

## Signing keys

- Tokens and notices are signed with **Ed25519** keys. The private halves are stored encrypted with the server's
  secret.
- A new key is published **48 hours** before it signs anything, so every app's cached keys already have it, and it
  takes over every **90 days**. An old key stays published for **30 days** after it stops, so tokens it signed
  still verify.
- Staff can **retire** a key (it stops signing after a 25-hour grace period) or **revoke** a compromised key at
  once.

## The admin area

- **Staff** are the email addresses on the staff list. The admin area and its actions check it on every request.
- **Every action has one access rule.** The admin area, the command line and MCP call the same actions, so none
  of them has a back door. MCP tokens carry only the scopes granted to the connector, and never the ones that
  delete accounts or change keys.
- **The audit log** records every change staff make. The record is written before the change runs; if it can't be
  written, the change is refused. It also records sign-ins and failed sign-ins, and is kept for 30 days.
- **Cloudflare Access** can stand in front of the admin area and the staff actions: staff prove their email address
  with a one-time PIN before Remy ID's own sign-in, and the command line uses a service token.

## What Remy ID keeps

- About each person: their email address, display name, language, linked Google or Apple accounts, their
  passkeys (a name, the public key and which password manager holds it, never a private key), and their
  sessions with the city and network each started from (so they can recognise their devices).
- The audit log keeps, for each event, the email address involved and the request's IP address, country and
  browser, for 30 days.
- Log lines carry no email address, name, IP address or token.
- Expired sessions, tokens and codes are deleted every day. Deleting an account removes the person's sessions,
  linked accounts, passkeys, tokens and consents, and tells the apps they used.
