---
title: Notices to your app
description: The security events Remy ID sends to your app's events URL when a person is disabled, enabled, deleted, merged or changes their email address. Format, verification, retries and a receiver.
order: 3
nav: Notices to your app
---

# Notices to your app

When something happens to a person's Remy ID, Remy ID tells the apps that person has used. It sends each app a
**notice**: a signed Security Event Token (SET, RFC 8417), pushed to the app's **events URL** over HTTPS (RFC 8935).
Your server verifies it and acts on it, for example by ending the person's sessions in your app.

[[toc]]

## Set up your events URL

Ask the staff of your Remy ID to set an events URL on your app's client, for example
`https://app.example.com/remy-id/events`. It must use `https://` (`http://localhost` is accepted for
development), with no fragment and no user name or password in it.

Each client has its own events URL. If your app has a web client and a native client and both have one, each
receives its own copy of a notice.

Only apps the person actually used are told: apps they gave consent to, or that redeemed a code or refresh token
for them. An app with no events URL isn't told, and staff see that it wasn't.

## The five events

Each notice carries exactly one event. The event's name is a URI: four come from the OpenID RISC profile, and one is
Remy ID's own.

| Event                | URI                                                                      | What happened, and what to do                                                                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account-disabled`   | `https://schemas.openid.net/secevent/risc/event-type/account-disabled`   | Staff disabled the account, or it lost its only way in (its Apple Account was deleted). Remy ID has ended its sessions and tokens. End the person's sessions in your app and stop serving them. Keep their data. |
| `account-enabled`    | `https://schemas.openid.net/secevent/risc/event-type/account-enabled`    | Staff enabled the account again. The person signs in again through Remy ID. Nothing to undo; never lift your app's own restrictions because of it.                                                               |
| `account-purged`     | `https://schemas.openid.net/secevent/risc/event-type/account-purged`     | The account was deleted, by the person or by staff. The `sub` will never come back. Delete or anonymise the person's data as your app's rules say, and remove its link to Remy ID.                               |
| `identifier-changed` | `https://schemas.openid.net/secevent/risc/event-type/identifier-changed` | The person's email address changed. The notice doesn't carry it: read the new one from userinfo the next time you have an access token for them. Keep your records linked by `sub`.                              |
| `identity-merged`    | `https://remy-id.ubuntusoftware.net/secevent/identity-merged`            | Staff merged two Remy IDs of one person. The `sub` in `subject` no longer exists; `into.sub` is the one that stays. Move your records from the old `sub` to the new one (merge them if you have both).           |

`identity-merged` is Remy ID's own event, because RISC has none for a merge. Its URI is a fixed name, the same on
every Remy ID; nothing is served at it.

## What a notice looks like

Remy ID POSTs the token as the whole request body:

```http
POST /remy-id/events HTTP/1.1
Host: app.example.com
Content-Type: application/secevent+jwt
Accept: application/json

eyJhbGciOiJFZERTQSIsImtpZCI6Ii4uLiIsInR5cCI6InNlY2V2ZW50K2p3dCJ9.eyJpc3MiOi...
```

The token's header and claims, decoded:

```json
{ "alg": "EdDSA", "kid": "…", "typ": "secevent+jwt" }
```

```json
{
  "iss": "https://id.example.com/api/auth",
  "aud": "YOUR_CLIENT_ID",
  "jti": "5f0c2b5e-0d55-4f0e-9a43-2a4c4b1b2f61",
  "iat": 1798118902,
  "sub_id": {
    "format": "iss_sub",
    "iss": "https://id.example.com/api/auth",
    "sub": "Tzpcu9VGOAB2opGWL3JD3woW9pmggg5N"
  },
  "events": {
    "https://remy-id.ubuntusoftware.net/secevent/identity-merged": {
      "subject": {
        "format": "iss_sub",
        "iss": "https://id.example.com/api/auth",
        "sub": "Tzpcu9VGOAB2opGWL3JD3woW9pmggg5N"
      },
      "into": {
        "format": "iss_sub",
        "iss": "https://id.example.com/api/auth",
        "sub": "mpHY4E5JfnPxihBB2iunAnRzTkv9onKG"
      }
    }
  }
}
```

- `iss` is your issuer, the same as in ID tokens.
- `aud` is your client ID: one notice per client.
- `jti` is unique per notice. A notice sent again keeps its `jti`.
- `iat` is when the notice was made.
- The person appears twice, as `sub_id` (Shared Signals style) and as `subject` inside the event (RISC style). Both
  hold the same `sub` your app got in its ID tokens.
- `into` appears only in `identity-merged`.
- There is no `exp` (a notice records something that happened; it doesn't expire) and no top-level `sub` (so a
  notice can never pass as an ID token or access token).

## Verify it

Check every notice before you act on it:

1. `Content-Type` is `application/secevent+jwt`.
2. The signature verifies against the same signing keys as ID tokens (`https://id.example.com/api/auth/jwks`), with
   `alg` `EdDSA`.
3. The header's `typ` is `secevent+jwt`.
4. `iss` is your issuer, exactly.
5. `aud` is your client ID.

## Answer it

- Answer **202** for every notice that verifies, including one you have seen before and one about a person you
  don't know (so your answer never reveals who your users are).
- Answer **400** with a JSON body when it doesn't verify, for example
  `{"err": "authentication_failed", "description": "The notice did not verify."}` (RFC 8935 §2.3).
- Answer within 10 seconds. Remy ID doesn't follow redirects.

## Retries

Any answer other than 2xx, a timeout or a network error counts as not delivered. Remy ID tries again after 1
minute, 5 minutes, 15 minutes, 1 hour, 3 hours and then every 6 hours, for 24 hours from when the notice was made.
After that it gives up and records the failure where staff can see it.

When a newer notice about the same person for the same client is made before an older one is delivered, the older
one is dropped. An `account-enabled` replaces a waiting `account-disabled` (and the reverse), `account-purged` and
`identity-merged` replace everything waiting, and `identifier-changed` replaces an older `identifier-changed`.

Delivery is at least once. Store each `jti` you accept for a few days, and acknowledge a repeat with 202 without
acting on it again. Apply notices about one person in `iat` order: ignore one older than the last you applied for
that `sub`, so a late `account-disabled` never undoes a newer `account-enabled`.

## A receiver

A receiver in TypeScript with [jose](https://github.com/panva/jose), for any runtime with the Fetch API. It handles
all five events, and logs an event it doesn't know instead of dropping it silently.

```ts
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTPayload } from "jose";

const ISSUER = "https://id.example.com/api/auth";
const CLIENT_ID = "YOUR_CLIENT_ID";
const keys = createRemoteJWKSet(new URL(`${ISSUER}/jwks`));

const RISC = "https://schemas.openid.net/secevent/risc/event-type/";
const EVENTS = {
  [`${RISC}account-disabled`]: "account-disabled",
  [`${RISC}account-enabled`]: "account-enabled",
  [`${RISC}account-purged`]: "account-purged",
  [`${RISC}identifier-changed`]: "identifier-changed",
  "https://remy-id.ubuntusoftware.net/secevent/identity-merged": "identity-merged",
} as const;

type Subject = { format: "iss_sub"; iss: string; sub: string };
type EventBody = { subject: Subject; into?: Subject };

// Your app's storage and actions.
interface Store {
  /** Records the jti; false if it was already there. */
  firstTime(jti: string): Promise<boolean>;
  /** The iat of the last notice applied for this person, or 0. */
  lastApplied(sub: string): Promise<number>;
  markApplied(sub: string, iat: number): Promise<void>;
  endSessions(sub: string): Promise<void>;
  deletePerson(sub: string): Promise<void>;
  refreshEmailLater(sub: string): Promise<void>;
  moveRecords(fromSub: string, toSub: string): Promise<void>;
}

function refuse(description: string): Response {
  return Response.json({ err: "authentication_failed", description }, { status: 400 });
}

export async function remyIdNotice(request: Request, store: Store): Promise<Response> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/secevent+jwt") {
    return Response.json(
      { err: "invalid_request", description: "Expected application/secevent+jwt." },
      { status: 400 },
    );
  }
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(await request.text(), keys, {
      issuer: ISSUER,
      audience: CLIENT_ID,
      typ: "secevent+jwt", // never accept an ID token or access token here
      algorithms: ["EdDSA"],
    }));
  } catch {
    return refuse("The notice did not verify.");
  }

  const jti = String(payload.jti ?? "");
  const iat = Number(payload.iat ?? 0);
  if (!jti || !(await store.firstTime(jti))) {
    return new Response(null, { status: 202 }); // a repeat: already handled
  }

  const [uri, body] = Object.entries((payload.events ?? {}) as Record<string, EventBody>)[0] ?? [];
  const sub = body?.subject?.sub;
  const event = uri ? EVENTS[uri as keyof typeof EVENTS] : undefined;
  if (!sub || !event) {
    console.warn("Remy ID notice with an event this app doesn't handle", uri);
    return new Response(null, { status: 202 });
  }
  if (iat < (await store.lastApplied(sub))) {
    return new Response(null, { status: 202 }); // older than what we already applied
  }

  switch (event) {
    case "account-disabled":
      await store.endSessions(sub);
      break;
    case "account-enabled":
      break; // they sign in again through Remy ID; nothing to undo
    case "account-purged":
      await store.endSessions(sub);
      await store.deletePerson(sub);
      break;
    case "identifier-changed":
      await store.refreshEmailLater(sub);
      break;
    case "identity-merged": {
      const into = body.into?.sub;
      if (into) {
        await store.endSessions(sub);
        await store.moveRecords(sub, into);
      }
      break;
    }
  }
  await store.markApplied(sub, iat);
  return new Response(null, { status: 202 });
}
```
