// A fake Cloudflare API, for proving a release-bundle deploy (`remy-id self-host`) without a real
// account: the endpoints cli/cloudflare-deploy.ts, cli/environment.ts and the runner call, over an
// in-memory account whose D1 databases are real SQLite (node:sqlite), so the bundle's migrations
// really run. It records every call. Tests use its handler directly
// (tests/cloudflare-deploy.test.ts); `bun run fake:cloudflare` serves it on a local port, and
// REMY_ID_CLOUDFLARE_API=http://127.0.0.1:<port>/client/v4 points the CLI at it (that variable is
// for this fake and tests only).
//
// It also answers as Cloudflare does to a token that isn't enough, for the preflight
// (cli/preflight-checks.ts): user and account API tokens and OAuth tokens (each verify endpoint
// answers only its own kind), tokens without some permissions (Cloudflare's 403 with code 10000,
// "Authentication error", and a zone list without the zones it can't see), a zone that isn't
// active or is on another account, an account not entitled to Email Sending (code 10105), and
// Zero Trust off. Turnstile widgets keep their secrets (read back by `GET …/widgets/{sitekey}`), and
// `POST /oauth2/token` renews an OAuth login (cli/cloudflare-login.ts) from its refresh token.
//
//   bun run fake:cloudflare -- [--port 8788] [--token <token>] [--missing <permission,…>]
//   GET  /__fake/calls          every call so far, as JSON ({method, path})
//   POST /__fake/calls/clear    forget them (between two runs)
//   GET  /__fake/state          what the account holds
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { JsonObject } from "./bundle";
import { PERMISSION_IDS } from "./cloudflare-permissions";
import type { PermissionId } from "./cloudflare-permissions";

export interface FakeCall {
  readonly method: string;
  readonly path: string;
}

interface Script {
  versions: number;
  bindings: Array<JsonObject>;
  modules: Array<string>;
  secrets: Map<string, string>;
  crons: Array<string>;
  subdomain: { enabled: boolean; previews_enabled: boolean } | null;
  assetsJwt: string | null;
  mainModule: string;
}

interface Queue {
  id: string;
  name: string;
  consumers: Array<{ consumer_id: string; script: string; settings: unknown }>;
}

/** A token the fake knows: its kind, whether Cloudflare still takes it, and what it may do. */
export interface FakeToken {
  readonly kind: "user" | "account" | "oauth";
  status: "active" | "disabled" | "expired";
  /** The permissions it holds (cli/cloudflare-permissions.ts), or every one. */
  readonly permissions: ReadonlySet<PermissionId> | "all";
}

export interface FakeWidget {
  readonly name: string;
  readonly secret: string;
  readonly domains: ReadonlyArray<string>;
  readonly mode: string;
}

export interface FakeZone {
  readonly id: string;
  readonly status: string;
  /** The account that holds it (the world's own when absent). */
  readonly account: string;
}

export interface FakeCloudflareWorld {
  readonly account: string;
  /** The first token: a user API token with every permission unless `tokens` says otherwise. */
  readonly token: string;
  readonly tokens: Map<string, FakeToken>;
  /** OAuth refresh tokens, and the permissions a token renewed from each holds. */
  readonly refreshTokens: Map<string, ReadonlySet<PermissionId> | "all">;
  readonly widgets: Map<string, FakeWidget>;
  /** Zones by name; null: any zone asked for is active on this account. */
  readonly zones: Map<string, FakeZone> | null;
  emailSending: "available" | "not-entitled";
  zeroTrust: boolean;
  readonly calls: Array<FakeCall>;
  readonly scripts: Map<string, Script>;
  readonly d1: Map<string, { name: string; db: DatabaseSync; replication: string }>;
  readonly kv: Map<string, string>;
  readonly queues: Array<Queue>;
  readonly domains: Array<{ id: string; hostname: string; service: string; zone_name: string }>;
  readonly sending: Map<string, Array<{ tag: string; name: string; enabled: boolean }>>;
  /** Asset hashes the account holds (a second upload of the same release sends none). */
  readonly assets: Set<string>;
  sessions: Map<string, Set<string>>;
  counter: number;
}

export interface FakeCloudflareOptions {
  account?: string;
  token?: string;
  /** More tokens, or the first token with less (`{ "fake-token": { permissions: … } }`). */
  tokens?: Record<string, Partial<FakeToken>>;
  refreshTokens?: Record<string, ReadonlySet<PermissionId> | "all">;
  zones?: Record<string, Partial<Omit<FakeZone, "id">>>;
  emailSending?: FakeCloudflareWorld["emailSending"];
  zeroTrust?: boolean;
}

export function fakeCloudflareWorld(options: FakeCloudflareOptions = {}): FakeCloudflareWorld {
  const account = options.account ?? "fake-account";
  const token = options.token ?? "fake-token";
  const tokens = new Map<string, FakeToken>();
  const given: Record<string, Partial<FakeToken>> = { [token]: {}, ...options.tokens };
  for (const [value, one] of Object.entries(given)) {
    tokens.set(value, {
      kind: one.kind ?? "user",
      status: one.status ?? "active",
      permissions: one.permissions ?? "all",
    });
  }
  return {
    account,
    token,
    tokens,
    refreshTokens: new Map(Object.entries(options.refreshTokens ?? {})),
    widgets: new Map(),
    zones: options.zones
      ? new Map(
          Object.entries(options.zones).map(([name, zone]) => [
            name,
            {
              id: `zone-${name}`,
              status: zone.status ?? "active",
              account: zone.account ?? account,
            },
          ]),
        )
      : null,
    emailSending: options.emailSending ?? "available",
    zeroTrust: options.zeroTrust ?? false,
    calls: [],
    scripts: new Map(),
    d1: new Map(),
    kv: new Map(),
    queues: [],
    domains: [],
    sending: new Map(),
    assets: new Set(),
    sessions: new Map(),
    counter: 0,
  };
}

const json = (result: unknown, status = 200, extra: JsonObject = {}) =>
  Response.json(
    {
      success: status < 400,
      errors: status < 400 ? [] : [{ code: status, message: String(result) }],
      messages: [],
      result: status < 400 ? result : null,
      ...extra,
    },
    { status },
  );
const notFound = (what: string) => json(`${what} not found`, 404);

/** Cloudflare's error envelope with its own code (10000: a permission the token lacks). */
const cfError = (status: number, code: number, message: string) =>
  Response.json(
    { success: false, errors: [{ code, message }], messages: [], result: null },
    { status },
  );

/** The permission a request needs (cli/cloudflare-permissions.ts), or null for none. */
export function permissionOf(path: string, account: string): PermissionId | null {
  if (path === "/zones") {
    return "zone";
  }
  const zone = /^\/zones\/[^/]+(\/.*)$/.exec(path)?.[1] ?? null;
  if (zone !== null) {
    return zone.startsWith("/dns_records")
      ? "dns"
      : zone.startsWith("/workers/routes")
        ? "workers-routes"
        : zone.startsWith("/email/sending")
          ? "email-sending"
          : "zone";
  }
  const prefix = `/accounts/${account}`;
  if (!path.startsWith(`${prefix}/`)) {
    return null;
  }
  const rest = path.slice(prefix.length);
  const rules: ReadonlyArray<[RegExp, PermissionId]> = [
    [/^\/workers\/(scripts|subdomain|domains)\b/, "workers-scripts"],
    [/^\/storage\/kv\//, "workers-kv"],
    [/^\/d1\//, "d1"],
    [/^\/queues\b/, "queues"],
    [/^\/challenges\/widgets\b/, "turnstile"],
    [/^\/access\/(apps|policies)\b/, "access-apps"],
    [/^\/access\/service_tokens\b/, "access-service-tokens"],
    [/^\/access\/(organizations|identity_providers)\b/, "access-organizations"],
  ];
  return rules.find(([pattern]) => pattern.test(rest))?.[1] ?? null;
}

/** `POST /oauth2/token`: a new access token (and refresh token) for a known refresh token. */
async function renewOAuth(world: FakeCloudflareWorld, request: Request): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  const given = form.get("refresh_token") ?? "";
  const permissions = world.refreshTokens.get(given);
  if (form.get("grant_type") !== "refresh_token" || !form.get("client_id") || !permissions) {
    return Response.json(
      { error: "invalid_grant", error_description: "The refresh token is invalid" },
      { status: 400 },
    );
  }
  world.refreshTokens.delete(given);
  const access = nextId(world, "oauth");
  const refresh = nextId(world, "refresh");
  world.tokens.set(access, { kind: "oauth", status: "active", permissions });
  world.refreshTokens.set(refresh, permissions);
  return Response.json({
    access_token: access,
    expires_in: 3600,
    refresh_token: refresh,
    scope: "account:read user:read workers:write",
    token_type: "bearer",
  });
}

function nextId(world: FakeCloudflareWorld, prefix: string): string {
  world.counter += 1;
  return `${prefix}-${String(world.counter).padStart(4, "0")}`;
}

/** An id in Cloudflare's form: a UUID (D1) or 32 hex digits (KV, queues, consumers, domains). */
function cloudflareId(world: FakeCloudflareWorld, form: "uuid" | "hex"): string {
  world.counter += 1;
  const hex = world.counter.toString(16).padStart(32, "0");
  return form === "hex"
    ? hex
    : `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function record(value: unknown): JsonObject {
  return z.record(z.string(), z.json()).safeParse(value).data ?? {};
}

/** One statement or several (`;` outside the end), run as D1's query endpoint would. */
function runSql(db: DatabaseSync, sql: string, params: ReadonlyArray<unknown>) {
  const body = sql.trim().replace(/;\s*$/, "");
  if (params.length === 0 && body.includes(";")) {
    db.exec(sql);
    return [{ results: [], success: true, meta: {} }];
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- D1 binds strings, numbers and null
  const rows = db.prepare(body).all(...(params as Array<string | number | null>));
  return [{ results: rows.map((row) => ({ ...row })), success: true, meta: {} }];
}

/** The database as SQL statements, the way D1's export reads (tables, rows, indexes). */
function dumpSql(db: DatabaseSync): string {
  const lines = ["PRAGMA defer_foreign_keys=TRUE;"];
  const tables = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
    )
    .all();
  for (const table of tables) {
    const name = String(table.name);
    lines.push(`${String(table.sql)};`);
    for (const row of db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()) {
      const values = Object.values(row).map((v) =>
        v === null
          ? "NULL"
          : typeof v === "number"
            ? String(v)
            : `'${String(v).replaceAll("'", "''")}'`,
      );
      lines.push(`INSERT INTO "${name}" VALUES(${values.join(",")});`);
    }
  }
  for (const index of db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
    .all()) {
    lines.push(`${String(index.sql)};`);
  }
  return `${lines.join("\n")}\n`;
}

/** The fake's request handler. */
export function fakeCloudflare(
  world: FakeCloudflareWorld,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const method = request.method;
    if (url.pathname === "/__fake/calls") {
      if (method === "POST") {
        world.calls.length = 0;
      }
      return Response.json(world.calls);
    }
    if (url.pathname === "/__fake/calls/clear") {
      world.calls.length = 0;
      return Response.json({ ok: true });
    }
    if (url.pathname === "/__fake/state") {
      return Response.json(stateOf(world));
    }
    const exported = /^\/__fake\/exports\/([\w-]+)\.sql$/.exec(url.pathname);
    if (exported) {
      const database = world.d1.get(exported[1] ?? "");
      return database ? new Response(dumpSql(database.db)) : new Response("gone", { status: 404 });
    }
    const path = url.pathname.replace(/^.*?\/client\/v4/, "");
    world.calls.push({ method, path });
    if (path === "/oauth2/token" && method === "POST") {
      return renewOAuth(world, request);
    }
    const auth = request.headers.get("authorization") ?? "";
    const assetsUpload = path === `/accounts/${world.account}/workers/assets/upload`;
    const token = world.tokens.get(auth.replace(/^Bearer /, ""));
    const userVerify = path === "/user/tokens/verify";
    const accountVerify = path === `/accounts/${world.account}/tokens/verify`;
    if (userVerify || accountVerify) {
      const own = token?.kind === (userVerify ? "user" : "account");
      return own && token
        ? json({ id: "token-id", status: token.status, expires_on: null })
        : cfError(401, 1000, "Invalid API Token");
    }
    if (!assetsUpload && !token) {
      return json("Invalid API token", 403);
    }
    if (token && token.status !== "active") {
      return cfError(401, 1000, "Invalid API Token");
    }
    const needs = permissionOf(path, world.account);
    if (token && needs && token.permissions !== "all" && !token.permissions.has(needs)) {
      // Listing zones shows only the zones a token can see.
      return path === "/zones" ? json([]) : cfError(403, 10_000, "Authentication error");
    }
    const body: unknown =
      method === "GET" ||
      method === "DELETE" ||
      request.headers.get("content-type")?.startsWith("multipart/")
        ? null
        : await request.json().catch(() => null);
    const b = record(body);
    const q = url.searchParams;
    const a = `/accounts/${world.account}`;
    let m: RegExpExecArray | null;

    if (path === "/accounts") {
      return json([{ id: world.account, name: "Fake account" }], 200, {
        result_info: { total_pages: 1 },
      });
    }
    if (path === "/zones") {
      const name = q.get("name") ?? "";
      const zone = world.zones
        ? world.zones.get(name)
        : { id: `zone-${name}`, status: "active", account: world.account };
      return json(
        name && zone
          ? [{ id: zone.id, name, status: zone.status, account: { id: zone.account, name: "" } }]
          : [],
      );
    }
    if (/^\/zones\/[^/]+\/workers\/routes$/.test(path) && method === "GET") {
      return json([]);
    }
    if (world.emailSending === "not-entitled" && /^\/zones\/[^/]+\/email\/sending\//.test(path)) {
      return cfError(403, 10_105, "account is not entitled to Email Sending");
    }
    if ((m = /^\/zones\/([^/]+)\/email\/sending\/subdomains$/.exec(path))) {
      const zone = m[1] ?? "";
      const rows = world.sending.get(zone) ?? [];
      if (method === "GET") {
        return json(rows);
      }
      const name = String(b.name ?? "");
      if (rows.some((row) => row.name === name)) {
        return json("2040: already onboarded", 400);
      }
      rows.push({ tag: nextId(world, "sending"), name, enabled: true });
      world.sending.set(zone, rows);
      return json(rows.at(-1));
    }
    if ((m = /^\/zones\/([^/]+)\/email\/sending\/subdomains\/([^/]+)$/.exec(path))) {
      const rows = world.sending.get(m[1] ?? "") ?? [];
      world.sending.set(
        m[1] ?? "",
        rows.filter((row) => row.tag !== m?.[2]),
      );
      return json({ id: m[2] });
    }
    if (/^\/zones\/[^/]+\/dns_records$/.test(path)) {
      return json([], 200, { result_info: { total_pages: 1 } });
    }
    if (!path.startsWith(a)) {
      return notFound(path);
    }
    const rest = path.slice(a.length);

    // Turnstile: the list leaves the secret out; create and read one give it back.
    if (rest === "/challenges/widgets" && method === "GET") {
      return json(
        [...world.widgets].map(([sitekey, w]) => ({
          sitekey,
          name: w.name,
          domains: w.domains,
          mode: w.mode,
        })),
        200,
        { result_info: { total_pages: 1 } },
      );
    }
    if (rest === "/challenges/widgets" && method === "POST") {
      const sitekey = `0x4AAAAAAA${cloudflareId(world, "hex").slice(-12)}`;
      const widget: FakeWidget = {
        name: String(b.name ?? ""),
        secret: `0x4AAAAAAA-secret-${cloudflareId(world, "hex").slice(-12)}`,
        domains: Array.isArray(b.domains) ? b.domains.map(String) : [],
        mode: String(b.mode ?? "managed"),
      };
      world.widgets.set(sitekey, widget);
      return json({ sitekey, ...widget });
    }
    if ((m = /^\/challenges\/widgets\/([^/]+)$/.exec(rest))) {
      const sitekey = decodeURIComponent(m[1] ?? "");
      const widget = world.widgets.get(sitekey);
      if (!widget) {
        return notFound(`widget ${sitekey}`);
      }
      if (method === "DELETE") {
        world.widgets.delete(sitekey);
        return json({ sitekey });
      }
      return json({ sitekey, ...widget });
    }

    // Cloudflare Access: the organization only when Zero Trust is on; nothing set up yet.
    if (rest === "/access/organizations" && method === "GET") {
      return world.zeroTrust
        ? json({ name: "Fake team", auth_domain: "fake-team.cloudflareaccess.com" })
        : notFound("organization");
    }
    if (
      /^\/access\/(apps|policies|service_tokens|identity_providers)$/.test(rest) &&
      method === "GET"
    ) {
      return json([], 200, { result_info: { total_pages: 1 } });
    }

    if (rest === "/workers/scripts" && method === "GET") {
      return json(
        [...world.scripts.keys()].map((id) => ({ id })),
        200,
        { result_info: { total_pages: 1 } },
      );
    }

    // Workers
    if (rest === "/workers/subdomain") {
      return json({ subdomain: "fake" });
    }
    if ((m = /^\/workers\/scripts\/([^/]+)(\/.*)?$/.exec(rest))) {
      const name = decodeURIComponent(m[1] ?? "");
      const sub = m[2] ?? "";
      const script = world.scripts.get(name);
      if (sub === "/versions") {
        return script
          ? json({
              items: Array.from({ length: Math.min(script.versions, 1) }, (_, i) => ({
                id: `v${i}`,
              })),
            })
          : notFound(`Worker ${name}`);
      }
      if (sub === "/assets-upload-session" && method === "POST") {
        const manifest = record(b.manifest);
        const wanted = [
          ...new Set(
            Object.values(manifest)
              .map((entry) => String(record(entry).hash ?? ""))
              .filter((hash) => hash && !world.assets.has(hash)),
          ),
        ];
        const jwt = nextId(world, "session");
        world.sessions.set(jwt, new Set(wanted));
        const buckets: Array<Array<string>> = [];
        for (let i = 0; i < wanted.length; i += 20) {
          buckets.push(wanted.slice(i, i + 20));
        }
        return json({ jwt, buckets });
      }
      if (sub === "" && method === "PUT") {
        const form = await request.formData();
        const part = form.get("metadata");
        const metadata = record(
          part !== null && typeof part !== "string" ? JSON.parse(await part.text()) : null,
        );
        const bindings = Array.isArray(metadata.bindings) ? metadata.bindings.map(record) : [];
        const previous = world.scripts.get(name);
        const secrets = new Map(previous?.secrets ?? []);
        for (const binding of bindings.filter((x) => x.type === "secret_text")) {
          secrets.set(String(binding.name), String(binding.text));
        }
        const assets = record(metadata.assets);
        world.scripts.set(name, {
          versions: (previous?.versions ?? 0) + 1,
          bindings: bindings.filter((x) => x.type !== "secret_text"),
          modules: [...form.keys()].filter((key) => key !== "metadata"),
          secrets,
          crons: previous?.crons ?? [],
          subdomain: previous?.subdomain ?? null,
          assetsJwt: typeof assets.jwt === "string" ? assets.jwt : null,
          mainModule: String(metadata.main_module ?? ""),
        });
        return json({ id: name, etag: nextId(world, "etag") });
      }
      if (!script) {
        return notFound(`Worker ${name}`);
      }
      if (sub === "" && method === "DELETE") {
        world.scripts.delete(name);
        return json({ id: name });
      }
      if (sub === "/subdomain" && method === "POST") {
        script.subdomain = {
          enabled: b.enabled === true,
          previews_enabled: b.previews_enabled === true,
        };
        return json(script.subdomain);
      }
      if (sub === "/schedules" && method === "PUT") {
        script.crons = (Array.isArray(body) ? body : []).map((row) => String(record(row).cron));
        return json({ schedules: script.crons.map((cron) => ({ cron })) });
      }
      if (sub === "/domains/records" && method === "PUT") {
        for (const origin of Array.isArray(b.origins) ? b.origins.map(record) : []) {
          const hostname = String(origin.hostname);
          if (!world.domains.some((d) => d.hostname === hostname)) {
            world.domains.push({
              id: cloudflareId(world, "hex"),
              hostname,
              service: name,
              zone_name: String(origin.zone_name ?? ""),
            });
          }
        }
        return json(world.domains.filter((d) => d.service === name));
      }
      if (sub === "/secrets" && method === "GET") {
        return json([...script.secrets.keys()].map((key) => ({ name: key, type: "secret_text" })));
      }
      if (sub === "/secrets" && method === "PUT") {
        script.secrets.set(String(b.name), String(b.text));
        return json({ name: b.name, type: "secret_text" });
      }
      if ((m = /^\/secrets\/([^/]+)$/.exec(sub)) && method === "DELETE") {
        const key = decodeURIComponent(m[1] ?? "");
        return script.secrets.delete(key) ? json({}) : notFound(`secret ${key}`);
      }
      return notFound(`${method} ${path}`);
    }
    if (rest === "/workers/assets/upload" && method === "POST") {
      const jwt = auth.replace(/^Bearer /, "");
      const wanted = world.sessions.get(jwt);
      if (!wanted) {
        return json("Invalid upload token", 401);
      }
      const form = await request.formData();
      for (const key of form.keys()) {
        world.assets.add(key);
        wanted.delete(key);
      }
      return wanted.size === 0
        ? json({ jwt: nextId(world, "completion") }, 201)
        : new Response(null, { status: 202 });
    }
    if (rest === "/workers/domains") {
      const host = q.get("hostname");
      return json(
        world.domains.filter((d) => !host || d.hostname === host),
        200,
        { result_info: { total_pages: 1 } },
      );
    }
    if ((m = /^\/workers\/domains\/([^/]+)$/.exec(rest)) && method === "DELETE") {
      const index = world.domains.findIndex((d) => d.id === m?.[1]);
      if (index < 0) {
        return notFound("domain");
      }
      world.domains.splice(index, 1);
      return json(null);
    }

    // D1
    if (rest === "/d1/database") {
      if (method === "POST") {
        const id = cloudflareId(world, "uuid");
        world.d1.set(id, {
          name: String(b.name),
          db: new DatabaseSync(":memory:"),
          replication: "disabled",
        });
        return json({ uuid: id, name: b.name });
      }
      const name = q.get("name");
      return json(
        [...world.d1].flatMap(([uuid, d]) =>
          !name || d.name === name ? [{ uuid, name: d.name }] : [],
        ),
        200,
        { result_info: { total_pages: 1 } },
      );
    }
    if ((m = /^\/d1\/database\/([^/]+)(\/.*)?$/.exec(rest))) {
      const id = m[1] ?? "";
      const database = world.d1.get(id);
      if (!database) {
        return notFound(`D1 ${id}`);
      }
      const sub = m[2] ?? "";
      if (sub === "" && method === "PUT") {
        database.replication = String(record(b.read_replication).mode ?? "disabled");
        return json({ uuid: id, name: database.name, read_replication: b.read_replication });
      }
      if (sub === "" && method === "DELETE") {
        world.d1.delete(id);
        return json(null);
      }
      if (sub === "/query" && method === "POST") {
        try {
          const params = Array.isArray(b.params) ? b.params : [];
          return json(runSql(database.db, String(b.sql ?? ""), params));
        } catch (error) {
          return json(`D1_ERROR: ${error instanceof Error ? error.message : String(error)}`, 400);
        }
      }
      if (sub === "/export" && method === "POST") {
        if (!b.current_bookmark) {
          return json({ at_bookmark: nextId(world, "bookmark"), status: "active" });
        }
        return json({
          at_bookmark: b.current_bookmark,
          status: "complete",
          result: {
            filename: `${database.name}-${String(b.current_bookmark)}.sql`,
            signed_url: `${url.origin}/__fake/exports/${id}.sql`,
          },
        });
      }
      return notFound(`${method} ${path}`);
    }

    // KV
    if (rest === "/storage/kv/namespaces") {
      if (method === "POST") {
        const id = cloudflareId(world, "hex");
        world.kv.set(id, String(b.title));
        return json({ id, title: b.title });
      }
      return json(
        [...world.kv].map(([id, title]) => ({ id, title })),
        200,
        { result_info: { total_pages: 1 } },
      );
    }
    if ((m = /^\/storage\/kv\/namespaces\/([^/]+)$/.exec(rest)) && method === "DELETE") {
      world.kv.delete(m[1] ?? "");
      return json(null);
    }

    // Queues
    if (rest === "/queues") {
      if (method === "POST") {
        const queue = {
          id: cloudflareId(world, "hex"),
          name: String(b.queue_name),
          consumers: [],
        };
        world.queues.push(queue);
        return json({ queue_id: queue.id, queue_name: queue.name });
      }
      const name = q.get("name");
      return json(
        world.queues
          .filter((queue) => !name || queue.name === name)
          .map((queue) => ({
            queue_id: queue.id,
            queue_name: queue.name,
            consumers: queue.consumers.map((c) => ({ ...c, type: "worker" })),
          })),
        200,
        { result_info: { total_pages: 1 } },
      );
    }
    if ((m = /^\/queues\/([^/]+)(?:\/consumers(?:\/([^/]+))?)?$/.exec(rest))) {
      const queue = world.queues.find((x) => x.id === m?.[1]);
      if (!queue) {
        return notFound("queue");
      }
      const consumerId = m[2];
      if (!rest.includes("/consumers") && method === "DELETE") {
        world.queues.splice(world.queues.indexOf(queue), 1);
        return json(null);
      }
      if (!consumerId && method === "POST") {
        const consumer = {
          consumer_id: cloudflareId(world, "hex"),
          script: String(b.script_name),
          settings: b.settings,
        };
        queue.consumers.push(consumer);
        return json(consumer);
      }
      const consumer = queue.consumers.find((c) => c.consumer_id === consumerId);
      if (!consumer) {
        return notFound("consumer");
      }
      if (method === "PUT") {
        consumer.settings = b.settings;
        return json(consumer);
      }
      if (method === "DELETE") {
        queue.consumers.splice(queue.consumers.indexOf(consumer), 1);
        return json(null);
      }
    }
    return notFound(`${method} ${path}`);
  };
}

/** What the account holds, readable (the proof prints it). */
export function stateOf(world: FakeCloudflareWorld) {
  return {
    workers: Object.fromEntries(
      [...world.scripts].map(([name, s]) => [
        name,
        {
          versions: s.versions,
          modules: s.modules.length,
          bindings: s.bindings.map((x) => `${String(x.type)} ${String(x.name)}`),
          secrets: [...s.secrets.keys()],
          crons: s.crons,
          workersDev: s.subdomain,
        },
      ]),
    ),
    d1: [...world.d1].map(([id, d]) => ({
      id,
      name: d.name,
      readReplication: d.replication,
      migrations: d.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'")
        .all().length
        ? d.db
            .prepare('SELECT name FROM "d1_migrations" ORDER BY id')
            .all()
            .map((r) => r.name)
        : [],
    })),
    kv: [...world.kv].map(([id, title]) => ({ id, title })),
    queues: world.queues.map((queue) => ({
      name: queue.name,
      consumers: queue.consumers.map((c) => c.script),
    })),
    domains: world.domains.map((d) => `${d.hostname} → ${d.service}`),
    emailSending: [...world.sending.values()].flat().map((row) => row.name),
    widgets: [...world.widgets.values()].map((w) => w.name),
    assets: world.assets.size,
  };
}

function flag(args: ReadonlyArray<string>, name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const token = flag(args, "--token") ?? "fake-token";
  const missing = (flag(args, "--missing") ?? "").split(",").filter(Boolean);
  const unknown = missing.filter(
    (name) => !(PERMISSION_IDS as ReadonlyArray<string>).includes(name),
  );
  if (unknown.length > 0) {
    process.stderr.write(
      `--missing takes: ${PERMISSION_IDS.join(", ")} (not ${unknown.join(", ")})\n`,
    );
    process.exit(2);
  }
  const world = fakeCloudflareWorld({
    token,
    tokens: {
      [token]: {
        permissions:
          missing.length > 0
            ? new Set(PERMISSION_IDS.filter((id) => !missing.includes(id)))
            : "all",
      },
    },
  });
  const handler = fakeCloudflare(world);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(flag(args, "--port") ?? 8788),
    async fetch(request) {
      const response = await handler(request);
      const path = new URL(request.url).pathname;
      if (!path.startsWith("/__fake/")) {
        process.stdout.write(
          `${request.method} ${path.replace(/^\/client\/v4/, "")} → ${response.status}\n`,
        );
      }
      return response;
    },
  });
  process.stdout.write(
    `fake Cloudflare on http://127.0.0.1:${server.port}/client/v4 (account ${world.account}, token ${world.token}${missing.length > 0 ? `, without ${missing.join(", ")}` : ""})\n`,
  );
}
