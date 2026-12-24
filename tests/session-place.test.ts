// Devices with place labels (plans/remy-sport-on-remy-id.md, gap 2): where a session started, from
// Cloudflare's `request.cf`, captured once when the session is created. Local dev and every request
// that never crossed Cloudflare's edge store no place: none is invented. The last part signs in
// through remy-id's REAL src/auth.ts (over the production D1 schema on node:sqlite) with and
// without a Cloudflare-shaped request, and reads the session row.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { AsyncRemoteCallback } from "drizzle-orm/sqlite-proxy";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { describe, expect, it, vi } from "vite-plus/test";
import { adapterSchema } from "../.void/better-auth-schema";
import { deviceLabel } from "../src/lib/device";
import {
  countryName,
  placeFromCf,
  placeLabel,
  requestPlace,
  sessionPlaceHook,
} from "../src/lib/place";

const mail = vi.hoisted(() => ({ sent: new Array<{ to: string; text: string }>() }));
vi.mock("void", () => ({ waitUntil: (promise: Promise<unknown>) => promise }));
vi.mock("void/email", () => ({
  sendEmail: async (message: { to: string; text: string }) => {
    mail.sent.push(message);
    return { ok: true };
  },
}));

/** What Cloudflare puts on `request.cf` in Bangkok (trimmed to what matters, plus what must not leak). */
const BANGKOK_CF = {
  city: "Bangkok",
  region: "Bangkok",
  regionCode: "10",
  country: "TH",
  asOrganization: "AIS Fibre",
  asn: 133_481,
  colo: "BKK",
  latitude: "13.75398",
  longitude: "100.50144",
  postalCode: "10200",
  timezone: "Asia/Bangkok",
};

/** A Request as a deployed Worker receives it: `cf` set by the edge, and the client's address. */
function edgeRequest(cf: unknown, ip = "203.0.113.7"): Request {
  const request = new Request("https://remy-id.example/api/auth/sign-in/email-otp", {
    headers: { "cf-connecting-ip": ip },
  });
  Object.defineProperty(request, "cf", { value: cf });
  return request;
}

describe("placeFromCf keeps city, region, country and network only", () => {
  it("reads the four parts and nothing finer (no coordinates, no postal code)", () => {
    expect(placeFromCf(BANGKOK_CF)).toEqual({
      city: "Bangkok",
      region: "Bangkok",
      country: "TH",
      network: "AIS Fibre",
    });
  });

  it("leaves out a part that is missing, empty or not text, and cleans what it keeps", () => {
    expect(
      placeFromCf({ city: "  Chiang Mai\u0000 ", region: "", country: 764, asOrganization: null }),
    ).toEqual({ city: "Chiang Mai" });
    expect(placeFromCf({ city: "x".repeat(500) }).city).toHaveLength(100);
    expect(placeFromCf(undefined)).toEqual({});
    expect(placeFromCf("TH")).toEqual({});
  });
});

describe("requestPlace trusts only a request that crossed Cloudflare's edge", () => {
  it("returns the place for a deployed request", () => {
    expect(requestPlace(edgeRequest(BANGKOK_CF))).toMatchObject({ city: "Bangkok", country: "TH" });
  });

  it("returns nothing without `cf` (CLI, db:generate, tests) or without a request", () => {
    expect(requestPlace(new Request("https://remy-id.example/"))).toEqual({});
    expect(requestPlace(undefined)).toEqual({});
  });

  it("returns nothing in local dev: workerd's stand-in `cf` with a loopback client", () => {
    // Miniflare serves its cached copy of the dev machine's place, or its Austin, Texas fallback.
    const austin = { city: "Austin", region: "Texas", country: "US", asOrganization: "" };
    expect(requestPlace(edgeRequest(austin, "127.0.0.1"))).toEqual({});
    expect(requestPlace(edgeRequest(BANGKOK_CF, "::1"))).toEqual({});
    expect(requestPlace(edgeRequest(BANGKOK_CF, "::ffff:127.0.0.1"))).toEqual({});
    const noClient = new Request("http://localhost:5174/");
    Object.defineProperty(noClient, "cf", { value: BANGKOK_CF });
    expect(requestPlace(noClient)).toEqual({});
  });
});

describe("the session-create hook", () => {
  const session = { id: "s1", userId: "u1", token: "t" };

  it("adds the place to the new session row", async () => {
    const hook = sessionPlaceHook(placeFromCf(BANGKOK_CF));
    await expect(hook(session)).resolves.toEqual({
      data: { ...session, city: "Bangkok", region: "Bangkok", country: "TH", network: "AIS Fibre" },
    });
  });

  it("leaves the row as Better Auth built it when there is no place", async () => {
    await expect(sessionPlaceHook({})(session)).resolves.toBeUndefined();
  });
});

describe("placeLabel says where in words", () => {
  it("names the country from its code and adds the network", () => {
    expect(placeLabel({ city: "Bangkok", country: "TH", network: "AIS Fibre" }, "en")).toBe(
      "Bangkok, Thailand · AIS Fibre",
    );
  });

  it("shows the region only when it adds something", () => {
    expect(placeLabel(placeFromCf(BANGKOK_CF), "en")).toBe("Bangkok, Thailand · AIS Fibre");
    expect(
      placeLabel(
        { city: "Si Racha", region: "Chon Buri", country: "TH", network: "AIS Fibre" },
        "en",
      ),
    ).toBe("Si Racha, Chon Buri, Thailand · AIS Fibre");
  });

  it("shows whatever parts are known", () => {
    expect(placeLabel({ country: "DE" }, "en")).toBe("Germany");
    expect(placeLabel({ city: "Lyon", country: null, network: null }, "en")).toBe("Lyon");
    expect(placeLabel({ network: "TrueMove H" }, "en")).toBe("TrueMove H");
    expect(placeLabel({ region: "Phuket", country: "TH" }, "en")).toBe("Phuket, Thailand");
  });

  it("is null when nothing is known, so the page can say so instead of an empty line", () => {
    expect(placeLabel({}, "en")).toBeNull();
    expect(placeLabel({ city: " ", country: "", network: null }, "en")).toBeNull();
    expect(placeLabel(null)).toBeNull();
    expect(placeLabel({ country: "XX" }, "en")).toBeNull();
  });

  it("shows an unknown country code as given, and says Tor for T1", () => {
    expect(countryName("AA", "en")).toBe("AA");
    expect(countryName("not-a-code", "en")).toBe("NOT-A-CODE");
    expect(placeLabel({ city: "Somewhere", country: "AA" }, "en")).toBe("Somewhere, AA");
    expect(placeLabel({ country: "T1", network: "Tor" }, "en")).toBe("Tor network · Tor");
    expect(countryName("th", "en")).toBe("Thailand");
    expect(countryName("TH", "th")).toBe("ไทย");
  });
});

describe("deviceLabel names browser and system", () => {
  it.each([
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Chrome on macOS",
    ],
    [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      "Safari on iPhone",
    ],
    [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
      "Chrome on iPhone",
    ],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      "Edge on Windows",
    ],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0", "Firefox on Linux"],
    [
      "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
      "Samsung Internet on Android",
    ],
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/161.0.8219.4 Safari/537.36",
      "Chrome on macOS",
    ],
    ["curl/8.7.1", "curl"],
    ["Bun/1.5.0", "Bun script"],
    ["node", "Node.js script"],
    ["something/1.0", "Unknown device"],
    [null, "Unknown device"],
  ])("%s → %s", (ua, label) => {
    expect(deviceLabel(ua)).toBe(label);
  });
});

// ---------------------------------------------------------------------------------------------
// The real src/auth.ts: sign in with an email code and read the session row it made.
// ---------------------------------------------------------------------------------------------

const BASE = "http://localhost:5199";
const SECRET = "session-place-test-secret-0123456789abcdefghijkl";
const MIGRATIONS = new URL("../src/db/migrations/", import.meta.url);

type SqlValue = null | number | bigint | string;

function toSqlValues(values: ReadonlyArray<unknown>): Array<SqlValue> {
  return values.map((v) => {
    if (v === null || typeof v === "number" || typeof v === "bigint" || typeof v === "string") {
      return v;
    }
    if (typeof v === "boolean") {
      return v ? 1 : 0;
    }
    throw new Error(`Unsupported bind value: ${String(v)}`);
  });
}

function freshSqlite(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort()) {
    for (const statement of readFileSync(new URL(name, MIGRATIONS), "utf8").split(
      "--> statement-breakpoint",
    )) {
      if (statement.trim()) {
        sqlite.exec(statement);
      }
    }
  }
  return sqlite;
}

function drizzleOver(sqlite: DatabaseSync) {
  const callback: AsyncRemoteCallback = async (sql, params, method) => {
    const statement = sqlite.prepare(sql);
    const values = toSqlValues(params);
    if (method === "run") {
      statement.run(...values);
      return { rows: [] };
    }
    statement.setReturnArrays(true);
    if (method === "get") {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setReturnArrays(true): one row as an array
      return { rows: (statement.get(...values) ?? []) as Array<unknown> };
    }
    return { rows: statement.all(...values) };
  };
  return drizzleAdapter(drizzle(callback), { provider: "sqlite", schema: adapterSchema });
}

type AuthConfigFactory = (ctx: {
  defaults: BetterAuthOptions;
  env: { BETTER_AUTH_SECRET: string; ADMIN_EMAILS: string };
  dialect: "sqlite";
  origin: string;
}) => BetterAuthOptions;

function isAuthConfigFactory(value: unknown): value is AuthConfigFactory {
  return typeof value === "function";
}

/** Loaded through a non-literal specifier, as in staff-gate.test.ts (keeps workers types out). */
const AUTH_CONFIG_MODULE = "../src/auth.ts";

async function loadAuthConfig(): Promise<AuthConfigFactory> {
  const mod: unknown = await import(/* @vite-ignore */ AUTH_CONFIG_MODULE);
  const factory: unknown =
    typeof mod === "object" && mod !== null && "default" in mod ? mod.default : null;
  if (!isAuthConfigFactory(factory)) {
    throw new Error("src/auth.ts has no default config function");
  }
  return factory;
}

interface PlaceRow {
  city: string | null;
  region: string | null;
  country: string | null;
  network: string | null;
}

function isPlaceRow(value: unknown): value is PlaceRow {
  return typeof value === "object" && value !== null && "city" in value && "network" in value;
}

/** Where a sign-in comes from: the edge's `cf` and the client's address. */
interface From {
  cf: unknown;
  ip: string;
}

type World = { sqlite: DatabaseSync; auth: { handler: (request: Request) => Promise<Response> } };

/** One remy-id with its real config, built as Void builds it: once per origin, with no request. */
async function world(): Promise<World> {
  const sqlite = freshSqlite();
  const options = (await loadAuthConfig())({
    defaults: { secret: SECRET, baseURL: BASE, database: drizzleOver(sqlite) },
    env: { BETTER_AUTH_SECRET: SECRET, ADMIN_EMAILS: "admin@remy-id.test" },
    dialect: "sqlite",
    origin: BASE,
  });
  const auth = betterAuth({
    ...options,
    rateLimit: { enabled: false },
    logger: { disabled: true },
  });
  return { sqlite, auth };
}

/** Signs `email` in on `w` from `from` (no `from`: a request without `cf`), and returns the new session's place. */
async function signInWith(
  from: From | null,
  w?: World,
  email = "someone@remy-id.example",
): Promise<PlaceRow> {
  const { sqlite, auth } = w ?? (await world());
  // Not a .test address: on a production request that would be a test identity, which signs in
  // with the published test code and gets no email (src/lib/test-sign-in.ts).
  const post = (path: string, body: object) => {
    const request = new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: BASE,
        ...(from ? { "cf-connecting-ip": from.ip } : null),
      },
      body: JSON.stringify(body),
    });
    if (from) {
      Object.defineProperty(request, "cf", { value: from.cf });
    }
    return auth.handler(request);
  };
  mail.sent.length = 0;
  expect((await post("/email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(
    200,
  );
  const otp = /\d{6}/.exec(mail.sent.find((m) => m.to === email)?.text ?? "")?.[0] ?? "";
  expect((await post("/sign-in/email-otp", { email, otp })).status).toBe(200);
  const rows = sqlite
    .prepare(
      "SELECT s.city, s.region, s.country, s.network FROM session s JOIN user u ON u.id = s.userId WHERE u.email = ? ORDER BY s.createdAt DESC",
    )
    .all(email);
  const [row] = rows;
  if (!isPlaceRow(row)) {
    throw new Error("session row has no place columns");
  }
  return row;
}

describe("src/auth.ts stores where a session started", () => {
  it("captures city, region, country and network from a deployed request's cf", async () => {
    expect(await signInWith({ cf: BANGKOK_CF, ip: "203.0.113.7" })).toEqual({
      city: "Bangkok",
      region: "Bangkok",
      country: "TH",
      network: "AIS Fibre",
    });
  });

  it("stores nothing without cf, or in local dev's loopback stand-in", async () => {
    const none = { city: null, region: null, country: null, network: null };
    expect(await signInWith(null)).toEqual(none);
    expect(await signInWith({ cf: BANGKOK_CF, ip: "127.0.0.1" })).toEqual(none);
  });

  it("takes each session's place from its own request, not the first one the instance saw", async () => {
    // Void reuses one Better Auth instance per origin (Void 1.19+): a place read when the config
    // was built would label every later session with the first visitor's city.
    const w = await world();
    expect(await signInWith({ cf: BANGKOK_CF, ip: "203.0.113.7" }, w, "a@remy-id.example")).toEqual(
      expect.objectContaining({ city: "Bangkok", country: "TH" }),
    );
    const chiangMai = { ...BANGKOK_CF, city: "Chiang Mai", region: "Chiang Mai" };
    expect(await signInWith({ cf: chiangMai, ip: "203.0.113.8" }, w, "b@remy-id.example")).toEqual(
      expect.objectContaining({ city: "Chiang Mai", country: "TH" }),
    );
    expect(await signInWith(null, w, "c@remy-id.example")).toEqual(
      expect.objectContaining({ city: null, country: null }),
    );
  });

  it("has no column for anything finer than a city", () => {
    const columns = freshSqlite()
      .prepare("SELECT name FROM pragma_table_info('session')")
      .all()
      .map((c) => (typeof c === "object" && c !== null && "name" in c ? String(c.name) : ""));
    expect(columns).toEqual(expect.arrayContaining(["city", "region", "country", "network"]));
    for (const finer of ["latitude", "longitude", "postalCode", "timezone"]) {
      expect(columns).not.toContain(finer);
    }
  });
});
