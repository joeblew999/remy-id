// A target's own pieces on Cloudflare, found by the names src/lib/deploy-targets.ts derives from its
// name: the Worker (with its crons, secrets and workers.dev address), its custom domain, D1
// database, KV namespace, queues, email sending subdomain, Turnstile widget and Cloudflare Access
// pieces (cli/admin-access.ts). The Setup CLI uses
// this to look ids up before a deploy (resolveStorage), to take a whole environment down
// (removeDeployment, removeEmailSending) and to say what is left (cloudflareLeftovers).
//
// The Void way first: Worker secrets go with `void secret delete`, the custom domain with
// `void domain delete` (outside a checkout, the same through Cloudflare's API). Void has no command for the rest on direct Cloudflare (`void project
// delete` refuses: "inferred resources can be shared"; docs/reference/cli/project.md), so they go
// through Cloudflare's API. Before anything is deleted it is checked to be this target's: its exact
// name, and for D1 and KV the id the instance's state recorded (src/lib/instance-state.ts);
// anything else is refused. A protected environment (remy-id.instance.json) is never removed.
// Every function takes its effects (API, Void runner, output) so the tests run it against fakes.
import type { DeployTarget } from "../src/lib/deploy-targets";
import type { CloudflareIds } from "../src/lib/instance-state";
import { accessLeftovers } from "./admin-access";
import { arr, listAll, str } from "./cloudflare-api";
import type { CfApi } from "./cloudflare-api";

export type WorkerState =
  | { kind: "deployed"; versions: number }
  | { kind: "empty" }
  | { kind: "missing" }
  | { kind: "unknown"; reason: string };

/** What a step did: removed it, found it already gone, kept it on purpose, or couldn't. */
export type StepOutcome = "removed" | "gone" | "kept" | "failed";

export interface StepReport {
  readonly what: string;
  readonly outcome: StepOutcome;
  readonly detail: string;
}

export interface VoidResult {
  readonly ok: boolean;
  readonly out: string;
  readonly err: string;
}

export interface EnvironmentEffects {
  readonly api: CfApi;
  /**
   * Runs `void <args…>` for the target (the runner's fnox profile picks it); outside a checkout,
   * the same commands through Cloudflare's API (cli/bundle-deploy.ts apiVoidCommands).
   */
  readonly runVoid: (args: ReadonlyArray<string>) => VoidResult | Promise<VoidResult>;
  readonly say: (line: string) => void;
}

// ── Finding ───────────────────────────────────────────────────────────────────

const accountPath = (api: CfApi, suffix: string) =>
  `/accounts/${encodeURIComponent(api.account)}${suffix}`;

/** The Worker: deployed (has versions), empty (a failed first deploy: no versions), or missing. */
export async function findWorker(api: CfApi, target: DeployTarget): Promise<WorkerState> {
  try {
    const res = await api.request(
      "GET",
      accountPath(api, `/workers/scripts/${encodeURIComponent(target.worker)}/versions`),
      { query: { per_page: 1 } },
    );
    if (res.status === 404) {
      return { kind: "missing" };
    }
    const items = arr(res.result, "items");
    if (!res.ok || !Array.isArray(items)) {
      return { kind: "unknown", reason: `Cloudflare answered HTTP ${res.status}` };
    }
    return items.length === 0 ? { kind: "empty" } : { kind: "deployed", versions: items.length };
  } catch (error) {
    return { kind: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The account's workers.dev subdomain (`<worker>.<this>.workers.dev`), for an instance that doesn't
 * name it (remy-id.instance.json workersDevSubdomain): null when the account has none or Cloudflare
 * couldn't be asked.
 */
export async function findWorkersDevSubdomain(api: CfApi): Promise<string | null> {
  try {
    const res = await api.request("GET", accountPath(api, "/workers/subdomain"));
    const subdomain = res.ok ? str(res.result, "subdomain") : "";
    return subdomain || null;
  } catch {
    return null;
  }
}

export interface Found<T> {
  readonly items: Array<T>;
  /** Set when Cloudflare couldn't be asked (the items are then unknown, not absent). */
  readonly error?: string;
}

async function findNamed<T>(
  api: CfApi,
  path: string,
  query: Record<string, string | number>,
  pick: (item: unknown) => T | null,
): Promise<Found<T>> {
  const listed = await listAll(api, path, query);
  if ("error" in listed) {
    return { items: [], error: listed.error };
  }
  return { items: listed.items.flatMap((item) => pick(item) ?? []) };
}

/** D1 databases with exactly the target's database name. */
export function findDatabases(api: CfApi, target: DeployTarget) {
  const name = target.database.name;
  return findNamed(api, accountPath(api, "/d1/database"), { name }, (db) =>
    str(db, "name") === name ? { id: str(db, "uuid"), name } : null,
  );
}

/** KV namespaces with exactly the target's title. */
export function findKvNamespaces(api: CfApi, target: DeployTarget) {
  return findNamed(api, accountPath(api, "/storage/kv/namespaces"), {}, (ns) =>
    str(ns, "title") === target.kvTitle ? { id: str(ns, "id"), name: target.kvTitle } : null,
  );
}

/** Void's ISR cache namespace for the target, left by a deploy with ISR on (it is off now). */
export function findIsrCaches(api: CfApi, target: DeployTarget) {
  return findNamed(api, accountPath(api, "/storage/kv/namespaces"), {}, (ns) =>
    str(ns, "title") === target.isrCacheTitle
      ? { id: str(ns, "id"), name: target.isrCacheTitle }
      : null,
  );
}

/** The target's queues (exact names), with the Workers that consume each. */
export function findQueues(api: CfApi, target: DeployTarget) {
  return findNamed(api, accountPath(api, "/queues"), {}, (queue) => {
    const name = str(queue, "queue_name");
    return target.queues.includes(name)
      ? {
          id: str(queue, "queue_id"),
          name,
          consumers: arr(queue, "consumers").map((c) => ({
            id: str(c, "consumer_id"),
            script: str(c, "script") || str(c, "service"),
          })),
        }
      : null;
  });
}

/** Custom domains on the target's address (with the Worker each serves). */
export function findDomains(api: CfApi, target: DeployTarget) {
  return findNamed(api, accountPath(api, "/workers/domains"), { hostname: target.host }, (d) =>
    str(d, "hostname") === target.host
      ? { id: str(d, "id"), name: target.host, service: str(d, "service") }
      : null,
  );
}

/** Turnstile widgets named after the target's Worker (what `bun run setup turnstile` creates). */
export function findWidgets(api: CfApi, target: DeployTarget) {
  return findNamed(api, accountPath(api, "/challenges/widgets"), {}, (w) =>
    str(w, "name") === target.worker ? { id: str(w, "sitekey"), name: target.worker } : null,
  );
}

/** The email sending subdomain on the target's address, in the instance's zone. */
export async function findSendingSubdomain(
  api: CfApi,
  target: DeployTarget,
): Promise<{ zone: string | null; items: Array<{ id: string; name: string }>; error?: string }> {
  const zones = await api.request("GET", "/zones", { query: { name: target.zone } });
  const zone = Array.isArray(zones.result) ? str(zones.result[0], "id") : "";
  if (!zones.ok || !zone) {
    return { zone: null, items: [], error: `zone ${target.zone}: HTTP ${zones.status}` };
  }
  const res = await api.request(
    "GET",
    `/zones/${encodeURIComponent(zone)}/email/sending/subdomains`,
  );
  if (!res.ok || !Array.isArray(res.result)) {
    return {
      zone,
      items: [],
      error: `HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}${res.status === 403 ? " (the token needs Email Sending: Edit)" : ""}`,
    };
  }
  return {
    zone,
    items: res.result.flatMap((s: unknown) =>
      str(s, "name") === target.host ? [{ id: str(s, "tag"), name: target.host }] : [],
    ),
  };
}

/**
 * The DNS records email sending leaves on the target's address. Deleting the sending subdomain
 * removes Cloudflare's own records but not `_dmarc.<address>` (p=reject), and `void email setup`
 * refuses to onboard again while one is there (the first real from-nothing on staging, 2026-12-24).
 * Only names under the target's own address: `_dmarc`, `cf-bounce` and DKIM `_domainkey` records,
 * never the address itself (its custom domain's record).
 */
export function isEmailDnsName(target: DeployTarget, name: string): boolean {
  const host = target.host.toLowerCase();
  const n = name.toLowerCase();
  return (
    n === `_dmarc.${host}` ||
    n === `cf-bounce.${host}` ||
    n.endsWith(`.cf-bounce.${host}`) ||
    n.endsWith(`._domainkey.${host}`)
  );
}

/** Email sending's DNS records under the target's address, in the instance's zone. */
export async function findEmailDns(
  api: CfApi,
  zone: string,
  target: DeployTarget,
): Promise<Found<{ id: string; name: string; type: string }>> {
  return findNamed(
    api,
    `/zones/${encodeURIComponent(zone)}/dns_records`,
    { "name.endswith": `.${target.host}` },
    (record) => {
      const name = str(record, "name");
      return isEmailDnsName(target, name)
        ? { id: str(record, "id"), name, type: str(record, "type") }
        : null;
    },
  );
}

// ── Ids before a deploy ───────────────────────────────────────────────────────

export type StorageResolution =
  | { ok: true; ids: Required<CloudflareIds>; notes: Array<string> }
  | { ok: false; problem: string };

/**
 * The D1 and KV ids the target's names resolve to, created when missing. Each name must match
 * exactly one resource. A protected environment (remy-id.instance.json) never switches: a recorded
 * id that differs from what its name resolves to stops the deploy. And it is created only from
 * nothing: a missing database or namespace is made only on its very first deploy (no id recorded,
 * no Worker on Cloudflare); after that a missing one stops the deploy (Void would make an empty one
 * over the data it had). An unprotected target re-created since the ids were recorded gets the new
 * ids.
 */
export async function resolveStorage(
  api: CfApi,
  target: DeployTarget,
  recorded: CloudflareIds,
): Promise<StorageResolution> {
  const notes: Array<string> = [];
  const guarded = target.protected;
  /** Whether a protected target may be created: nothing recorded and no Worker (asked once). */
  let fromNothing: Promise<string | null> | null = null;
  const refusalToCreate = (): Promise<string | null> => {
    fromNothing ??= (async () => {
      if (recorded.database || recorded.kv) {
        return "its ids are recorded, so it had data";
      }
      const worker = await findWorker(api, target);
      if (worker.kind === "missing") {
        return null;
      }
      return worker.kind === "unknown"
        ? `Cloudflare couldn't say whether its Worker exists (${worker.reason})`
        : `its Worker ${target.worker} is on Cloudflare`;
    })();
    return fromNothing;
  };
  const resolveOne = async (
    label: string,
    name: string,
    recordedId: string | undefined,
    found: Found<{ id: string }>,
    create: () => Promise<string | null>,
  ): Promise<string | { problem: string }> => {
    if (found.error) {
      return { problem: `could not look up the ${label} ${name} on Cloudflare (${found.error})` };
    }
    if (found.items.length > 1) {
      return {
        problem: `${found.items.length} ${label}s are named ${name} (${found.items.map((i) => i.id).join(", ")}): delete the stray one in the Cloudflare dashboard first`,
      };
    }
    const [one] = found.items;
    if (one) {
      if (recordedId && recordedId !== one.id) {
        if (guarded) {
          return {
            problem: `${target.name}'s ${label} ${name} is ${one.id} on Cloudflare, but ${recordedId} is recorded: refusing to deploy (a protected environment never switches ${label}s). Find out what happened before changing anything.`,
          };
        }
        notes.push(`${label} ${name} was re-created: ${recordedId} → ${one.id}`);
      } else if (!recordedId) {
        notes.push(`${label} ${name} is ${one.id}`);
      }
      return one.id;
    }
    const refused = guarded ? await refusalToCreate() : null;
    if (refused) {
      return {
        problem: `${target.name}'s ${label} ${name} is not on Cloudflare, and ${refused}: refusing to deploy (${target.name} is protected, and Void would create an empty one). Find out what happened before changing anything.`,
      };
    }
    const created = await create();
    if (!created) {
      return { problem: `Cloudflare would not create the ${label} ${name}` };
    }
    notes.push(`created ${label} ${name} (${created})`);
    return created;
  };

  const database = await resolveOne(
    "D1 database",
    target.database.name,
    recorded.database,
    await findDatabases(api, target),
    async () => {
      const res = await api.request("POST", accountPath(api, "/d1/database"), {
        body: { name: target.database.name },
      });
      return res.ok ? str(res.result, "uuid") || null : null;
    },
  );
  if (typeof database !== "string") {
    return { ok: false, problem: database.problem };
  }
  const kv = await resolveOne(
    "KV namespace",
    target.kvTitle,
    recorded.kv,
    await findKvNamespaces(api, target),
    async () => {
      const res = await api.request("POST", accountPath(api, "/storage/kv/namespaces"), {
        body: { title: target.kvTitle },
      });
      return res.ok ? str(res.result, "id") || null : null;
    },
  );
  if (typeof kv !== "string") {
    return { ok: false, problem: kv.problem };
  }
  return { ok: true, ids: { database, kv }, notes };
}

// ── Taking an environment down ────────────────────────────────────────────────

/** Secret names in `void secret list` output (upper-case names, one per line). */
export function secretNamesIn(output: string): Array<string> {
  return [...new Set(output.match(/\b[A-Z][A-Z0-9_]*[A-Z0-9]\b/g) ?? [])].filter(
    (name) => name.length >= 3,
  );
}

function refuseProtected(target: DeployTarget, what: string): StepReport | null {
  return target.protected
    ? {
        what,
        outcome: "failed",
        detail: `${target.name} is protected (remy-id.instance.json): never removed by a script`,
      }
    : null;
}

/**
 * The "first deploy" item's remove: every Worker secret still on it (`void secret delete`), the
 * custom domain (`void domain delete`), then through Cloudflare's API: the Worker's queue consumers,
 * the Worker itself (with its crons and workers.dev address), its queues, KV namespace and (unless
 * keepData) D1 database.
 * Safe to run again: what is already gone is reported as gone. Returns the ids still recorded.
 */
export async function removeDeployment(
  target: DeployTarget,
  recorded: CloudflareIds,
  effects: EnvironmentEffects,
  options: { keepData: boolean },
): Promise<{ steps: Array<StepReport>; ids: CloudflareIds }> {
  const refused = refuseProtected(target, `Worker ${target.worker}`);
  if (refused) {
    return { steps: [refused], ids: recorded };
  }
  const { api, say } = effects;
  const steps: Array<StepReport> = [];
  const report = (step: StepReport) => {
    steps.push(step);
    const mark = { removed: "ok  ", gone: "--  ", kept: "--  ", failed: "FAIL" }[step.outcome];
    say(`${mark} ${step.what}: ${step.detail}`);
  };
  const worker = await findWorker(api, target);

  // 1. Worker secrets, the Void way (a Worker without versions has none Void can list).
  if (worker.kind === "deployed") {
    const listed = await effects.runVoid(["secret", "list"]);
    const names = listed.ok ? secretNamesIn(listed.out) : [];
    if (!listed.ok) {
      report({
        what: "Worker secrets",
        outcome: "failed",
        detail: `void secret list failed: ${listed.err.trim().split("\n").at(-1) ?? ""}`,
      });
    }
    for (const name of names) {
      const done = await effects.runVoid(["secret", "delete", name]);
      report({
        what: `Worker secret ${name}`,
        outcome: done.ok ? "removed" : "failed",
        detail: done.ok ? "void secret delete" : (done.err.trim().split("\n").at(-1) ?? "failed"),
      });
    }
    if (listed.ok && names.length === 0) {
      report({ what: "Worker secrets", outcome: "gone", detail: "none left on the Worker" });
    }
  }

  // 2. The custom domain, the Void way. Only this Worker's: a domain serving another is refused.
  const domains = await findDomains(api, target);
  if (domains.error) {
    report({ what: `domain ${target.host}`, outcome: "failed", detail: domains.error });
  } else if (domains.items.length === 0) {
    report({ what: `domain ${target.host}`, outcome: "gone", detail: "not attached" });
  } else {
    for (const domain of domains.items) {
      if (domain.service !== target.worker) {
        report({
          what: `domain ${target.host}`,
          outcome: "failed",
          detail: `serves the Worker ${domain.service}, not ${target.worker}: left alone`,
        });
        continue;
      }
      const done = await effects.runVoid(["domain", "delete", target.host]);
      report({
        what: `domain ${target.host}`,
        outcome: done.ok ? "removed" : "failed",
        detail: done.ok ? "void domain delete" : (done.err.trim().split("\n").at(-1) ?? "failed"),
      });
    }
  }

  // 3. Queue consumers first. Cloudflare refuses to delete a Worker that still consumes a queue
  //    (HTTP 403), and refuses to delete a queue a Worker still binds (HTTP 400): so this Worker
  //    stops consuming, the Worker goes, then the queues (both found by the first real remove-all
  //    on staging, 2026-12-24). Only queues consumed by this Worker or by none.
  const queues = await findQueues(api, target);
  if (queues.error) {
    report({ what: "queues", outcome: "failed", detail: queues.error });
  }
  const ours: Array<{ name: string; id: string }> = [];
  for (const name of target.queues) {
    const queue = queues.items.find((q) => q.name === name);
    if (!queue) {
      if (!queues.error) {
        report({ what: `queue ${name}`, outcome: "gone", detail: "not on Cloudflare" });
      }
      continue;
    }
    const foreign = queue.consumers.filter((c) => c.script && c.script !== target.worker);
    if (foreign.length > 0) {
      report({
        what: `queue ${name}`,
        outcome: "failed",
        detail: `consumed by ${foreign.map((c) => c.script).join(", ")}, not ${target.worker}: left alone`,
      });
      continue;
    }
    for (const consumer of queue.consumers) {
      await api.request(
        "DELETE",
        accountPath(
          api,
          `/queues/${encodeURIComponent(queue.id)}/consumers/${encodeURIComponent(consumer.id)}`,
        ),
      );
    }
    ours.push({ name, id: queue.id });
  }

  // 4. The Worker (deployed or empty), with its crons, routes, secrets and workers.dev address.
  if (worker.kind === "missing") {
    report({ what: `Worker ${target.worker}`, outcome: "gone", detail: "not on Cloudflare" });
  } else if (worker.kind === "unknown") {
    report({ what: `Worker ${target.worker}`, outcome: "failed", detail: worker.reason });
  } else {
    const res = await api.request(
      "DELETE",
      accountPath(api, `/workers/scripts/${encodeURIComponent(target.worker)}`),
    );
    const after = await findWorker(api, target);
    report({
      what: `Worker ${target.worker}`,
      outcome: after.kind === "missing" ? "removed" : "failed",
      detail:
        after.kind === "missing"
          ? `deleted${worker.kind === "empty" ? " (it had no versions: the code 10222 trap)" : ""}, with its crons and ${target.worker} workers.dev address`
          : `Cloudflare answered HTTP ${res.status}${res.errors ? ` (${res.errors})` : ""}`,
    });
  }

  // 5. The queues, now that no Worker binds them.
  for (const queue of ours) {
    const res = await api.request(
      "DELETE",
      accountPath(api, `/queues/${encodeURIComponent(queue.id)}`),
    );
    report({
      what: `queue ${queue.name}`,
      outcome: res.ok || res.status === 404 ? "removed" : "failed",
      detail: res.ok || res.status === 404 ? "deleted" : `HTTP ${res.status} ${res.errors}`,
    });
  }

  // 6. KV and D1: the exact name, and the recorded id when there is one.
  const ids: { database?: string; kv?: string } = { ...recorded };
  const removeStore = async (
    label: string,
    name: string,
    recordedId: string | undefined,
    found: Found<{ id: string }>,
    path: (id: string) => string,
  ): Promise<boolean> => {
    if (found.error) {
      report({ what: `${label} ${name}`, outcome: "failed", detail: found.error });
      return false;
    }
    if (found.items.length === 0) {
      report({ what: `${label} ${name}`, outcome: "gone", detail: "not on Cloudflare" });
      return true;
    }
    const stray = found.items.filter((item) => recordedId && item.id !== recordedId);
    if (stray.length > 0) {
      report({
        what: `${label} ${name}`,
        outcome: "failed",
        detail: `${stray.map((s) => s.id).join(", ")} is not the recorded ${recordedId}: left alone (check it in the dashboard)`,
      });
      return false;
    }
    let all = true;
    for (const item of found.items) {
      const res = await api.request("DELETE", accountPath(api, path(item.id)));
      const ok = res.ok || res.status === 404;
      all &&= ok;
      report({
        what: `${label} ${name}`,
        outcome: ok ? "removed" : "failed",
        detail: ok ? `deleted ${item.id}` : `HTTP ${res.status} ${res.errors}`,
      });
    }
    return all;
  };
  if (
    await removeStore(
      "KV namespace",
      target.kvTitle,
      recorded.kv,
      await findKvNamespaces(api, target),
      (id) => `/storage/kv/namespaces/${encodeURIComponent(id)}`,
    )
  ) {
    delete ids.kv;
  }
  await removeStore(
    "KV namespace",
    target.isrCacheTitle,
    undefined,
    await findIsrCaches(api, target),
    (id) => `/storage/kv/namespaces/${encodeURIComponent(id)}`,
  );
  if (options.keepData) {
    report({
      what: `D1 database ${target.database.name}`,
      outcome: "kept",
      detail: "--keep-data: kept with every row (users, apps, settings)",
    });
  } else if (
    await removeStore(
      "D1 database",
      target.database.name,
      recorded.database,
      await findDatabases(api, target),
      (id) => `/d1/database/${encodeURIComponent(id)}`,
    )
  ) {
    delete ids.database;
  }
  return { steps, ids };
}

/**
 * The email sending subdomain's remove: Cloudflare disables sending on the target's address and
 * deletes the DNS records `void email setup` added (DELETE …/email/sending/subdomains/{id}).
 */
export async function removeEmailSending(
  target: DeployTarget,
  effects: Pick<EnvironmentEffects, "api" | "say">,
): Promise<StepReport> {
  const what = `email sending subdomain ${target.host}`;
  const refused = refuseProtected(target, what);
  const say = (step: StepReport) => {
    const mark = { removed: "ok  ", gone: "--  ", kept: "--  ", failed: "FAIL" }[step.outcome];
    effects.say(`${mark} ${step.what}: ${step.detail}`);
    return step;
  };
  if (refused) {
    return say(refused);
  }
  const found = await findSendingSubdomain(effects.api, target);
  if (found.error || !found.zone) {
    return say({
      what,
      outcome: "failed",
      detail: `${found.error ?? "no zone"}; remove it in the dashboard: Email → Email Sending → ${target.host} → Remove`,
    });
  }
  for (const sub of found.items) {
    const res = await effects.api.request(
      "DELETE",
      `/zones/${encodeURIComponent(found.zone)}/email/sending/subdomains/${encodeURIComponent(sub.id)}`,
    );
    if (!res.ok && res.status !== 404) {
      return say({
        what,
        outcome: "failed",
        detail: `HTTP ${res.status} ${res.errors}; remove it in the dashboard: Email → Email Sending → ${target.host} → Remove`,
      });
    }
  }
  // What the subdomain's delete leaves behind (its _dmarc record).
  const dns = await findEmailDns(effects.api, found.zone, target);
  if (dns.error) {
    return say({ what, outcome: "failed", detail: `DNS records: ${dns.error}` });
  }
  for (const record of dns.items) {
    const res = await effects.api.request(
      "DELETE",
      `/zones/${encodeURIComponent(found.zone)}/dns_records/${encodeURIComponent(record.id)}`,
    );
    if (!res.ok && res.status !== 404) {
      return say({
        what,
        outcome: "failed",
        detail: `DNS record ${record.type} ${record.name}: HTTP ${res.status} ${res.errors}`,
      });
    }
  }
  if (found.items.length === 0 && dns.items.length === 0) {
    return say({ what, outcome: "gone", detail: "not onboarded, no DNS records left" });
  }
  const records = dns.items.map((r) => r.name).join(", ");
  return say({
    what,
    outcome: "removed",
    detail:
      found.items.length > 0
        ? `sending off, its DNS records deleted${records ? ` (and ${records})` : ""}`
        : `DNS records left by an earlier removal deleted (${records})`,
  });
}

// ── What is left ──────────────────────────────────────────────────────────────

export interface Leftover {
  readonly where: "Cloudflare" | "vault" | "provider";
  readonly what: string;
  /** True when it can't be deleted (it is reported, not counted as a failure). */
  readonly expected?: boolean;
}

/** Everything of the target still on Cloudflare, by name (unknown answers count as left). */
export async function cloudflareLeftovers(
  api: CfApi,
  target: DeployTarget,
  options: { keepData: boolean },
): Promise<Array<Leftover>> {
  const left: Array<Leftover> = [];
  const add = (what: string, expected = false) =>
    left.push({ where: "Cloudflare", what, expected });
  const worker = await findWorker(api, target);
  if (worker.kind !== "missing") {
    add(
      `Worker ${target.worker} (${worker.kind === "unknown" ? `couldn't check: ${worker.reason}` : worker.kind})`,
    );
  }
  const listed = [
    ["domain", await findDomains(api, target)],
    ["KV namespace", await findKvNamespaces(api, target)],
    ["KV namespace", await findIsrCaches(api, target)],
    ["queue", await findQueues(api, target)],
    ["Turnstile widget", await findWidgets(api, target)],
    ...(options.keepData ? [] : [["D1 database", await findDatabases(api, target)] as const]),
  ] as const;
  for (const [label, found] of listed) {
    if (found.error) {
      add(`${label}s named for ${target.worker} (couldn't check: ${found.error})`);
    }
    for (const item of found.items) {
      add(`${label} ${item.name}${item.id ? ` (${item.id})` : ""}`);
    }
  }
  const email = await findSendingSubdomain(api, target);
  if (email.error) {
    add(`email sending subdomain ${target.host} (couldn't check: ${email.error})`);
  }
  for (const sub of email.items) {
    add(`email sending subdomain ${sub.name}`);
  }
  if (email.zone) {
    const dns = await findEmailDns(api, email.zone, target);
    if (dns.error) {
      add(`email DNS records under ${target.host} (couldn't check: ${dns.error})`);
    }
    for (const record of dns.items) {
      add(`DNS record ${record.type} ${record.name}`);
    }
  }
  left.push(...(await accessLeftovers(api, target)));
  add(
    `Analytics Engine dataset ${target.dataset} (can't be deleted: counts only, kept 3 months)`,
    true,
  );
  add(`Workers Logs of ${target.worker} (can't be deleted: kept 7 days)`, true);
  return left;
}
