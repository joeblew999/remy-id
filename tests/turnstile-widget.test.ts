// Turnstile's keys, read back from Cloudflare rather than kept in the secrets store (plans/product.md
// stage 3, cli/turnstile-widget.ts), against the fake Cloudflare: the widget named after the
// target's service, its secret from `GET …/challenges/widgets/{sitekey}` (the list leaves it out),
// a stored site key from an install before still finding a widget set up by hand, and a refusal
// told apart from an absent widget.
import { describe, expect, it } from "vite-plus/test";
import { cloudflareApi } from "../cli/cloudflare-api";
import { PERMISSION_IDS } from "../cli/cloudflare-permissions";
import { fakeCloudflare, fakeCloudflareWorld, stateOf } from "../cli/fake-cloudflare";
import type { FakeCloudflareOptions } from "../cli/fake-cloudflare";
import {
  createTurnstileWidget,
  readTurnstileWidget,
  storedTurnstileKeys,
} from "../cli/turnstile-widget";
import { ACME_STAGING } from "./_instance";

const NAME = ACME_STAGING.worker;

function fake(options: FakeCloudflareOptions = {}) {
  const world = fakeCloudflareWorld(options);
  const handler = fakeCloudflare(world);
  const fetchImpl = async (input: string, init?: RequestInit) => handler(new Request(input, init));
  const api = cloudflareApi(
    { CLOUDFLARE_API_TOKEN: "fake-token", CLOUDFLARE_ACCOUNT_ID: "fake-account" },
    fetchImpl,
  );
  if (!api) {
    throw new Error("cloudflareApi gave nothing");
  }
  return { world, api };
}

describe("Turnstile's keys from Cloudflare", () => {
  it("absent until created; then read back, the secret included, by the widget's name", async () => {
    const { world, api } = fake();
    expect(await readTurnstileWidget(api, NAME)).toEqual({ kind: "absent" });
    const created = await createTurnstileWidget(api, NAME, [ACME_STAGING.host, "localhost"]);
    if ("error" in created) {
      throw new Error(created.error);
    }
    expect(stateOf(world).widgets).toEqual([NAME]);
    const read = await readTurnstileWidget(api, NAME);
    expect(read).toEqual({
      kind: "widget",
      sitekey: created.sitekey,
      secret: created.secret,
      name: NAME,
      via: "name",
    });
    // The list never carries the secret: it came from reading the one widget.
    const listed = await api.request("GET", `/accounts/fake-account/challenges/widgets`);
    expect(JSON.stringify(listed.result)).not.toContain(created.secret);
  });

  it("another target's widget isn't this one's", async () => {
    const { api } = fake();
    await createTurnstileWidget(api, "acme-id", ["id.example.com"]);
    expect((await readTurnstileWidget(api, NAME)).kind).toBe("absent");
  });

  it("a site key an earlier setup stored still finds a widget set up by hand under another name", async () => {
    const { api } = fake();
    const shared = await createTurnstileWidget(api, "shared-widget", ["example.com"]);
    if ("error" in shared) {
      throw new Error(shared.error);
    }
    const read = await readTurnstileWidget(api, NAME, shared.sitekey);
    expect(read).toMatchObject({ kind: "widget", name: "shared-widget", via: "stored-site-key" });
    // The target's own widget, once there, comes first.
    await createTurnstileWidget(api, NAME, [ACME_STAGING.host]);
    expect(await readTurnstileWidget(api, NAME, shared.sitekey)).toMatchObject({ via: "name" });
  });

  it("a token without Turnstile is told apart from an absent widget", async () => {
    const { api } = fake({
      tokens: {
        "fake-token": { permissions: new Set(PERMISSION_IDS.filter((id) => id !== "turnstile")) },
      },
    });
    const read = await readTurnstileWidget(api, NAME);
    expect(read).toMatchObject({ kind: "unknown", refused: true });
    const created = await createTurnstileWidget(api, NAME, [ACME_STAGING.host]);
    expect(created).toMatchObject({ refused: true });
  });

  it("a stored pair counts only whole", () => {
    expect(storedTurnstileKeys({ TURNSTILE_SITE_KEY: "s", TURNSTILE_SECRET_KEY: "x" })).toEqual({
      sitekey: "s",
      secret: "x",
    });
    expect(storedTurnstileKeys({ TURNSTILE_SITE_KEY: "s" })).toBeNull();
    expect(storedTurnstileKeys({})).toBeNull();
  });
});
