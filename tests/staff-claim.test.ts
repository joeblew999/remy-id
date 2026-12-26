// The `staff` claim goes only to first-party clients (plans/product.md stage 7,
// src/lib/staff-claim.ts): in the ID token (an oauth-provider extension, handed the client) and at
// userinfo (by the access token's client id). An app not marked first party never learns who is on
// staff, not even `staff: false`. Real Better Auth over HTTP on Void's local D1.
import { decodeJwt } from "jose";
import type { JWTPayload } from "jose";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { setClientFirstParty } from "../server/lib/admin/policy";
import { OIDC_SCOPES } from "../server/lib/admin/scopes";
import { Browser, Mailbox, authWorld, insertClient, pkce, redeem } from "./auth-harness";
import type { AuthWorld } from "./auth-harness";
import { setupTestEnv } from "./_env";

const STAFF = "staff@remy-id.test";
const MEMBER = "member@remy-id.test";

const fx = setupTestEnv({ ADMIN_EMAILS: STAFF });
const mail = new Mailbox();
afterAll(() => mail.dispose());

const TokensSchema = z.object({ access_token: z.string(), id_token: z.string() });
const ClaimsSchema = z.record(z.string(), z.json());

/** `email` signs in to `clientId` and gets its tokens; the ID token's claims and userinfo's. */
async function signInTo(
  w: AuthWorld,
  client: Awaited<ReturnType<typeof insertClient>>,
  email: string,
): Promise<{ idToken: JWTPayload; userinfo: z.infer<typeof ClaimsSchema> }> {
  const browser = new Browser(w, mail);
  expect((await browser.signIn(email)).status).toBe(200);
  const p = pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: client.redirectUri,
    scope: OIDC_SCOPES.join(" "),
    state: "staff-claim",
    code_challenge: p.challenge,
    code_challenge_method: "S256",
  });
  const authorized = await browser.send(`/oauth2/authorize?${query.toString()}`);
  const code = new URL(authorized.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const issued = await redeem(w, client, code, p);
  expect(issued.status).toBe(200);
  const tokens = TokensSchema.parse(await issued.json());
  const info = await w.handle(
    new Request(`${w.base}/api/auth/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }),
  );
  expect(info.status).toBe(200);
  return {
    idToken: decodeJwt(tokens.id_token),
    userinfo: ClaimsSchema.parse(await info.json()),
  };
}

describe("the staff claim", () => {
  it("goes to a first-party client: true for staff, false for everyone else", async () => {
    const w = await authWorld(fx, STAFF);
    const app = await insertClient(w.db, "first-party-app", { firstParty: true });
    const staff = await signInTo(w, app, STAFF);
    expect(staff.idToken).toHaveProperty("staff", true);
    expect(staff.userinfo).toHaveProperty("staff", true);
    const member = await signInTo(w, app, MEMBER);
    expect(member.idToken).toHaveProperty("staff", false);
    expect(member.userinfo).toHaveProperty("staff", false);
  });

  it("never goes to a client that isn't first party, in the ID token or at userinfo", async () => {
    const w = await authWorld(fx, STAFF);
    const app = await insertClient(w.db, "outside-app");
    const staff = await signInTo(w, app, STAFF);
    expect(staff.idToken).not.toHaveProperty("staff");
    expect(staff.userinfo).not.toHaveProperty("staff");
    // The rest of the claims are as before.
    expect(staff.userinfo).toHaveProperty("email", STAFF);
    expect(staff.idToken).toHaveProperty("locale");
  });

  it("follows the flag: marking a client first party later starts the claim", async () => {
    const w = await authWorld(fx, STAFF);
    const app = await insertClient(w.db, "later-app", { firstParty: false });
    expect((await signInTo(w, app, STAFF)).idToken).not.toHaveProperty("staff");
    await setClientFirstParty(app.clientId, true);
    const after = await signInTo(w, app, STAFF);
    expect(after.idToken).toHaveProperty("staff", true);
    expect(after.userinfo).toHaveProperty("staff", true);
  });
});
