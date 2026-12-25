// Cloudflare credentials from a login already on this computer (plans/product.md stage 3,
// cli/cloudflare-login.ts): the token `wrangler login` or `cf auth login` left, found where each CLI
// keeps it, renewed without a browser when it has expired (against the fake Cloudflare's token
// endpoint), and written back in the CLI's own form. Every test works in a temporary home folder,
// never the real one.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
  RENEW_MARGIN_MS,
  cloudflareLogin,
  configDir,
  loginFiles,
  parseFlatToml,
  profileName,
  readStoredLogin,
  renderLoginToml,
  shownLoginPath,
  tokenEndpoint,
} from "../cli/cloudflare-login";
import type { LoginPlace } from "../cli/cloudflare-login";
import { fakeCloudflare, fakeCloudflareWorld } from "../cli/fake-cloudflare";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const HOUR = 3_600_000;
const homes: Array<string> = [];

afterEach(() => {
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

/** A temporary home on Linux's layout unless told otherwise; the env holds only what's given. */
function place(
  options: {
    platform?: NodeJS.Platform;
    env?: Record<string, string>;
    cwd?: string;
  } = {},
): LoginPlace {
  const home = mkdtempSync(join(tmpdir(), "remy-id-login-"));
  homes.push(home);
  return {
    home,
    platform: options.platform ?? "linux",
    env: { WRANGLER_TOKEN_URL: "http://fake-cloudflare/oauth2/token", ...options.env },
    cwd: options.cwd ?? home,
  };
}

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

const wranglerToml = (token: string, expires: number, refresh = "refresh-1") =>
  [
    `oauth_token = "${token}"`,
    `expiration_time = "${new Date(expires).toISOString()}"`,
    `refresh_token = "${refresh}"`,
    `scopes = [ "account:read", "user:read", "workers:write" ]`,
    "",
  ].join("\n");

/** The fake Cloudflare's token endpoint as fetch, and the world that records its calls. */
function fakeRenewals(refreshTokens: Record<string, "all"> = { "refresh-1": "all" }) {
  const world = fakeCloudflareWorld({ refreshTokens });
  const handler = fakeCloudflare(world);
  const fetchImpl = async (input: string, init?: RequestInit) => handler(new Request(input, init));
  return { world, fetchImpl };
}

const noNetwork = async (): Promise<Response> => {
  throw new Error("no call expected");
};

/** Cloudflare's sign-in server not answering. */
const down = async (): Promise<Response> => {
  throw new Error("connect ECONNREFUSED");
};

describe("where each CLI keeps its login", () => {
  it("wrangler: <config>/.wrangler, or ~/.wrangler when that folder exists; cf: <config>/cloudflare", () => {
    const linux = place();
    expect(configDir("wrangler", linux)).toBe(join(linux.home, ".config", ".wrangler"));
    expect(configDir("cf", linux)).toBe(join(linux.home, ".config", "cloudflare"));
    const mac = place({ platform: "darwin" });
    expect(configDir("wrangler", mac)).toBe(join(mac.home, "Library", "Preferences", ".wrangler"));
    const xdg = place({ env: { XDG_CONFIG_HOME: "/elsewhere" } });
    expect(configDir("cf", xdg)).toBe(join("/elsewhere", "cloudflare"));
    const windows = place({
      platform: "win32",
      env: { APPDATA: String.raw`C:\Users\x\AppData\Roaming` },
    });
    expect(configDir("cf", windows)).toBe(
      join(String.raw`C:\Users\x\AppData\Roaming`, "xdg.config", "cloudflare"),
    );
    // wrangler's legacy home wins when it exists.
    const legacy = place();
    mkdirSync(join(legacy.home, ".wrangler"));
    expect(configDir("wrangler", legacy)).toBe(join(legacy.home, ".wrangler"));
    expect(configDir("cf", legacy)).toBe(join(legacy.home, ".config", "cloudflare"));
  });

  it("the profile: CLOUDFLARE_AUTH_PROFILE, else the longest bound folder holding the working folder, else default", () => {
    const named = place({ env: { CLOUDFLARE_AUTH_PROFILE: "work" } });
    expect(loginFiles("wrangler", named).plain).toMatch(/config[/\\]work\.toml$/);
    const bound = place({ cwd: "/projects/acme/app" });
    write(
      join(configDir("cf", bound), "profiles", "directory-bindings.json"),
      JSON.stringify({ "/projects": "outer", "/projects/acme": "acme", "/projects/acmeX": "no" }),
    );
    expect(profileName("cf", bound)).toBe("acme");
    expect(loginFiles("cf", bound).plain).toMatch(/config[/\\]acme\.json$/);
    expect(profileName("wrangler", bound)).toBe("default");
  });

  it("the token endpoint: WRANGLER_TOKEN_URL, else the auth domain's /oauth2/token", () => {
    expect(tokenEndpoint({})).toBe("https://dash.cloudflare.com/oauth2/token");
    expect(tokenEndpoint({ WRANGLER_AUTH_DOMAIN: "dash.staging.cloudflare.com" })).toBe(
      "https://dash.staging.cloudflare.com/oauth2/token",
    );
    expect(tokenEndpoint({ WRANGLER_TOKEN_URL: "http://x/t" })).toBe("http://x/t");
  });
});

describe("reading a login", () => {
  it("finds nothing in an empty home, naming where it looked", async () => {
    const here = place();
    const read = await cloudflareLogin(here, noNetwork, NOW);
    expect(read.kind).toBe("none");
    if (read.kind === "none") {
      expect(read.looked).toEqual([
        loginFiles("wrangler", here).plain,
        loginFiles("cf", here).plain,
      ]);
      expect(read.problems).toEqual([]);
    }
  });

  it("reads a fresh wrangler login without asking Cloudflare", async () => {
    const here = place();
    const file = loginFiles("wrangler", here).plain;
    write(file, wranglerToml("oauth-wrangler", NOW + HOUR));
    const read = await cloudflareLogin(here, noNetwork, NOW);
    expect(read).toEqual({
      kind: "token",
      source: "wrangler",
      file,
      token: "oauth-wrangler",
      expiresAt: NOW + HOUR,
      renewed: false,
    });
  });

  it("reads wrangler's legacy home, and a cf login when there is no wrangler one", async () => {
    const legacy = place();
    write(
      join(legacy.home, ".wrangler", "config", "default.toml"),
      wranglerToml("legacy", NOW + HOUR),
    );
    expect((await cloudflareLogin(legacy, noNetwork, NOW)).kind).toBe("token");

    const cf = place();
    const file = loginFiles("cf", cf).plain;
    write(
      file,
      JSON.stringify({
        oauth_token: "oauth-cf",
        expiration_time: new Date(NOW + HOUR).toISOString(),
        refresh_token: "r",
        scopes: [],
      }),
    );
    const read = await cloudflareLogin(cf, noNetwork, NOW);
    expect(read.kind === "token" && read.source).toBe("cf");
    expect(read.kind === "token" && read.token).toBe("oauth-cf");
  });

  it("names an encrypted login (its key in the keychain) and never reads it", async () => {
    const here = place();
    write(loginFiles("cf", here).encrypted, "not readable");
    const read = await cloudflareLogin(here, noNetwork, NOW);
    expect(read.kind).toBe("none");
    if (read.kind === "none") {
      expect(read.problems).toHaveLength(1);
      expect(read.problems[0]?.problem).toContain("kept encrypted");
      expect(read.problems[0]?.problem).toContain("does not read");
    }
  });

  it("names a file that holds no token", async () => {
    const here = place();
    write(loginFiles("wrangler", here).plain, `api_token = "x"\n`);
    const read = await cloudflareLogin(here, noNetwork, NOW);
    expect(read.kind === "none" && read.problems[0]?.problem).toContain(
      "holds no wrangler login token",
    );
  });
});

describe("renewing an expired login, as the CLI does", () => {
  it("trades the refresh token at Cloudflare's endpoint and writes the four fields back, 0600", async () => {
    const here = place();
    const file = loginFiles("wrangler", here).plain;
    write(file, wranglerToml("old-token", NOW - HOUR));
    const { world, fetchImpl } = fakeRenewals();
    const read = await cloudflareLogin(here, fetchImpl, NOW);
    expect(read.kind).toBe("token");
    if (read.kind !== "token") {
      return;
    }
    expect(read.renewed).toBe(true);
    expect(read.token).not.toBe("old-token");
    expect(read.expiresAt).toBe(NOW + HOUR);
    // The fake knows the new token, and the old refresh token is spent.
    expect(world.tokens.get(read.token)?.kind).toBe("oauth");
    expect(world.refreshTokens.has("refresh-1")).toBe(false);
    expect(world.calls).toEqual([{ method: "POST", path: "/oauth2/token" }]);
    // Written back in wrangler's form, readable by its owner only.
    const stored = readStoredLogin(file, "toml");
    expect(stored?.oauth_token).toBe(read.token);
    expect(stored?.expiration_time).toBe(new Date(NOW + HOUR).toISOString());
    expect(stored?.refresh_token).not.toBe("refresh-1");
    expect(world.refreshTokens.has(stored?.refresh_token ?? "")).toBe(true);
    expect(Object.keys(parseFlatToml(readFileSync(file, "utf8")))).toEqual([
      "oauth_token",
      "expiration_time",
      "refresh_token",
      "scopes",
    ]);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("renews a token about to end, so a walk doesn't lose it midway", async () => {
    const here = place();
    write(loginFiles("wrangler", here).plain, wranglerToml("ending", NOW + RENEW_MARGIN_MS / 2));
    const { fetchImpl } = fakeRenewals();
    const read = await cloudflareLogin(here, fetchImpl, NOW);
    expect(read.kind === "token" && read.renewed).toBe(true);
  });

  it("writes cf's login back as JSON", async () => {
    const here = place();
    const file = loginFiles("cf", here).plain;
    write(
      file,
      JSON.stringify({
        oauth_token: "old",
        expiration_time: new Date(NOW - HOUR).toISOString(),
        refresh_token: "refresh-1",
        scopes: ["a"],
      }),
    );
    const { fetchImpl } = fakeRenewals();
    const read = await cloudflareLogin(here, fetchImpl, NOW);
    expect(read.kind === "token" && read.renewed).toBe(true);
    const stored = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(file, "utf8")));
    expect(Object.keys(stored)).toEqual([
      "oauth_token",
      "expiration_time",
      "refresh_token",
      "scopes",
    ]);
  });

  it("when Cloudflare refuses the renewal, says run the login again, and leaves the file alone", async () => {
    const here = place();
    const file = loginFiles("wrangler", here).plain;
    const before = wranglerToml("old-token", NOW - HOUR, "spent");
    write(file, before);
    const { fetchImpl } = fakeRenewals({});
    const read = await cloudflareLogin(here, fetchImpl, NOW);
    expect(read.kind).toBe("none");
    expect(read.kind === "none" && read.problems[0]?.problem).toContain(
      "Cloudflare refused to renew it (HTTP 400: invalid_grant): run `wrangler login` again",
    );
    expect(readFileSync(file, "utf8")).toBe(before);
    // No token in what is said.
    expect(JSON.stringify(read)).not.toContain("old-token");
  });

  it("when Cloudflare doesn't answer: an expired token says try again; a still-valid one is used", async () => {
    const expired = place();
    write(loginFiles("wrangler", expired).plain, wranglerToml("old", NOW - HOUR));
    const read = await cloudflareLogin(expired, down, NOW);
    expect(read.kind === "none" && read.problems[0]?.problem).toContain("didn't answer");

    const ending = place();
    write(loginFiles("wrangler", ending).plain, wranglerToml("still-good", NOW + 60_000));
    const kept = await cloudflareLogin(ending, down, NOW);
    expect(kept.kind === "token" && kept.token).toBe("still-good");
    expect(kept.kind === "token" && kept.renewed).toBe(false);
  });
});

describe("the file's form", () => {
  it("reads wrangler's TOML (strings, arrays over several lines, comments) and writes it back the same", () => {
    const text = [
      "# written by wrangler",
      `oauth_token = "a\\"b"`,
      `expiration_time = '2026-12-25T12:00:00.000Z'`,
      'refresh_token = "r" # a comment',
      "scopes = [",
      `  "account:read",`,
      `  "zone:read"`,
      "]",
      "[other]",
      `ignored = "x"`,
    ].join("\n");
    const parsed = parseFlatToml(text);
    expect(parsed).toEqual({
      oauth_token: 'a"b',
      expiration_time: "2026-12-25T12:00:00.000Z",
      refresh_token: "r",
      scopes: ["account:read", "zone:read"],
    });
    const again = parseFlatToml(
      renderLoginToml({
        oauth_token: 'a"b',
        expiration_time: "2026-12-25T12:00:00.000Z",
        refresh_token: "r",
        scopes: ["account:read", "zone:read"],
      }),
    );
    expect(again).toEqual(parsed);
  });

  it("shows a path under the home folder with ~", () => {
    expect(shownLoginPath("/home/x/.config/.wrangler/config/default.toml", "/home/x")).toBe(
      "~/.config/.wrangler/config/default.toml",
    );
    expect(shownLoginPath("/etc/x", "/home/x")).toBe("/etc/x");
  });
});
