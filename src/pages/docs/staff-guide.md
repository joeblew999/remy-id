---
title: Staff guide
description: What staff can do in Remy ID's admin area, from the command line and through MCP.
order: 5
nav: Staff guide
---

# Staff guide

Staff are the people on a Remy ID's staff list. They look after it in the admin area at `/admin`, which is in
English. Everything there can also be done from the admin command line, and much of it through MCP from an AI
assistant: all three call the same actions, with the same rules and the same audit log.

[[toc]]

## The admin area

| Area              | What you can do                                                                                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Setup**         | See which settings and sign-in methods are ready and the next step for each. Turn email sign-in codes off and on again.                                                                                                            |
| **Apps**          | Add an app as one item: its web and native clients, iPhone bundle ID, Android package and Sign in with Apple. Check it, change it, or remove it once disabled.                                                                     |
| **OAuth clients** | Register clients for web apps, native apps and services. Change redirect URIs and events URLs, rotate a secret, mark a client as staff only or first party, disable, enable and delete. Issue and revoke registration credentials. |
| **Users**         | Find accounts, see their sessions and app tokens. Sign a person out everywhere, disable, enable or delete an account, or merge two accounts of one person.                                                                         |
| **Audit log**     | Sign-in events, every change staff made, notices sent to apps and whether they arrived, and health checks.                                                                                                                         |
| **Signing keys**  | The keys that sign tokens. Retire a key with a 25-hour grace period, revoke a compromised key at once, or remove expired keys.                                                                                                     |

Some actions can't be undone, so they ask first and need the account or client to be disabled before it can be
deleted. Disabling an account signs the person out everywhere, refuses every sign-in and refresh, and sends
[notices](/docs/notices) to the apps they used. Staff accounts can't be disabled.

### Registering an app for a developer

Ask the developer for what [Add sign-in to your app](/docs/add-sign-in#register-your-app) lists. Use **Apps** when
the app has phone or desktop clients, or an API that checks access tokens itself (its resource is
`api://<app id>`). Use **OAuth clients** for a single web or service client. The client secret is shown once: hand
it to the developer through a safe channel.

New web and service clients skip the consent screen (they are treated as your own apps); native clients show it.
Turn consent on for any app that isn't yours.

Mark a client **first party** only when your organisation runs the app: only first-party apps receive the `staff`
claim, which says whether the person is on this Remy ID's staff list. New clients start without it.

If the developer's setup script registers the app itself, issue a **registration credential** for its client ID
under **OAuth clients** and hand it over through a safe channel, as you would a client secret. It can register or
update that one client and nothing else, and it can't change what you decide (staff only, consent, test sign-in,
first party). Revoke it when the developer no longer needs it; deleting the client revokes it too.

## MCP for staff

Remy ID has an MCP server at `/api/mcp`, so staff can ask an AI assistant (Claude, Cursor and others) about it. It
is for staff only: a person not on the staff list can't connect. Each tool needs a scope on the connection:

- **By default:** reading setup, apps, clients, users, the audit log and keys; turning setup items off and on.
- **Only when granted:** deleting disabled clients and removing disabled apps.
- **Never through MCP:** registering or changing clients and apps, disabling, deleting or merging accounts,
  signing people out, and changing keys. Those stay in the admin area and the command line.

A revoked scope stops working at once; after a new grant, reconnect the assistant.

## Keeping it healthy

- Remy ID checks itself every 5 minutes and emails staff when sign-ins, code emails or notices go wrong, at most
  once an hour per problem. **Audit log → Health checks** shows the same checks.
- The same alerts can also go to a webhook, signed, for a chat channel or a pager: run
  `bun run setup alerts -- --webhook <url>`. **Setup → Alert webhook** shows whether it is set up. An alert the
  webhook doesn't accept is tried again for about 80 minutes, and the audit log says when it gave up.
- For an uptime monitor, `/health?deep=1` checks the database, storage, email, queues and signing keys, and answers
  503 when one of them fails. It allows 10 checks a minute from one address.
- A daily job removes expired sessions, tokens and codes, and audit entries older than 30 days.
- Signing keys rotate by themselves every 90 days.
