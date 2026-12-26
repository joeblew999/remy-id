// Minimal Cloudflare API helpers used by CLI scripts (D1 queries/export, Worker secrets,
// custom domain deletion, Email Sending onboarding).
import { z } from "zod";
import type { DeployTarget } from "../../server/lib/setup/deploy-targets";
import { cliTarget } from "../lib/_lib";
import { arr, str } from "./cloudflare-api";
import type { CfApi, CfResult } from "./cloudflare-api";
import { recordedIds } from "./cloudflare-ids";
import type { D1DatabaseLike, D1PreparedResult, D1Row } from "./d1";
import { findDatabases, findDomains } from "./environment";

const UPLOAD_TIMEOUT_MS = 300_000;

export class CloudflareStepError extends Error {}

const enc = encodeURIComponent;
const accountPath = (api: CfApi, suffix: string) => `/accounts/${enc(api.account)}${suffix}`;
export const scriptPath = (api: CfApi, worker: string) =>
  accountPath(api, `/workers/scripts/${enc(worker)}`);

function must(res: CfResult, what: string): CfResult {
  if (!res.ok) {
    throw new CloudflareStepError(
      `${what}: Cloudflare answered HTTP ${res.status}${res.errors ? ` (${res.errors})` : ""}`,
    );
  }
  return res;
}

function list(value: unknown): Array<unknown> {
  return z.array(z.unknown()).safeParse(value).data ?? [];
}

// ── D1 ────────────────────────────────────────────────────────────────────────

export interface D1StatementResult {
  readonly results: Array<D1Row>;
  readonly success: boolean;
}

export async function d1Query(
  api: CfApi,
  databaseId: string,
  sql: string,
  params: ReadonlyArray<unknown> = [],
): Promise<Array<D1StatementResult>> {
  const result = must(
    await api.request("POST", accountPath(api, `/d1/database/${enc(databaseId)}/query`), {
      body: params.length > 0 ? { sql, params } : { sql },
      timeoutMs: UPLOAD_TIMEOUT_MS,
    }),
    "D1 query",
  ).result;
  const read = list(result).map((s) => ({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- D1 rows read by name
    results: arr(s, "results") as Array<D1Row>,
    success: typeof s === "object" && s !== null && "success" in s ? s.success !== false : true,
  }));
  if (read.some((s) => !s.success)) {
    throw new CloudflareStepError("D1 query: a statement failed");
  }
  return read;
}

export function apiD1(api: CfApi, databaseId: string | (() => Promise<string>)): D1DatabaseLike {
  let id: Promise<string> | null = null;
  async function exec<T>(query: string, values: ReadonlyArray<unknown>) {
    id ??= typeof databaseId === "string" ? Promise.resolve(databaseId) : databaseId();
    const [first] = await d1Query(api, await id, query, values);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- D1 rows typed by caller
    const result: D1PreparedResult<T> = { results: (first?.results ?? []) as Array<T> };
    return result;
  }
  return {
    prepare(query: string) {
      const bound = (values: ReadonlyArray<unknown>) => ({
        first: async <T>() => (await exec<T>(query, values)).results?.[0] ?? null,
        all: <T>() => exec<T>(query, values),
        run: () => exec(query, values),
      });
      return {
        bind: (...values: Array<unknown>) => bound(values),
        all: <T>() => exec<T>(query, []),
      };
    },
  };
}

async function databaseIdOf(api: CfApi, target: DeployTarget): Promise<string> {
  const recorded = recordedIds(target.name).database;
  if (recorded) {
    return recorded;
  }
  const found = await findDatabases(api, target);
  const id = found.items[0]?.id;
  if (!id) {
    throw new CloudflareStepError(
      `no D1 database ${target.database.name} on Cloudflare${found.error ? ` (${found.error})` : ""}`,
    );
  }
  return id;
}

export function targetApiD1(api: CfApi) {
  const target = cliTarget();
  return apiD1(api, () => databaseIdOf(api, target));
}

// ── Worker secrets & domains ──────────────────────────────────────────────────

export async function listWorkerSecrets(
  api: CfApi,
  worker: string,
): Promise<{ names: Array<string> } | { error: string }> {
  const res = await api.request("GET", `${scriptPath(api, worker)}/secrets`);
  if (!res.ok) {
    return { error: `HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}` };
  }
  return {
    names: list(res.result)
      .map((row) => str(row, "name"))
      .filter(Boolean),
  };
}

export async function putWorkerSecret(
  api: CfApi,
  worker: string,
  name: string,
  value: string,
): Promise<void> {
  must(
    await api.request("PUT", `${scriptPath(api, worker)}/secrets`, {
      body: { name, text: value, type: "secret_text" },
    }),
    `putting ${name} on the Worker`,
  );
}

export async function deleteWorkerSecret(
  api: CfApi,
  worker: string,
  name: string,
): Promise<boolean> {
  const res = await api.request("DELETE", `${scriptPath(api, worker)}/secrets/${enc(name)}`);
  if (res.status === 404) {
    return false;
  }
  must(res, `deleting ${name} from the Worker`);
  return true;
}

export async function deleteWorkerDomain(api: CfApi, domainId: string): Promise<void> {
  must(
    await api.request("DELETE", accountPath(api, `/workers/domains/${enc(domainId)}`)),
    "detaching the custom domain",
  );
}

interface VoidResult {
  readonly ok: boolean;
  readonly out: string;
  readonly err: string;
}
const voidResult = (ok: boolean, out: string, err = ""): VoidResult => ({ ok, out, err });

export function apiVoidCommands(
  api: CfApi,
  target: DeployTarget,
): (args: ReadonlyArray<string>) => Promise<VoidResult> {
  return async (args) => {
    const [noun, verb, name = ""] = args;
    try {
      if (noun === "secret" && verb === "list") {
        const listed = await listWorkerSecrets(api, target.worker);
        return "names" in listed
          ? voidResult(true, listed.names.join("\n"))
          : voidResult(false, "", listed.error);
      }
      if (noun === "secret" && verb === "delete") {
        return (await deleteWorkerSecret(api, target.worker, name))
          ? voidResult(true, "")
          : voidResult(false, "", `${name} not found`);
      }
      if (noun === "domain" && verb === "delete") {
        const domains = await findDomains(api, target);
        const domain = domains.items.find((d) => d.name === name && d.service === target.worker);
        if (!domain) {
          return voidResult(
            false,
            "",
            domains.error ?? `${name} is not attached to ${target.worker}`,
          );
        }
        await deleteWorkerDomain(api, domain.id);
        return voidResult(true, "");
      }
      return voidResult(false, "", `Unsupported Cloudflare API command: ${args.join(" ")}`);
    } catch (error) {
      return voidResult(false, "", error instanceof Error ? error.message : String(error));
    }
  };
}

// ── Email sending ─────────────────────────────────────────────────────────────

export type EmailSendingState =
  | { readonly kind: "ready"; readonly zoneId: string }
  | { readonly kind: "pending"; readonly zoneId: string }
  | { readonly kind: "absent"; readonly zoneId: string }
  | { readonly kind: "unknown"; readonly reason: string };

export async function emailSendingState(
  api: CfApi,
  zone: string,
  host: string,
): Promise<EmailSendingState> {
  const zones = await api.request("GET", "/zones", { query: { name: zone } });
  const zoneId = str(list(zones.result)[0], "id");
  if (!zones.ok || !zoneId) {
    return {
      kind: "unknown",
      reason: `the zone ${zone} is not on this Cloudflare account (HTTP ${zones.status})`,
    };
  }
  const res = await api.request("GET", `/zones/${enc(zoneId)}/email/sending/subdomains`);
  if (!res.ok || !Array.isArray(res.result)) {
    return {
      kind: "unknown",
      reason: `HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}${res.status === 403 ? " (the token needs Email Sending: Edit)" : ""}`,
    };
  }
  const row = list(res.result).find((s) => str(s, "name") === host);
  if (!row) {
    return { kind: "absent", zoneId };
  }
  const enabled = z.object({ enabled: z.boolean() }).safeParse(row).data?.enabled === true;
  return { kind: enabled ? "ready" : "pending", zoneId };
}

export async function onboardEmailSending(api: CfApi, zoneId: string, host: string): Promise<void> {
  const res = await api.request("POST", `/zones/${enc(zoneId)}/email/sending/subdomains`, {
    body: { name: host },
  });
  if (!res.ok && !/\b2040\b|already/i.test(res.errors)) {
    must(res, `onboarding ${host} for Email Sending`);
  }
}

// ── Backups ───────────────────────────────────────────────────────────────────

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export async function exportD1(
  api: CfApi,
  databaseId: string,
  options: { fetchImpl?: FetchLike; pollMs?: number; attempts?: number } = {},
): Promise<{ sql: string; filename: string }> {
  const path = accountPath(api, `/d1/database/${enc(databaseId)}/export`);
  let bookmark = "";
  for (let attempt = 0; attempt < (options.attempts ?? 120); attempt++) {
    const result = must(
      await api.request("POST", path, {
        body: bookmark
          ? { output_format: "polling", current_bookmark: bookmark }
          : { output_format: "polling" },
      }),
      "exporting D1",
    ).result;
    bookmark = str(result, "at_bookmark") || bookmark;
    const status = str(result, "status");
    if (status === "error") {
      throw new CloudflareStepError(`exporting D1: ${str(result, "error") || "it failed"}`);
    }
    const inner =
      typeof result === "object" && result !== null && "result" in result ? result.result : result;
    const url = str(inner, "signed_url") || str(result, "signed_url");
    if (status === "complete" && url) {
      const res = await (options.fetchImpl ?? fetch)(url);
      if (!res.ok) {
        throw new CloudflareStepError(`downloading the D1 export: HTTP ${res.status}`);
      }
      return { sql: await res.text(), filename: str(inner, "filename") || `${databaseId}.sql` };
    }
    await new Promise((resolve) => {
      setTimeout(resolve, options.pollMs ?? 1000);
    });
  }
  throw new CloudflareStepError("exporting D1: Cloudflare didn't finish in time; try again");
}
