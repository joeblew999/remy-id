// Better Auth's oauth-provider adds client and consent management over HTTP for any signed-in
// session (it asks a `clientPrivileges` hook, and with none it allows everyone). In Remy ID apps
// are registered only through the contract (`clients.register`: staff, the redirect rules, the
// audit door) and people manage their apps on /account (`account.apps.*`), so those endpoints are
// switched off in src/auth.ts (`disabledPaths`). A person with an account must not be able to make
// an OAuth client of their own, list or change anyone's, or touch consents behind /account.
import { afterAll, describe, expect, it } from "vite-plus/test";
import { rows, setupTestEnv } from "./_env";
import { Browser, Mailbox, authWorld, insertClient } from "./auth-harness";

const ADMIN = "admin@remy-id.test";
const PERSON = "person@example.com";

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
afterAll(() => mail.dispose());

/** Every client or consent endpoint of the plugin that a browser could reach. */
const CLOSED: ReadonlyArray<readonly [method: "GET" | "POST", path: string]> = [
  ["POST", "/oauth2/create-client"],
  ["GET", "/oauth2/get-client?client_id=existing-app"],
  ["GET", "/oauth2/get-clients"],
  ["POST", "/oauth2/update-client"],
  ["POST", "/oauth2/client/rotate-secret"],
  ["POST", "/oauth2/delete-client"],
  ["GET", "/oauth2/get-consent?id=x"],
  ["GET", "/oauth2/get-consents"],
  ["POST", "/oauth2/update-consent"],
  ["POST", "/oauth2/delete-consent"],
  ["GET", "/oauth2/public-client?client_id=existing-app"],
  ["POST", "/oauth2/public-client-prelogin"],
];

const NEW_CLIENT = {
  client_name: "Not Remy",
  redirect_uris: ["https://attacker.example/callback"],
  token_endpoint_auth_method: "client_secret_post",
};

async function signedIn(email: string): Promise<Browser> {
  const w = await authWorld(fx, ADMIN);
  const browser = new Browser(w, mail);
  const res = await browser.signIn(email);
  expect(res.status).toBe(200);
  return browser;
}

function send(browser: Browser, method: "GET" | "POST", path: string): Promise<Response> {
  return method === "GET"
    ? browser.send(path)
    : browser.postJson(
        path,
        path === "/oauth2/create-client" ? NEW_CLIENT : { client_id: "existing-app" },
      );
}

describe("Better Auth's client and consent endpoints", () => {
  for (const who of [PERSON, ADMIN]) {
    it(`are closed to ${who === ADMIN ? "staff" : "a person"} signed in`, async () => {
      await insertClient(fx.db, "existing-app");
      const browser = await signedIn(who);
      for (const [method, path] of CLOSED) {
        const res = await send(browser, method, path);
        expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 404`);
      }
      const clients = await rows<{ clientId: string }>(fx.db, "SELECT clientId FROM oauthClient");
      expect(clients.map((c) => c.clientId)).toEqual(["existing-app"]);
    });
  }

  it("leave the sign-in flow's own endpoints open", async () => {
    const browser = await signedIn(PERSON);
    for (const path of ["/oauth2/consent", "/oauth2/continue"]) {
      const res = await browser.postJson(path, {});
      expect(`${path} ${res.status}`).not.toBe(`${path} 404`);
    }
  });
});
