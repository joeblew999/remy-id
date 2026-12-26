// Passkeys (server/lib/passkeys.ts) through the REAL src/auth.ts on Void's local D1: Better Auth's
// passkey plugin runs the WebAuthn ceremonies over HTTP, answered by a software authenticator
// (tests/_soft-authenticator.ts: ES256, "none" attestation, the person present and verified);
// account.passkeys.* list, name and remove them; the person is told by email (Mailbox).
import { call } from "@orpc/server";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { accountAuthPort } from "../server/app/account-auth";
import { router } from "../server/app/router";
import type { RpcContext } from "../server/app/rpc";
import { canRemovePasskey } from "../server/lib/account/account-methods";
import { refusalReason } from "../server/lib/account/account-refusal";
import { disableUser, findUser, purgeIdentity } from "../server/lib/account/identity-lifecycle";
import { passkeyRelyingParty } from "../server/lib/auth/passkey-site";
import { PASSKEY_LIMIT } from "../server/lib/auth/passkey-types";
import { setSignerFromAuth } from "../server/lib/auth/security-events";
import { setEmailOtpEnabled } from "../server/lib/setup/settings";
import { asSignedCli } from "./_callers";
import { exec, row, rows, setupTestEnv } from "./_env";
import {
  BASE,
  Browser,
  Mailbox,
  authWorld,
  authorizePath,
  insertClient,
  location,
  pkce,
} from "./auth-harness";
import type { AuthWorld } from "./auth-harness";
import { SoftAuthenticator } from "./_soft-authenticator";
import type { CreationOptions, RequestOptions } from "./_soft-authenticator";

const ADMIN = "admin@remy-id.test";
const PERSON = "somchai@example.com";
const META = { ip: null, country: null, userAgent: null };
const HOUR = 3_600_000;

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
afterAll(() => mail.dispose());
beforeEach(() => mail.clear());

function cookieHeader(browser: Browser): string {
  return [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

async function rpcContext(w: AuthWorld, browser: Browser): Promise<RpcContext> {
  const headers = new Headers({ origin: BASE, cookie: cookieHeader(browser) });
  const session = await w.auth.api.getSession({ headers });
  if (!session) {
    throw new Error("not signed in");
  }
  return {
    credential: {
      kind: "session",
      user: {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name ?? null,
        emailVerified: session.user.emailVerified,
      },
      sessionId: session.session.id,
    },
    env: w.env,
    request: new Request(`${BASE}/api/rpc/account`, { method: "POST", headers }),
    auth: w.auth,
    account: accountAuthPort(w.auth, headers),
  };
}

async function signedIn(w: AuthWorld, email: string): Promise<Browser> {
  const browser = new Browser(w, mail);
  expect((await browser.signIn(email)).status).toBe(200);
  return browser;
}

/** "Add a passkey" on /account: the options, the device, the verification. */
async function addPasskey(
  browser: Browser,
  device: SoftAuthenticator,
  name = "Work laptop",
): Promise<{ status: number; body: unknown; options: CreationOptions | null }> {
  const res = await browser.send(
    `/passkey/generate-register-options?name=${encodeURIComponent(name)}`,
  );
  if (res.status !== 200) {
    return { status: res.status, body: await res.json(), options: null };
  }
  const options: CreationOptions = await res.json();
  const verified = await browser.postJson("/passkey/verify-registration", {
    response: device.create(options),
    name,
  });
  return { status: verified.status, body: await verified.json(), options };
}

/**
 * "Sign in with a passkey" on /sign-in, in a browser with no session; `oauthQuery` is the app's
 * signed request the page carries (Better Auth's client adds it to the body).
 */
async function passkeySignIn(
  browser: Browser,
  device: SoftAuthenticator,
  tamper = false,
  oauthQuery?: string,
): Promise<Response> {
  const res = await browser.send("/passkey/generate-authenticate-options");
  expect(res.status).toBe(200);
  const options: RequestOptions = await res.json();
  return browser.postJson("/passkey/verify-authentication", {
    response: device.get(options, undefined, tamper),
    ...(oauthQuery ? { oauth_query: oauthQuery } : null),
  });
}

function list(w: AuthWorld, browser: Browser) {
  return w.run(async () =>
    call(router.account.passkeys.list, {}, { context: await rpcContext(w, browser) }),
  );
}

async function refusal(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
  } catch (error) {
    return refusalReason(error);
  }
  throw new Error("expected a refusal");
}

async function userIdOf(w: AuthWorld, email: string): Promise<string> {
  const found = await row(w.db, "SELECT id FROM user WHERE email = ?", email);
  return found ? String(found.id) : "";
}

interface AuditRow {
  actorEmail: string | null;
  target: string | null;
  detail: string | null;
}

async function audits(w: AuthWorld, action: string): Promise<Array<AuditRow>> {
  return rows<AuditRow>(
    w.db,
    "SELECT actorEmail, target, detail FROM audit_log WHERE action = ? ORDER BY rowid",
    action,
  );
}

/** Lets the work handed to waitUntil (notices, audit rows) finish. */
async function settle(w: AuthWorld): Promise<void> {
  await w.run(
    () =>
      new Promise((resolve) => {
        setTimeout(resolve, 20);
      }),
  );
}

describe("adding a passkey", () => {
  it("binds it to this site, files it under the address, tells the person and audits it", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    mail.clear();
    const device = new SoftAuthenticator(BASE);

    const added = await addPasskey(browser, device);
    expect(added.status).toBe(200);
    // The relying party is this site (a local Remy ID: localhost), named for Remy ID, and the
    // authenticator lists the passkey under the person's address, whatever the page named it.
    expect(added.options).toMatchObject({
      rp: { id: "localhost", name: "Remy ID" },
      user: { name: PERSON },
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    await settle(w);
    expect(mail.sent.map((m) => [m.to, m.subject])).toEqual([
      [PERSON, "A passkey was added to your Remy ID account"],
    ]);
    expect(await audits(w, "account.passkey_added")).toEqual([
      {
        actorEmail: PERSON,
        target: "passkey",
        detail: `Added a passkey named "Work laptop" to ${PERSON}`,
      },
    ]);

    const listed = await list(w, browser);
    expect(listed).toMatchObject({ limit: PASSKEY_LIMIT, signInFresh: true });
    expect(listed.passkeys).toEqual([
      {
        id: expect.any(String),
        name: "Work laptop",
        authenticator: "Apple Passwords",
        backedUp: false,
        createdAt: expect.any(Number),
        canRemove: true,
      },
    ]);
  });

  it("needs a recent sign-in, refuses past the limit and a name that is too long", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    const userId = await userIdOf(w, PERSON);
    const device = new SoftAuthenticator(BASE);

    expect((await addPasskey(browser, device, "x".repeat(101))).body).toMatchObject({
      code: "PASSKEY_NAME_TOO_LONG",
    });
    for (let n = 0; n < PASSKEY_LIMIT; n += 1) {
      await exec(
        w.db,
        `INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt)
         VALUES (?, ?, 'key', ?, ?, 0, 'singleDevice', 0, ?)`,
        `pk-${n}`,
        `Key ${n}`,
        userId,
        `cred-${n}`,
        Date.now(),
      );
    }
    const full = await addPasskey(browser, device);
    expect(full.status).toBe(400);
    expect(full.body).toMatchObject({ code: "PASSKEY_LIMIT" });

    await exec(w.db, "DELETE FROM passkey WHERE userId = ?", userId);
    await exec(
      w.db,
      "UPDATE session SET createdAt = ? WHERE userId = ?",
      Date.now() - 25 * HOUR,
      userId,
    );
    const stale = await addPasskey(browser, device);
    expect(stale.status).toBe(403);
    expect(stale.body).toMatchObject({ code: "SESSION_NOT_FRESH" });
  });

  it("lists, renames and removes only through the contract (Better Auth's HTTP paths are off)", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    for (const path of ["/passkey/list-user-passkeys"]) {
      expect((await browser.send(path)).status).toBe(404);
    }
    for (const path of ["/passkey/update-passkey", "/passkey/delete-passkey"]) {
      expect((await browser.postJson(path, { id: "x", name: "y" })).status).toBe(404);
    }
  });
});

describe("signing in with a passkey", () => {
  it("signs the person in without an address or a code, and audits it as a passkey sign-in", async () => {
    const w = await authWorld(fx, ADMIN);
    const device = new SoftAuthenticator(BASE);
    const owner = await signedIn(w, PERSON);
    expect((await addPasskey(owner, device)).status).toBe(200);
    const userId = await userIdOf(w, PERSON);

    const browser = new Browser(w, mail);
    const res = await passkeySignIn(browser, device);
    expect(res.status).toBe(200);
    const session = await w.auth.api.getSession({
      headers: new Headers({ origin: BASE, cookie: cookieHeader(browser) }),
    });
    expect(session?.user.id).toBe(userId);
    await settle(w);
    expect(await audits(w, "auth.sign_in")).toContainEqual({
      actorEmail: PERSON,
      target: "passkey",
      detail: "Signed in with a passkey",
    });
    // The person's own history names the method.
    const history = await w.run(async () =>
      call(router.account.signIns.list, { limit: 10 }, { context: await rpcContext(w, browser) }),
    );
    expect(history.items[0]).toMatchObject({ method: "passkey", outcome: "success" });

    // A forged signature: refused, and in the owner's history as a failure.
    const forged = await passkeySignIn(new Browser(w, mail), device, true);
    expect(forged.status).toBe(401);
    await settle(w);
    expect(await audits(w, "auth.sign_in_failed")).toContainEqual({
      actorEmail: PERSON,
      target: "passkey",
      detail: "Failed to sign in with a passkey",
    });
  });

  it("continues an app's sign-in, as an email code does", async () => {
    const w = await authWorld(fx, ADMIN);
    const device = new SoftAuthenticator(BASE);
    const owner = await signedIn(w, PERSON);
    expect((await addPasskey(owner, device)).status).toBe(200);
    const sport = await insertClient(w.db, "remy-sport", { skipConsent: true });

    const browser = new Browser(w, mail);
    const toSignIn = location(await browser.send(authorizePath(sport, pkce())));
    expect(toSignIn.pathname).toBe("/sign-in");
    const res = await passkeySignIn(browser, device, false, toSignIn.search.slice(1));
    expect(res.status).toBe(200);
    const body: { url?: string } = await res.json();
    const back = new URL(body.url ?? "");
    expect(`${back.origin}${back.pathname}`).toBe(sport.redirectUri);
    expect(back.searchParams.get("code")).toMatch(/.+/);
  });

  it("refuses a disabled Remy ID and a passkey made for another site", async () => {
    const w = await authWorld(fx, ADMIN);
    const device = new SoftAuthenticator(BASE);
    const owner = await signedIn(w, PERSON);
    expect((await addPasskey(owner, device)).status).toBe(200);
    const userId = await userIdOf(w, PERSON);

    // Another site's page asking this site's challenge: the origin doesn't match.
    const phishing = new SoftAuthenticator("https://remy-id.example.net");
    phishing.credentials.push(...device.credentials);
    expect((await passkeySignIn(new Browser(w, mail), phishing)).status).toBe(400);

    await w.run(() =>
      disableUser(
        { env: w.env, meta: META, signer: () => setSignerFromAuth(w.auth), defer: () => undefined },
        { userId, actorEmail: ADMIN },
      ),
    );
    const res = await passkeySignIn(new Browser(w, mail), device);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "account_disabled" });
  });
});

describe("account.passkeys", () => {
  it("renames and removes a passkey; the person is told and both are audited", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    const device = new SoftAuthenticator(BASE);
    expect((await addPasskey(browser, device)).status).toBe(200);
    const [passkey] = (await list(w, browser)).passkeys;

    const renamed = await w.run(async () =>
      call(
        router.account.passkeys.rename,
        { passkeyId: passkey.id, name: "  Phone  " },
        { context: await rpcContext(w, browser) },
      ),
    );
    expect(renamed).toEqual({ ok: true, passkeyId: passkey.id, name: "Phone" });
    expect((await list(w, browser)).passkeys[0].name).toBe("Phone");
    expect(await audits(w, "account.passkey_renamed")).toHaveLength(1);

    mail.clear();
    await w.run(async () =>
      call(
        router.account.passkeys.remove,
        { passkeyId: passkey.id },
        { context: await rpcContext(w, browser) },
      ),
    );
    expect((await list(w, browser)).passkeys).toEqual([]);
    await settle(w);
    expect(mail.sent.map((m) => [m.to, m.subject])).toEqual([
      [PERSON, "A passkey was removed from your Remy ID account"],
    ]);
    expect(await audits(w, "account.passkey_removed")).toHaveLength(1);
    // Signing in with it no longer works.
    expect((await passkeySignIn(new Browser(w, mail), device)).status).toBe(401);
  });

  it("never removes the last way in, needs a recent sign-in, and keeps passkeys to their owner", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    const userId = await userIdOf(w, PERSON);
    const device = new SoftAuthenticator(BASE);
    expect((await addPasskey(browser, device, "One")).status).toBe(200);
    // Email codes off and no provider linked: the passkey is the only way in.
    await setEmailOtpEnabled(false, ADMIN, META);
    const [only] = (await list(w, browser)).passkeys;
    expect(only).toMatchObject({ canRemove: false, blockedReason: "last_way_in" });
    const remove = (passkeyId: string, as = browser) =>
      w.run(async () =>
        call(router.account.passkeys.remove, { passkeyId }, { context: await rpcContext(w, as) }),
      );
    expect(await refusal(remove(only.id))).toBe("last_way_in");

    // A second passkey: either may go.
    expect((await addPasskey(browser, new SoftAuthenticator(BASE), "Two")).status).toBe(200);
    expect((await list(w, browser)).passkeys.map((p) => p.canRemove)).toEqual([true, true]);

    // Someone else's passkey is not found.
    await setEmailOtpEnabled(true, ADMIN, META);
    const other = await signedIn(w, "other@example.com");
    expect(await refusal(remove(only.id, other))).toBe("not_found");

    await exec(
      w.db,
      "UPDATE session SET createdAt = ? WHERE userId = ?",
      Date.now() - 25 * HOUR,
      userId,
    );
    expect(await refusal(remove(only.id))).toBe("stale_sign_in");
  });

  it("exports passkeys without their keys, and deleting the account deletes them", async () => {
    const w = await authWorld(fx, ADMIN);
    const browser = await signedIn(w, PERSON);
    const userId = await userIdOf(w, PERSON);
    expect((await addPasskey(browser, new SoftAuthenticator(BASE))).status).toBe(200);
    const data = await w.run(async () =>
      call(router.account.export, {}, { context: await rpcContext(w, browser) }),
    );
    expect(data.passkeys).toEqual([
      {
        id: expect.any(String),
        name: "Work laptop",
        authenticator: "Apple Passwords",
        backedUp: false,
        createdAt: expect.any(Number),
      },
    ]);
    expect(JSON.stringify(data)).not.toContain("publicKey");

    await w.run(async () => purgeIdentity(await findUser(userId)));
    expect(await rows(w.db, "SELECT id FROM passkey WHERE userId = ?", userId)).toEqual([]);
  });
});

describe("users.merge", () => {
  it("moves the merged Remy ID's passkeys to the kept one, which is told", async () => {
    const w = await authWorld(fx, ADMIN);
    const device = new SoftAuthenticator(BASE);
    await signedIn(w, PERSON);
    const merged = await signedIn(w, "somchai.old@example.com");
    expect((await addPasskey(merged, device)).status).toBe(200);
    const keepUserId = await userIdOf(w, PERSON);
    const mergeUserId = await userIdOf(w, "somchai.old@example.com");
    await settle(w);
    mail.clear();

    await w.run(() =>
      call(
        router.users.merge,
        { keepUserId, mergeUserId },
        {
          context: {
            ...asSignedCli(w.env, new Request(`${BASE}/api/rpc/users/merge`, { method: "POST" })),
            auth: w.auth,
          },
        },
      ),
    );
    expect(await rows(w.db, "SELECT userId FROM passkey")).toEqual([{ userId: keepUserId }]);
    await settle(w);
    expect(mail.sent.map((m) => [m.to, m.subject])).toContainEqual([
      PERSON,
      "A passkey was added to your Remy ID account",
    ]);
    // The passkey now signs in to the kept Remy ID.
    const browser = new Browser(w, mail);
    expect((await passkeySignIn(browser, device)).status).toBe(200);
    const session = await w.auth.api.getSession({
      headers: new Headers({ origin: BASE, cookie: cookieHeader(browser) }),
    });
    expect(session?.user.id).toBe(keepUserId);
  });
});

describe("where passkeys belong", () => {
  it("is the site the request reached, never a constant", () => {
    expect(passkeyRelyingParty("http://localhost:5199", {})).toEqual({
      rpID: "localhost",
      origin: "http://localhost:5199",
      rpName: "Remy ID",
    });
    expect(passkeyRelyingParty("https://remy-id.ubuntusoftware.net", {})).toMatchObject({
      rpID: "remy-id.ubuntusoftware.net",
      origin: "https://remy-id.ubuntusoftware.net",
    });
    expect(passkeyRelyingParty("https://remy-id-staging.ubuntusoftware.net", {})).toMatchObject({
      rpID: "remy-id-staging.ubuntusoftware.net",
    });
    // Any other host (a preview address): the Worker's own target's address.
    expect(
      passkeyRelyingParty("https://preview.example.net", { REMY_ID_TARGET: "staging" }),
    ).toMatchObject({ rpID: "remy-id-staging.ubuntusoftware.net" });
  });

  it("counts passkeys as ways in", () => {
    expect(canRemovePasskey({ links: 0, passkeys: 1, codesUsable: false })).toBe(false);
    expect(canRemovePasskey({ links: 0, passkeys: 2, codesUsable: false })).toBe(true);
    expect(canRemovePasskey({ links: 1, passkeys: 1, codesUsable: false })).toBe(true);
    expect(canRemovePasskey({ links: 0, passkeys: 1, codesUsable: true })).toBe(true);
  });
});
