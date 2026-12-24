// A whole environment, removed and checked on fakes (cli/environment.ts, cli/environment-plan.ts):
// remove-all refuses a protected environment (remy-id.instance.json), asks for the address of an
// unprotected one, runs every item's remove in the walk's reverse order, takes Worker secrets and
// the custom domain off the Void way (`void secret delete`, `void domain delete`, never the raw
// API), refuses anything that isn't the target's, can be run twice, and the nothing-left check
// names what is still there. The D1 and KV ids are looked up by name before a deploy; a protected
// environment never switches, and is created only from nothing. Targets come from another
// operator's instance (tests/_instance.ts), and the rules hold by `protected`, never by name.
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import type { CfApi, CfMethod } from "../cli/cloudflare-api";
import {
  cloudflareLeftovers,
  findSendingSubdomain,
  findWorkersDevSubdomain,
  removeDeployment,
  removeEmailSending,
  resolveStorage,
  secretNamesIn,
} from "../cli/environment";
import type { EnvironmentEffects, StepReport } from "../cli/environment";
import {
  ENVIRONMENT_REMOVE_ORDER,
  ENVIRONMENT_SETUP_ORDER,
  removeAll,
} from "../cli/environment-plan";
import type { RemovableStep } from "../cli/environment-plan";
import type { DeployTarget } from "../src/lib/deploy-targets";
import { accessAnswer, accessWorld } from "./_fake-access";
import type { AccessWorld } from "./_fake-access";
import { ACME_PRODUCTION, ACME_STAGING, ODD_LIVE, ODD_PRODUCTION } from "./_instance";

// Another operator's instance (tests/_instance.ts): production protected, staging not.
const STAGING = ACME_STAGING;
const PRODUCTION = ACME_PRODUCTION;
const ACCOUNT = "acct";
const ZONE = "zone-1";

interface Queue {
  id: string;
  name: string;
  consumers: Array<{ consumer_id: string; script: string }>;
}

/** What the fake Cloudflare account holds. */
interface World {
  workers: Map<string, { versions: number }>;
  domains: Array<{ id: string; hostname: string; service: string }>;
  d1: Array<{ uuid: string; name: string }>;
  kv: Array<{ id: string; title: string }>;
  queues: Array<Queue>;
  sending: Array<{ tag: string; name: string }>;
  dns: Array<{ id: string; type: string; name: string }>;
  widgets: Array<{ sitekey: string; name: string }>;
  secrets: Map<string, Set<string>>;
  /** Zero Trust: on, with nothing of either target's Access (tests/_fake-access.ts). */
  access: AccessWorld;
}

function stagingWorld(): World {
  return {
    workers: new Map([
      [STAGING.worker, { versions: 1 }],
      [PRODUCTION.worker, { versions: 9 }],
    ]),
    domains: [
      { id: "d-prod", hostname: PRODUCTION.host, service: PRODUCTION.worker },
      { id: "d-stg", hostname: STAGING.host, service: STAGING.worker },
    ],
    d1: [
      { uuid: "prod-db", name: PRODUCTION.database.name },
      { uuid: "stg-db", name: STAGING.database.name },
    ],
    kv: [
      { id: "prod-kv", title: PRODUCTION.kvTitle },
      { id: "stg-kv", title: STAGING.kvTitle },
      // Void's ISR cache, left by deploys before ISR was turned off.
      { id: "prod-isr", title: PRODUCTION.isrCacheTitle },
      { id: "stg-isr", title: STAGING.isrCacheTitle },
    ],
    queues: [...PRODUCTION.queues, ...STAGING.queues].map((name, i) => ({
      id: `q${i}`,
      name,
      consumers: [
        {
          consumer_id: `c${i}`,
          script: name.startsWith(STAGING.worker) ? STAGING.worker : PRODUCTION.worker,
        },
      ],
    })),
    sending: [
      { tag: "s-prod", name: PRODUCTION.host },
      { tag: "s-stg", name: STAGING.host },
    ],
    // What the sending subdomain's delete leaves (its _dmarc), next to records never to touch.
    dns: [
      { id: "r-prod-dmarc", type: "TXT", name: `_dmarc.${PRODUCTION.host}` },
      { id: "r-stg-dmarc", type: "TXT", name: `_dmarc.${STAGING.host}` },
      { id: "r-stg-bounce", type: "MX", name: `cf-bounce.${STAGING.host}` },
      { id: "r-stg-host", type: "AAAA", name: STAGING.host },
    ],
    widgets: [
      { sitekey: "w-prod", name: PRODUCTION.worker },
      { sitekey: "w-stg", name: STAGING.worker },
    ],
    secrets: new Map([
      [STAGING.worker, new Set(["BETTER_AUTH_SECRET", "TEST_SIGN_IN"])],
      [PRODUCTION.worker, new Set(["BETTER_AUTH_SECRET"])],
    ]),
    access: accessWorld(),
  };
}

interface Call {
  method: CfMethod;
  path: string;
}

function ok(result: unknown) {
  return { ok: true, status: 200, result, errors: "", totalPages: 1 };
}

/** A Cloudflare API over the world, recording every call. */
function fakeApi(world: World, calls: Array<Call> = []): CfApi {
  const notFound = { ok: false, status: 404, result: null, errors: "not found", totalPages: null };
  const base = `/accounts/${ACCOUNT}`;
  return {
    account: ACCOUNT,
    async request(method, path, options) {
      calls.push({ method, path });
      const query = options?.query ?? {};
      let m: RegExpExecArray | null;
      if ((m = new RegExp(`^${base}/workers/scripts/([^/]+)/versions$`).exec(path))) {
        const worker = world.workers.get(decodeURIComponent(m[1] ?? ""));
        return worker
          ? ok({ items: Array.from({ length: worker.versions }, () => ({})) })
          : notFound;
      }
      if ((m = new RegExp(`^${base}/workers/scripts/([^/]+)$`).exec(path)) && method === "DELETE") {
        const name = decodeURIComponent(m[1] ?? "");
        if (!world.workers.delete(name)) {
          return notFound;
        }
        world.domains = world.domains.filter((d) => d.service !== name);
        return ok(null);
      }
      if (path === `${base}/workers/domains`) {
        return ok(world.domains.filter((d) => !query.hostname || d.hostname === query.hostname));
      }
      if (path === `${base}/d1/database` && method === "GET") {
        return ok(world.d1.filter((db) => db.name.includes(String(query.name ?? ""))));
      }
      if (path === `${base}/d1/database` && method === "POST") {
        const body = z.object({ name: z.string() }).parse(options?.body);
        const db = { uuid: `new-${body.name}`, name: body.name };
        world.d1.push(db);
        return ok(db);
      }
      if ((m = new RegExp(`^${base}/d1/database/([^/]+)$`).exec(path)) && method === "DELETE") {
        const before = world.d1.length;
        world.d1 = world.d1.filter((db) => db.uuid !== m?.[1]);
        return world.d1.length < before ? ok(null) : notFound;
      }
      if (path === `${base}/storage/kv/namespaces` && method === "GET") {
        return ok(world.kv);
      }
      if (path === `${base}/storage/kv/namespaces` && method === "POST") {
        const body = z.object({ title: z.string() }).parse(options?.body);
        const ns = { id: `new-${body.title}`, title: body.title };
        world.kv.push(ns);
        return ok(ns);
      }
      if ((m = new RegExp(`^${base}/storage/kv/namespaces/([^/]+)$`).exec(path))) {
        world.kv = world.kv.filter((ns) => ns.id !== m?.[1]);
        return ok(null);
      }
      if (path === `${base}/queues`) {
        return ok(
          world.queues.map((q) => ({ queue_id: q.id, queue_name: q.name, consumers: q.consumers })),
        );
      }
      if ((m = new RegExp(`^${base}/queues/([^/]+)/consumers/([^/]+)$`).exec(path))) {
        for (const q of world.queues.filter((queue) => queue.id === m?.[1])) {
          q.consumers = q.consumers.filter((c) => c.consumer_id !== m?.[2]);
        }
        return ok(null);
      }
      if ((m = new RegExp(`^${base}/queues/([^/]+)$`).exec(path)) && method === "DELETE") {
        world.queues = world.queues.filter((q) => q.id !== m?.[1]);
        return ok(null);
      }
      if (path === `${base}/challenges/widgets`) {
        return ok(world.widgets);
      }
      if (path === "/zones") {
        return ok([{ id: ZONE, name: query.name }]);
      }
      if (path === `/zones/${ZONE}/email/sending/subdomains`) {
        return ok(world.sending);
      }
      if ((m = new RegExp(`^/zones/${ZONE}/email/sending/subdomains/([^/]+)$`).exec(path))) {
        world.sending = world.sending.filter((s) => s.tag !== m?.[1]);
        return ok(null);
      }
      if (path === `/zones/${ZONE}/dns_records` && method === "GET") {
        const suffix = String(query["name.endswith"] ?? "");
        return ok(world.dns.filter((r) => r.name.endsWith(suffix)));
      }
      if (
        (m = new RegExp(`^/zones/${ZONE}/dns_records/([^/]+)$`).exec(path)) &&
        method === "DELETE"
      ) {
        world.dns = world.dns.filter((r) => r.id !== m?.[1]);
        return ok(null);
      }
      const access = accessAnswer(world.access, ACCOUNT, method, path, query, options?.body);
      if (access) {
        return access;
      }
      return {
        ok: false,
        status: 500,
        result: null,
        errors: `no fake for ${method} ${path}`,
        totalPages: null,
      };
    },
  };
}

/** Effects over the world; `void` commands act on the target's Worker like Void does. */
function effects(world: World, target: DeployTarget, log: Array<string>, calls: Array<Call>) {
  const voidCalls: Array<Array<string>> = [];
  const value: EnvironmentEffects = {
    api: fakeApi(world, calls),
    runVoid(args) {
      voidCalls.push([...args]);
      const secrets = world.secrets.get(target.worker) ?? new Set<string>();
      if (args[0] === "secret" && args[1] === "list") {
        return {
          ok: true,
          out: `│ Secrets\n${[...secrets].map((s) => `│  ${s}`).join("\n")}\n`,
          err: "",
        };
      }
      if (args[0] === "secret" && args[1] === "delete") {
        secrets.delete(args[2] ?? "");
        return { ok: true, out: "", err: "" };
      }
      if (args[0] === "domain" && args[1] === "delete") {
        world.domains = world.domains.filter(
          (d) => !(d.hostname === args[2] && d.service === target.worker),
        );
        return { ok: true, out: "", err: "" };
      }
      return { ok: false, out: "", err: `no fake for void ${args.join(" ")}` };
    },
    say: (line) => log.push(line),
  };
  return { effects: value, voidCalls };
}

const IDS = { database: "stg-db", kv: "stg-kv" };

describe("remove-all (cli/environment-plan.ts)", () => {
  it("runs every item's remove in the walk's reverse order", () => {
    expect([...ENVIRONMENT_REMOVE_ORDER]).toEqual(
      ENVIRONMENT_SETUP_ORDER.filter((step) => step !== "vault" && step !== "smoke").reverse(),
    );
    expect(ENVIRONMENT_REMOVE_ORDER[0]).toBe("apps");
    expect(ENVIRONMENT_REMOVE_ORDER.at(-2)).toBe("deploy");
    expect(ENVIRONMENT_REMOVE_ORDER.at(-1)).toBe("email");
  });

  it("refuses a protected environment outright, before asking or removing anything", async () => {
    for (const target of [PRODUCTION, ODD_LIVE]) {
      const ran: Array<string> = [];
      const result = await removeAll(
        target,
        {
          say: () => {},
          ask: () => Promise.resolve(target.host),
          removeItem: async (id) => {
            ran.push(id);
            return [];
          },
          leftovers: async () => [],
        },
        { yes: true, keepData: false },
      );
      expect(result.ok, target.name).toBe(false);
      expect(result.refused).toContain(`${target.name}`);
      expect(result.refused).toContain("protected");
      expect(ran).toEqual([]);
    }
  });

  it("removes an unprotected environment whatever its name (one called production too)", async () => {
    const ran: Array<string> = [];
    const result = await removeAll(
      ODD_PRODUCTION,
      {
        say: () => {},
        ask: () => Promise.resolve(ODD_PRODUCTION.host),
        removeItem: async (id) => {
          ran.push(id);
          return [];
        },
        leftovers: async () => [],
      },
      { yes: false, keepData: false },
    );
    expect(result.ok).toBe(true);
    expect(ran).toEqual([...ENVIRONMENT_REMOVE_ORDER]);
  });

  it("shows the list, needs the target's address typed (--yes skips only that), then runs in order", async () => {
    const log: Array<string> = [];
    const ran: Array<RemovableStep> = [];
    const plan = {
      say: (line: string) => log.push(line),
      removeItem: async (id: RemovableStep): Promise<Array<StepReport>> => {
        ran.push(id);
        return [{ what: id, outcome: "removed", detail: "" }];
      },
      leftovers: async () => [],
    };
    // Its name is not enough: the address it would take down.
    const asked: Array<string> = [];
    for (const answer of ["staging", STAGING.name, `${STAGING.host}x`, ""]) {
      const cancelled = await removeAll(
        STAGING,
        {
          ...plan,
          ask: (question: string) => {
            asked.push(question);
            return Promise.resolve(answer);
          },
        },
        {
          yes: false,
          keepData: false,
        },
      );
      expect(cancelled.ok, answer).toBe(false);
    }
    expect(ran).toEqual([]);
    expect(log.join("\n")).toContain(STAGING.kvTitle);
    expect(asked[0]).toContain(`Type the environment's address (${STAGING.host})`);

    const done = await removeAll(
      STAGING,
      { ...plan, ask: () => Promise.resolve(` ${STAGING.host.toUpperCase()} `) },
      {
        yes: false,
        keepData: false,
      },
    );
    expect(done.ok).toBe(true);
    expect(ran).toEqual([...ENVIRONMENT_REMOVE_ORDER]);
  });

  it("keeps going past a failed item and reports it, and fails on anything left", async () => {
    const result = await removeAll(
      STAGING,
      {
        say: () => {},
        ask: () => Promise.resolve(""),
        removeItem: async (id) => {
          if (id === "google") {
            throw new Error("console step not done");
          }
          return [];
        },
        leftovers: async () => [
          { where: "Cloudflare", what: "queue acme-id-staging-notices" },
          { where: "Cloudflare", what: "Analytics Engine dataset", expected: true },
        ],
      },
      { yes: true, keepData: false },
    );
    expect(result.ran).toEqual([...ENVIRONMENT_REMOVE_ORDER]);
    expect(result.steps).toContainEqual(
      expect.objectContaining({ what: "google", outcome: "failed" }),
    );
    expect(result.ok).toBe(false);
  });
});

/** A remove-all whose items only note that they ran. */
function noting(ran: Array<string>) {
  return {
    say: () => {},
    ask: () => Promise.resolve(""),
    removeItem: async (id: RemovableStep): Promise<Array<StepReport>> => {
      ran.push(id);
      return [];
    },
    leftovers: async () => [],
  };
}

describe("remove-all backs the data up first (cli/backup.ts)", () => {
  it("backs up before the first remove, and removes nothing when the backup fails", async () => {
    const ran: Array<string> = [];
    const saved = await removeAll(
      STAGING,
      {
        ...noting(ran),
        backup: async () => {
          ran.push("backup");
          return { ok: true, detail: "saved" };
        },
      },
      { yes: true, keepData: false },
    );
    expect(saved.ok).toBe(true);
    expect(ran).toEqual(["backup", ...ENVIRONMENT_REMOVE_ORDER]);

    const none: Array<string> = [];
    const failed = await removeAll(
      STAGING,
      { ...noting(none), backup: async () => ({ ok: false, problem: "HTTP 500" }) },
      { yes: true, keepData: false },
    );
    expect(failed.ok).toBe(false);
    expect(failed.refused).toContain("--no-backup");
    expect(none).toEqual([]);
  });

  it("skips the backup when the data is kept", async () => {
    const ran: Array<string> = [];
    await removeAll(
      STAGING,
      {
        ...noting(ran),
        backup: async () => {
          ran.push("backup");
          return { ok: true, detail: "saved" };
        },
      },
      { yes: true, keepData: true },
    );
    expect(ran).toEqual([...ENVIRONMENT_REMOVE_ORDER]);
  });
});

describe("the first deploy's remove (removeDeployment)", () => {
  it("uses `void secret delete` and `void domain delete`, the API for the rest, and only staging's", async () => {
    const world = stagingWorld();
    const calls: Array<Call> = [];
    const { effects: fx, voidCalls } = effects(world, STAGING, [], calls);
    const result = await removeDeployment(STAGING, IDS, fx, { keepData: false });

    expect(voidCalls).toEqual([
      ["secret", "list"],
      ["secret", "delete", "BETTER_AUTH_SECRET"],
      ["secret", "delete", "TEST_SIGN_IN"],
      ["domain", "delete", STAGING.host],
    ]);
    // Never the raw API for secrets or the domain.
    expect(
      calls.filter((c) => c.method === "DELETE" && /secrets|workers\/domains/.test(c.path)),
    ).toEqual([]);
    expect(result.steps.filter((s) => s.outcome === "failed")).toEqual([]);
    expect(result.ids).toEqual({});

    // Staging is gone; production is untouched.
    expect([...world.workers.keys()]).toEqual([PRODUCTION.worker]);
    expect(world.domains.map((d) => d.hostname)).toEqual([PRODUCTION.host]);
    expect(world.d1.map((db) => db.name)).toEqual([PRODUCTION.database.name]);
    expect(world.kv.map((ns) => ns.title)).toEqual([PRODUCTION.kvTitle, PRODUCTION.isrCacheTitle]);
    expect(world.queues.map((q) => q.name)).toEqual([...PRODUCTION.queues]);
    expect(world.secrets.get(PRODUCTION.worker)?.size).toBe(1);
  });

  it("unhooks queue consumers, deletes the Worker, then the queues (Cloudflare's order)", async () => {
    const world = stagingWorld();
    const calls: Array<Call> = [];
    const { effects: fx } = effects(world, STAGING, [], calls);
    await removeDeployment(STAGING, IDS, fx, { keepData: false });
    const deletes = calls.flatMap((c) => (c.method === "DELETE" ? [c.path] : []));
    const consumers = deletes.flatMap((path, i) => (/\/consumers\//.test(path) ? [i] : []));
    const queues = deletes.flatMap((path, i) => (/\/queues\/[^/]+$/.test(path) ? [i] : []));
    const worker = deletes.findIndex((path) => path.includes(`/workers/scripts/${STAGING.worker}`));
    expect(worker).toBeGreaterThanOrEqual(0);
    expect(queues.length).toBeGreaterThan(0);
    // Every consumer goes before the Worker; every queue after it.
    expect(consumers.every((i) => i < worker)).toBe(true);
    expect(queues.every((i) => i > worker)).toBe(true);
  });

  it("can be run twice: the second run finds everything gone", async () => {
    const world = stagingWorld();
    const first = effects(world, STAGING, [], []);
    await removeDeployment(STAGING, IDS, first.effects, { keepData: false });
    const log: Array<string> = [];
    const again = effects(world, STAGING, log, []);
    const second = await removeDeployment(STAGING, {}, again.effects, { keepData: false });
    expect(second.steps.length).toBeGreaterThan(0);
    expect(second.steps.every((s) => s.outcome === "gone")).toBe(true);
    expect(again.voidCalls).toEqual([]);
  });

  it("copes with a Worker that has no versions (the code 10222 trap)", async () => {
    const world = stagingWorld();
    world.workers.set(STAGING.worker, { versions: 0 });
    const { effects: fx, voidCalls } = effects(world, STAGING, [], []);
    const result = await removeDeployment(STAGING, IDS, fx, { keepData: false });
    // No `void secret list` on an empty Worker; it is deleted all the same.
    expect(voidCalls.some((c) => c[0] === "secret")).toBe(false);
    expect(world.workers.has(STAGING.worker)).toBe(false);
    expect(result.steps.find((s) => s.what === `Worker ${STAGING.worker}`)?.outcome).toBe(
      "removed",
    );
  });

  it("refuses what isn't the target's: another Worker's domain or queue, a stray database id", async () => {
    const world = stagingWorld();
    world.domains = world.domains.map((d) =>
      d.hostname === STAGING.host ? { ...d, service: "someone-else" } : d,
    );
    world.queues[3] = {
      ...world.queues[3],
      consumers: [{ consumer_id: "x", script: "other" }],
    };
    const { effects: fx, voidCalls } = effects(world, STAGING, [], []);
    const result = await removeDeployment(
      STAGING,
      { database: "a-different-id", kv: "stg-kv" },
      fx,
      {
        keepData: false,
      },
    );
    expect(voidCalls.some((c) => c[0] === "domain")).toBe(false);
    expect(world.domains.some((d) => d.hostname === STAGING.host)).toBe(true);
    expect(world.d1.some((db) => db.uuid === "stg-db")).toBe(true);
    expect(world.queues.some((q) => q.name === STAGING.queues[0])).toBe(true);
    expect(result.steps.filter((s) => s.outcome === "failed").map((s) => s.what)).toEqual([
      `domain ${STAGING.host}`,
      `queue ${STAGING.queues[0]}`,
      `D1 database ${STAGING.database.name}`,
    ]);
    // The recorded database id stays (it wasn't deleted); the KV's is cleared.
    expect(result.ids).toEqual({ database: "a-different-id" });
  });

  it("keeps the D1 database with --keep-data", async () => {
    const world = stagingWorld();
    const { effects: fx } = effects(world, STAGING, [], []);
    const result = await removeDeployment(STAGING, IDS, fx, { keepData: true });
    expect(world.d1.some((db) => db.name === STAGING.database.name)).toBe(true);
    expect(result.ids).toEqual({ database: "stg-db" });
  });

  it("refuses a protected environment", async () => {
    const world = stagingWorld();
    const calls: Array<Call> = [];
    const { effects: fx, voidCalls } = effects(world, PRODUCTION, [], calls);
    const result = await removeDeployment(PRODUCTION, {}, fx, { keepData: false });
    expect(result.steps[0]?.outcome).toBe("failed");
    expect(result.steps[0]?.detail).toContain("protected");
    expect(calls).toEqual([]);
    expect(voidCalls).toEqual([]);
  });
});

describe("the email sending subdomain's remove", () => {
  it("deletes only the target's subdomain, then finds it gone", async () => {
    const world = stagingWorld();
    const api = fakeApi(world);
    expect((await removeEmailSending(STAGING, { api, say: () => {} })).outcome).toBe("removed");
    expect(world.sending.map((s) => s.name)).toEqual([PRODUCTION.host]);
    // Its _dmarc and cf-bounce records go too; the address's own record and production's stay.
    expect(world.dns.map((r) => r.id)).toEqual(["r-prod-dmarc", "r-stg-host"]);
    expect((await removeEmailSending(STAGING, { api, say: () => {} })).outcome).toBe("gone");
    expect((await removeEmailSending(PRODUCTION, { api, say: () => {} })).outcome).toBe("failed");
    expect(world.sending.map((s) => s.name)).toEqual([PRODUCTION.host]);
  });
});

describe("email DNS left by an earlier removal", () => {
  it("deletes a _dmarc record whose subdomain is already gone, and the check names it until then", async () => {
    const world = stagingWorld();
    world.sending = world.sending.filter((s) => s.name !== STAGING.host);
    const api = fakeApi(world);
    const before = await cloudflareLeftovers(api, STAGING, { keepData: false });
    expect(before.map((l) => l.what)).toContain(`DNS record TXT _dmarc.${STAGING.host}`);
    expect((await removeEmailSending(STAGING, { api, say: () => {} })).outcome).toBe("removed");
    expect(world.dns.map((r) => r.id)).toEqual(["r-prod-dmarc", "r-stg-host"]);
  });
});

describe("the nothing-left check", () => {
  it("names everything of the target still there, and nothing of production", async () => {
    const world = stagingWorld();
    const left = await cloudflareLeftovers(fakeApi(world), STAGING, { keepData: false });
    const unexpected = left.filter((l) => !l.expected).map((l) => l.what);
    expect(unexpected).toEqual(
      expect.arrayContaining([
        `Worker ${STAGING.worker} (deployed)`,
        `KV namespace ${STAGING.kvTitle} (stg-kv)`,
        `D1 database ${STAGING.database.name} (stg-db)`,
        `queue ${STAGING.queues[0]} (q3)`,
        `Turnstile widget ${STAGING.worker} (w-stg)`,
        `email sending subdomain ${STAGING.host}`,
      ]),
    );
    expect(unexpected.join("\n")).not.toMatch(/prod-|w-prod|remy-id-kv|remy-id-db\b/);
    expect(
      left
        .filter((l) => l.expected)
        .map((l) => l.what)
        .join("\n"),
    ).toContain("acme_id_auth_staging");
  });

  it("names the target's Cloudflare Access pieces, and none of production's", async () => {
    const world = stagingWorld();
    for (const target of [STAGING, PRODUCTION]) {
      world.access.apps.push({
        id: `app-${target.name}`,
        name: `${target.worker} staff`,
        aud: "aud",
        domain: `${target.host}/admin`,
        destinations: [],
        policies: [],
        session_duration: "24h",
        allowed_idps: [],
      });
      world.access.tokens.push({
        id: `tok-${target.name}`,
        name: `${target.worker}-cli`,
        client_id: "id",
        client_secret: "secret",
        expires_at: "",
      });
    }
    const left = await cloudflareLeftovers(fakeApi(world), STAGING, { keepData: false });
    const what = left.filter((l) => !l.expected).map((l) => l.what);
    expect(what).toContain(`Access application ${STAGING.worker} staff (app-staging)`);
    expect(what).toContain(`service token ${STAGING.worker}-cli (tok-staging)`);
    expect(what.join("\n")).not.toMatch(/production/);
  });

  it("is empty (but for what can't be deleted) once everything is removed", async () => {
    const world = stagingWorld();
    const { effects: fx } = effects(world, STAGING, [], []);
    await removeDeployment(STAGING, IDS, fx, { keepData: false });
    await removeEmailSending(STAGING, fx);
    world.widgets = world.widgets.filter((w) => w.name !== STAGING.worker);
    const left = await cloudflareLeftovers(fakeApi(world), STAGING, { keepData: false });
    expect(left.filter((l) => !l.expected)).toEqual([]);
  });
});

describe("ids by name before a deploy (resolveStorage)", () => {
  it("finds the target's database and namespace by name", async () => {
    const resolved = await resolveStorage(fakeApi(stagingWorld()), STAGING, {});
    expect(resolved).toMatchObject({ ok: true, ids: { database: "stg-db", kv: "stg-kv" } });
  });

  it("creates a new environment's, and follows a re-created one", async () => {
    const world = stagingWorld();
    world.d1 = world.d1.filter((db) => db.name !== STAGING.database.name);
    world.kv = world.kv.filter((ns) => ns.title !== STAGING.kvTitle);
    const created = await resolveStorage(fakeApi(world), STAGING, IDS);
    expect(created).toMatchObject({
      ok: true,
      ids: { database: `new-${STAGING.database.name}`, kv: `new-${STAGING.kvTitle}` },
    });
  });

  it("never switches a protected environment's, or creates them over the data it had", async () => {
    const world = stagingWorld();
    const switched = await resolveStorage(fakeApi(world), PRODUCTION, {
      database: "some-other-db",
      kv: "prod-kv",
    });
    expect(switched.ok).toBe(false);
    world.d1 = world.d1.filter((db) => db.name !== PRODUCTION.database.name);
    // Missing, with its ids recorded (ours today), or with its Worker still on Cloudflare.
    for (const recorded of [{ database: "prod-db", kv: "prod-kv" }, {}]) {
      const calls: Array<Call> = [];
      const missing = await resolveStorage(fakeApi(world, calls), PRODUCTION, recorded);
      expect(missing.ok).toBe(false);
      expect(missing).toMatchObject({ problem: expect.stringContaining("protected") });
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    }
    expect(
      await resolveStorage(fakeApi(stagingWorld()), PRODUCTION, {
        database: "prod-db",
        kv: "prod-kv",
      }),
    ).toMatchObject({ ok: true, ids: { database: "prod-db", kv: "prod-kv" } });
  });

  it("creates a protected environment from nothing: its first deploy, nothing recorded, no Worker", async () => {
    const world = stagingWorld();
    world.workers.delete(PRODUCTION.worker);
    world.d1 = world.d1.filter((db) => db.name !== PRODUCTION.database.name);
    world.kv = world.kv.filter((ns) => ns.title !== PRODUCTION.kvTitle);
    const created = await resolveStorage(fakeApi(world), PRODUCTION, {});
    expect(created).toMatchObject({
      ok: true,
      ids: { database: `new-${PRODUCTION.database.name}`, kv: `new-${PRODUCTION.kvTitle}` },
    });
    // By `protected`, not by name: ODD's protected "live" the same, its unprotected
    // "production" like any staging.
    expect(ODD_LIVE.protected && !ODD_PRODUCTION.protected).toBe(true);
  });

  it("refuses two resources with the same name", async () => {
    const world = stagingWorld();
    world.d1.push({ uuid: "stray", name: STAGING.database.name });
    expect((await resolveStorage(fakeApi(world), STAGING, {})).ok).toBe(false);
  });
});

/** A Cloudflare API that gives every request the same answer. */
function answeringApi(result: unknown, okay = true): CfApi {
  return {
    account: ACCOUNT,
    request: async () => ({
      ok: okay,
      status: okay ? 200 : 403,
      result,
      errors: "",
      totalPages: 1,
    }),
  };
}

describe("the instance's zone and workers.dev subdomain", () => {
  it("looks the email sending subdomain up in the instance's zone, not the address's parent", async () => {
    const inner = fakeApi(stagingWorld());
    const zonesAsked: Array<unknown> = [];
    const api: CfApi = {
      account: inner.account,
      request: (method, path, options) => {
        if (path === "/zones") {
          zonesAsked.push(options?.query?.name);
        }
        return inner.request(method, path, options);
      },
    };
    const found = await findSendingSubdomain(api, STAGING);
    expect(found.items).toEqual([{ id: "s-stg", name: STAGING.host }]);
    expect(STAGING.host).toBe("acme-id-staging.id.example.com");
    expect(zonesAsked).toEqual(["example.com"]);
  });

  it("asks Cloudflare for the account's workers.dev subdomain", async () => {
    const answer = answeringApi;
    expect(await findWorkersDevSubdomain(answer({ subdomain: "acme" }))).toBe("acme");
    expect(await findWorkersDevSubdomain(answer({ subdomain: "" }))).toBeNull();
    expect(await findWorkersDevSubdomain(answer(null, false))).toBeNull();
  });
});

describe("void secret list output", () => {
  it("reads the names out of Void's box", () => {
    expect(secretNamesIn("│ Secrets\n│  BETTER_AUTH_SECRET\n│  ADMIN_EMAILS\n└ 2 secrets")).toEqual(
      ["BETTER_AUTH_SECRET", "ADMIN_EMAILS"],
    );
  });
});
