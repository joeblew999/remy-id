// `bun run scale:*` (cli/scale.ts): seed a throwaway local D1 with 1M people (tests/scale/seed.ts),
// then run Remy ID's hot paths against it for real and EXPLAIN + time every statement they send:
//
// - Better Auth with src/auth.ts's own config (hooks, emailOTP, jwt, oauth-provider, the D1 rate
//   limits) over HTTP, as tests/auth-harness.ts drives it: email-code sign-in, Google sign-in (a fake
//   Google), the session cookie, authorize with a stored consent, token, userinfo, refresh;
// - the oRPC procedures behind /admin and /account, called as the signed CLI and as a person;
// - the cleanup job (src/crons/cleanup.ts) over the seeded expired rows (`measure --cleanup`).
//
// Each read is re-run three times on the raw binding for D1's own `sql_duration_ms` (no network);
// writes keep the meta of the real call. A statement is flagged when its plan scans a big table or
// sorts in a temp b-tree, when it reads more than 10,000 rows, or when it takes more than 50 ms.
import { writeFileSync } from "node:fs";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { call } from "@orpc/server";
import { createDb } from "void/db";
import { createTestEnv } from "void/testing";
import type { TestEnv } from "void/testing";
import { adapterSchema } from "../../.void/better-auth-schema";
import { router } from "../../src/app/router";
import { DEPLOY_TARGETS } from "../../src/lib/deploy-targets";
import { storedTokenHash } from "../../src/lib/staff-gate";
import { asSession, asSignedCli } from "../_callers";
import { TEST_SECRET } from "../_env";
import { createFakeGoogle } from "../_fake-google";
import { Mailbox, pkce } from "../auth-harness";
import { assertThrowawayDir, openScaleD1, recordingD1 } from "./d1";
import type { Recorded } from "./d1";
import { SCALE_ADMINS, personEmail, plannedRows, seed } from "./seed";

export { assertThrowawayDir };

const BASE = "http://localhost:5199";
const EMAIL_FROM = DEPLOY_TARGETS.production.sender;
const GOOGLE_CLIENT = "remy-id-web.apps.googleusercontent.com";
const CLIENT_ID = "remy-sport";
const CLIENT_REDIRECT = "https://remy-sport.example/callback";
const SCOPE = "openid profile email offline_access";
const SLOW_MS = 50;
const MANY_ROWS = 10_000;

/**
 * Indexes this harness proposes on top of the shipped ones (the seed copies every index the
 * migrations define): added to the scale database only by `scale:indexes`; real ones come through
 * src/db/schema/ and `bun run db:generate`.
 */
export const PROPOSED_INDEXES: ReadonlyArray<{ name: string; sql: string; why: string }> = [
  {
    name: "verification_identifier_createdAt_idx",
    sql: "CREATE INDEX IF NOT EXISTS verification_identifier_createdAt_idx ON verification (identifier, createdAt)",
    why: "Better Auth's findVerificationValue sorts by createdAt (a temp b-tree, a row or two per identifier)",
  },
];

interface RunOptions {
  dir: string;
  users: number;
  indexes: boolean;
  json: string | null;
}

export async function run(command: string, options: RunOptions): Promise<void> {
  const scale = await openScaleD1(options.dir);
  try {
    if (command === "seed") {
      const started = Date.now();
      console.log(`Seeding ${options.users.toLocaleString("en")} people into ${scale.dir}`);
      await seed(scale.db, { users: options.users, log: (line) => console.log(line) });
      await scale.db.exec("PRAGMA optimize");
      console.log(`Seeded in ${Math.round((Date.now() - started) / 1000)} s`);
      await printSizes(scale.db);
      return;
    }
    if (command === "indexes" || options.indexes) {
      for (const index of PROPOSED_INDEXES) {
        const started = Date.now();
        await scale.db.exec(index.sql);
        console.log(`  ${index.name}: ${Date.now() - started} ms`);
      }
      await scale.db.exec("PRAGMA optimize");
      if (command === "indexes") {
        return;
      }
    }
    await measure(scale.db, options);
  } finally {
    await scale.dispose();
  }
}

async function printSizes(db: D1Database): Promise<void> {
  const tables = Object.keys(plannedRows(1000));
  for (const table of tables) {
    const row = await db.prepare(`SELECT count(*) AS n FROM "${table}"`).first<{ n: number }>();
    console.log(`  ${table}: ${(row?.n ?? 0).toLocaleString("en")}`);
  }
  const size = await db.prepare("SELECT 1").run();
  console.log(`  database: ${(size.meta.size_after / 1024 / 1024).toFixed(0)} MiB`);
}

// ---------------------------------------------------------------------------------------------
// Running the hot paths
// ---------------------------------------------------------------------------------------------

interface Flow {
  name: string;
  statements: Array<Recorded>;
  wallMs: number;
  note?: string;
}

/** A browser that keeps remy-id's cookies and comes from one IP (Better Auth's rate limits key on it). */
class Browser {
  readonly cookies = new Map<string, string>();
  constructor(private readonly handle: (request: Request) => Promise<Response>) {}

  async send(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", BASE);
    headers.set("x-forwarded-for", "198.51.100.7");
    if (this.cookies.size > 0) {
      headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const res = await this.handle(
      new Request(`${BASE}/api/auth${path}`, { ...init, headers, redirect: "manual" }),
    );
    for (const cookie of res.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return res;
  }

  postJson(path: string, body: object): Promise<Response> {
    return this.send(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
}

/** The Worker env src/auth.ts reads: the D1 binding and string vars. */
type ScaleEnv = Readonly<Record<string, string | D1Database>>;

type AuthConfigFactory = (input: {
  defaults: BetterAuthOptions;
  env: ScaleEnv;
  dialect: "sqlite";
  origin: string;
}) => BetterAuthOptions;

function isAuthConfigFactory(value: unknown): value is AuthConfigFactory {
  return typeof value === "function";
}

const AUTH_CONFIG_MODULE = "../../src/auth.ts";

async function remyIdAuth(db: D1Database, env: ScaleEnv) {
  const mod: unknown = await import(/* @vite-ignore */ AUTH_CONFIG_MODULE);
  const factory: unknown =
    typeof mod === "object" && mod !== null && "default" in mod ? mod.default : null;
  if (!isAuthConfigFactory(factory)) {
    throw new Error("src/auth.ts has no default config function");
  }
  // src/auth.ts's own options, rate limits included (the production writes are what we count).
  return betterAuth({
    ...factory({
      defaults: {
        secret: TEST_SECRET,
        baseURL: BASE,
        database: drizzleAdapter(createDb(db), { provider: "sqlite", schema: adapterSchema }),
      },
      env,
      dialect: "sqlite",
      origin: BASE,
    }),
    logger: { disabled: true },
  });
}

function str(body: unknown, key: string): string {
  if (typeof body !== "object" || body === null) {
    return "";
  }
  const value: unknown = Object.entries(body).find(([name]) => name === key)?.[1];
  return typeof value === "string" ? value : "";
}

async function measure(raw: D1Database, options: RunOptions): Promise<void> {
  const log: Array<Recorded> = [];
  const db = recordingD1(raw, log);
  const vars = {
    BETTER_AUTH_SECRET: TEST_SECRET,
    __VOID_EMAIL_FROM: EMAIL_FROM,
    ADMIN_EMAILS: SCALE_ADMINS.join(","),
    GOOGLE_CLIENT_ID: GOOGLE_CLIENT,
    GOOGLE_CLIENT_SECRET: "google-secret",
  };
  const t: TestEnv = await createTestEnv({ vars: { ...vars, DB: db } });
  const env = { ...vars, DB: db };
  const google = await createFakeGoogle();
  const realFetch = globalThis.fetch;
  const googleFetch = google.asGlobalFetch();
  globalThis.fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : "href" in input ? input.href : input.url;
      if (
        url.startsWith("https://oauth2.googleapis.com") ||
        url.startsWith("https://www.googleapis.com")
      ) {
        return googleFetch(input, init);
      }
      throw new Error(`scale: refusing to fetch ${url}`);
    },
    { preconnect: realFetch.preconnect },
  );
  const mail = new Mailbox();
  const flows: Array<Flow> = [];
  try {
    const auth = await remyIdAuth(db, env);
    const handle = (request: Request) => t.run(() => auth.handler(request));
    const flow = async (name: string, fn: () => Promise<string | void>) => {
      log.length = 0;
      const started = performance.now();
      const note = await fn();
      flows.push({
        name,
        statements: [...log],
        wallMs: Math.round(performance.now() - started),
        ...(note ? { note } : null),
      });
      log.length = 0;
    };

    // The app every person already consented to: a known secret and the consent screen on, so
    // authorize reads the stored consent (1.2M rows) like it does in production.
    const secret = "scale-secret-0123456789";
    await raw
      .prepare("UPDATE oauthClient SET clientSecret = ?1, skipConsent = 0 WHERE clientId = ?2")
      .bind(await storedTokenHash(secret), CLIENT_ID)
      .run();
    const person = Math.floor(options.users / 2);
    const email = personEmail(person);
    const browser = new Browser(handle);

    await flow("email-code sign-in: send code (existing person)", async () => {
      mail.clear();
      const res = await browser.postJson("/email-otp/send-verification-otp", {
        email,
        type: "sign-in",
      });
      return `HTTP ${res.status}`;
    });
    const otp = /\d{6}/.exec(mail.sent.find((m) => m.to === email)?.text ?? "")?.[0] ?? "";
    await flow("email-code sign-in: redeem code (existing person)", async () => {
      const res = await browser.postJson("/sign-in/email-otp", { email, otp });
      return `HTTP ${res.status}`;
    });
    await flow("session cookie: GET /get-session", async () => {
      const res = await browser.send("/get-session");
      return `HTTP ${res.status}`;
    });

    const fresh = new Browser(handle);
    const newEmail = `new-person-${Date.now()}@gmail.com`;
    await flow("email-code sign-in: send + redeem (new person)", async () => {
      mail.clear();
      await fresh.postJson("/email-otp/send-verification-otp", {
        email: newEmail,
        type: "sign-in",
      });
      const code = /\d{6}/.exec(mail.sent.find((m) => m.to === newEmail)?.text ?? "")?.[0] ?? "";
      const res = await fresh.postJson("/sign-in/email-otp", { email: newEmail, otp: code });
      return `HTTP ${res.status}`;
    });

    // Google: person n's seeded Google link (60% of people sign in with Google first).
    const gPerson = person + 1;
    const gBrowser = new Browser(handle);
    await flow("Google sign-in (existing link): start + callback", async () => {
      const start = await gBrowser.postJson("/sign-in/social", {
        provider: "google",
        callbackURL: "/account",
        disableRedirect: true,
      });
      const authorize = new URL(str(await start.json(), "url"));
      const code = google.issueCode({
        clientId: authorize.searchParams.get("client_id") ?? "",
        redirectUri: authorize.searchParams.get("redirect_uri") ?? "",
        sub: `1${String(gPerson).padStart(20, "0")}`,
        email: personEmail(gPerson),
      });
      const state = authorize.searchParams.get("state") ?? "";
      const res = await gBrowser.send(`/callback/google?${new URLSearchParams({ code, state })}`);
      return `HTTP ${res.status} → ${res.headers.get("location") ?? ""}`;
    });

    // OAuth for an app the person already consented to.
    const p = pkce();
    const authorizeQuery = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: CLIENT_REDIRECT,
      scope: SCOPE,
      state: "s",
      code_challenge: p.challenge,
      code_challenge_method: "S256",
    });
    let code = "";
    await flow("OAuth authorize (stored consent, gates)", async () => {
      const res = await browser.send(`/oauth2/authorize?${authorizeQuery}`);
      const to = new URL(res.headers.get("location") ?? "", BASE);
      code = to.searchParams.get("code") ?? "";
      return `HTTP ${res.status} → ${to.pathname}${code ? " (code)" : to.search}`;
    });
    const tokenCall = (params: Record<string, string>) =>
      handle(
        new Request(`${BASE}/api/auth/oauth2/token`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "x-forwarded-for": "198.51.100.8",
          },
          body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: secret, ...params }),
        }),
      );
    let tokens: unknown = null;
    await flow("OAuth token (authorization_code)", async () => {
      const res = await tokenCall({
        grant_type: "authorization_code",
        code,
        redirect_uri: CLIENT_REDIRECT,
        code_verifier: p.verifier,
      });
      tokens = await res.json();
      return `HTTP ${res.status}`;
    });
    await flow("OAuth userinfo", async () => {
      const res = await handle(
        new Request(`${BASE}/api/auth/oauth2/userinfo`, {
          headers: { authorization: `Bearer ${str(tokens, "access_token")}` },
        }),
      );
      return `HTTP ${res.status}`;
    });
    await flow("OAuth token (refresh_token)", async () => {
      const res = await tokenCall({
        grant_type: "refresh_token",
        refresh_token: str(tokens, "refresh_token"),
      });
      return `HTTP ${res.status}`;
    });

    // The procedures behind /admin (as the signed CLI) and /account (as the person).
    const admin = { context: asSignedCli(env) };
    const procedure = <T>(name: string, fn: () => Promise<T>) =>
      flow(name, async () => {
        await t.run(fn);
      });
    await procedure("users.list (first page)", () => call(router.users.list, {}, admin));
    await procedure("users.list search 'person4242'", () =>
      call(router.users.list, { search: "person4242" }, admin),
    );
    await procedure("audit.list (first page)", () => call(router.audit.list, {}, admin));
    await procedure("audit.list category=auth outcome=failure", () =>
      call(router.audit.list, { category: "auth", outcome: "failure" }, admin),
    );
    await procedure("audit.list search 'turnstile'", () =>
      call(router.audit.list, { search: "turnstile" }, admin),
    );
    await procedure("keys.list", () => call(router.keys.list, {}, admin));
    await procedure("clients.list", () => call(router.clients.list, {}, admin));

    const me = await raw
      .prepare(
        "SELECT u.id AS userId, s.id AS sessionId FROM user u JOIN session s ON s.userId = u.id WHERE u.email = ?1 ORDER BY s.createdAt DESC LIMIT 1",
      )
      .bind(email)
      .first<{ userId: string; sessionId: string }>();
    const self = {
      context: asSession(email, env, { userId: me?.userId, sessionId: me?.sessionId }),
    };
    await procedure("account.sessions.list", () => call(router.account.sessions.list, {}, self));
    await procedure("account.grants.list", () => call(router.account.grants.list, {}, self));
  } finally {
    globalThis.fetch = realFetch;
    mail.dispose();
    await t.dispose();
  }

  const report = await explainFlows(raw, flows);
  print(report);
  if (options.json) {
    writeFileSync(options.json, JSON.stringify(report, null, 2));
    console.log(`\nJSON: ${options.json}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Explaining and timing
// ---------------------------------------------------------------------------------------------

interface StatementReport {
  sql: string;
  kind: "read" | "write";
  times: number;
  plan: Array<string>;
  ms: number | null;
  rowsRead: number | null;
  rowsWritten: number | null;
  flags: Array<string>;
}

interface FlowReport {
  name: string;
  wallMs: number;
  note: string | null;
  reads: number;
  writes: number;
  rowsWritten: number;
  statements: Array<StatementReport>;
}

const BIG_TABLES = new Set([
  "user",
  "account",
  "session",
  "verification",
  "oauthConsent",
  "oauthAccessToken",
  "oauthRefreshToken",
  "audit_log",
  "rateLimit",
  "user_client_link",
]);

function isWrite(sql: string): boolean {
  return /^\s*(insert|update|delete|replace)\b/i.test(sql);
}

function median(values: Array<number>): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function explainFlows(raw: D1Database, flows: Array<Flow>): Promise<Array<FlowReport>> {
  const reports: Array<FlowReport> = [];
  for (const flow of flows) {
    const bySql = new Map<string, { first: Recorded; times: number; written: number }>();
    for (const statement of flow.statements) {
      const entry = bySql.get(statement.sql);
      if (entry) {
        entry.times += 1;
        entry.written += statement.rowsWritten ?? 0;
      } else {
        bySql.set(statement.sql, {
          first: statement,
          times: 1,
          written: statement.rowsWritten ?? 0,
        });
      }
    }
    const statements: Array<StatementReport> = [];
    for (const [sql, { first, times, written }] of bySql) {
      const kind = isWrite(sql) ? "write" : "read";
      const plan = await raw
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...first.params)
        .all<{ detail: string }>()
        .then(
          (explained) => explained.results.map((r) => r.detail),
          (error: unknown) => [
            `(no plan: ${error instanceof Error ? error.message : String(error)})`,
          ],
        );
      let ms = first.durationMs;
      let rowsRead = first.rowsRead;
      if (kind === "read") {
        const runs: Array<{ ms: number; rows: number }> = [];
        for (let i = 0; i < 3; i++) {
          try {
            const out = await raw
              .prepare(sql)
              .bind(...first.params)
              .all();
            runs.push({ ms: out.meta.duration, rows: out.meta.rows_read });
          } catch {
            break;
          }
        }
        if (runs.length > 0) {
          ms = median(runs.map((r) => r.ms));
          rowsRead = runs[0]?.rows ?? null;
        }
      }
      const flags: Array<string> = [];
      for (const line of plan) {
        const scan = /^SCAN (\w+)(?! USING)/.exec(line);
        if (scan && BIG_TABLES.has(scan[1] ?? "") && !/USING (COVERING )?INDEX/.test(line)) {
          flags.push(`scans ${scan[1]}`);
        }
        if (/TEMP B-TREE/.test(line)) {
          flags.push("temp b-tree");
        }
      }
      if ((rowsRead ?? 0) > MANY_ROWS) {
        flags.push(`reads ${(rowsRead ?? 0).toLocaleString("en")} rows`);
      }
      if ((ms ?? 0) > SLOW_MS) {
        flags.push(`> ${SLOW_MS} ms`);
      }
      statements.push({
        sql,
        kind,
        times,
        plan,
        ms,
        rowsRead,
        rowsWritten: kind === "write" ? written : null,
        flags,
      });
    }
    const writes = flow.statements.filter((s) => isWrite(s.sql));
    reports.push({
      name: flow.name,
      wallMs: flow.wallMs,
      note: flow.note ?? null,
      reads: flow.statements.length - writes.length,
      writes: writes.length,
      rowsWritten: writes.reduce((n, s) => n + (s.rowsWritten ?? 0), 0),
      statements,
    });
  }
  return reports;
}

function short(sql: string): string {
  return sql.replaceAll(/\s+/g, " ").replaceAll('"', "").slice(0, 160);
}

function print(reports: Array<FlowReport>): void {
  for (const flow of reports) {
    console.log(
      `\n## ${flow.name} — ${flow.wallMs} ms wall, ${flow.reads} reads, ${flow.writes} writes (${flow.rowsWritten} rows written)${flow.note ? ` — ${flow.note}` : ""}`,
    );
    for (const s of flow.statements) {
      const mark = s.flags.length > 0 ? `⚠ ${s.flags.join(", ")}` : "ok";
      console.log(
        `- [${s.kind}${s.times > 1 ? ` ×${s.times}` : ""}] ${s.ms ?? "?"} ms, ${s.rowsRead ?? "?"} rows read — ${mark}\n    ${short(s.sql)}\n    plan: ${s.plan.join(" | ")}`,
      );
    }
  }
}
