// A small Cloudflare API client for the pieces of a target Void has no command for (the Worker,
// D1, KV, queues and the email sending subdomain on direct Cloudflare; Turnstile widgets), with the
// Shared CLOUDFLARE_API_TOKEN the target runner hands over (fnox). Tests pass a fake `fetch`.
// Secrets and the custom domain go through Void instead (`void secret delete`, `void domain delete`).
import { z } from "zod";

export const CF_API = "https://api.cloudflare.com/client/v4";

export type CfMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface CfResult {
  readonly ok: boolean;
  readonly status: number;
  readonly result: unknown;
  /** Cloudflare's error messages, joined ("" when none). */
  readonly errors: string;
  readonly totalPages: number | null;
}

export interface CfApi {
  readonly account: string;
  request(
    method: CfMethod,
    path: string,
    options?: { query?: Record<string, string | number>; body?: unknown },
  ): Promise<CfResult>;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Cloudflare's envelope: `{ success, errors, messages, result, result_info }`. */
// Some endpoints (Workers domains, Queues) send `"errors": null` rather than `[]`: nullish, or a good
// answer is thrown away (the first real remove-all on staging, 2026-12-24, read "HTTP 200" as failed).
const EnvelopeSchema = z.object({
  result: z.unknown().nullish(),
  errors: z.array(z.object({ message: z.string().nullish() })).nullish(),
  result_info: z.object({ total_pages: z.number().nullish() }).nullish(),
});

const RecordSchema = z.record(z.string(), z.unknown());

/** The client, or null when the token or account id is missing. */
export function cloudflareApi(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: FetchLike = fetch,
): CfApi | null {
  const token = env.CLOUDFLARE_API_TOKEN?.trim();
  const account = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!token || !account) {
    return null;
  }
  return {
    account,
    async request(method, path, options) {
      const url = new URL(`${CF_API}${path}`);
      for (const [key, value] of Object.entries(options?.query ?? {})) {
        url.searchParams.set(key, String(value));
      }
      const res = await fetchImpl(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(options?.body === undefined ? null : { "content-type": "application/json" }),
        },
        ...(options?.body === undefined ? null : { body: JSON.stringify(options.body) }),
        signal: AbortSignal.timeout(30_000),
      });
      const parsed = EnvelopeSchema.safeParse(await res.json().catch(() => null));
      const body = parsed.success ? parsed.data : {};
      return {
        ok: res.ok,
        status: res.status,
        result: body.result ?? null,
        errors: (body.errors ?? []).map((e) => e.message ?? "error").join("; "),
        totalPages: body.result_info?.total_pages ?? null,
      };
    },
  };
}

/** Every item of a paged list (`per_page` 100), or why it couldn't be read. */
export async function listAll(
  api: CfApi,
  path: string,
  query: Record<string, string | number> = {},
): Promise<{ items: Array<unknown> } | { error: string }> {
  const items: Array<unknown> = [];
  for (let page = 1; page <= 50; page++) {
    const res = await api.request("GET", path, { query: { ...query, per_page: 100, page } });
    if (!res.ok || !Array.isArray(res.result)) {
      return { error: `HTTP ${res.status}${res.errors ? `: ${res.errors}` : ""}` };
    }
    const rows: Array<unknown> = res.result;
    items.push(...rows);
    if (res.totalPages === null || page >= res.totalPages || rows.length === 0) {
      break;
    }
  }
  return { items };
}

/** A string field of an API object ("" when absent). */
export function str(value: unknown, key: string): string {
  const parsed = RecordSchema.safeParse(value);
  const found = parsed.success ? parsed.data[key] : undefined;
  return typeof found === "string" ? found : "";
}

/** An array field of an API object ([] when absent). */
export function arr(value: unknown, key: string): Array<unknown> {
  const parsed = RecordSchema.safeParse(value);
  const found = parsed.success ? parsed.data[key] : undefined;
  return z.array(z.unknown()).safeParse(found).data ?? [];
}

/** A Cloudflare account a token can use. */
export interface CfAccount {
  readonly id: string;
  readonly name: string;
}

const AccountsSchema = z.array(z.object({ id: z.string(), name: z.string().catch("") }));

/**
 * The accounts CLOUDFLARE_API_TOKEN can use (`GET /accounts`), for when CLOUDFLARE_ACCOUNT_ID isn't
 * set (the env store: the target runner looks it up, cli/target.ts). Never prints the token.
 */
export async function tokenAccounts(
  token: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ accounts: Array<CfAccount> } | { error: string }> {
  let res: Response;
  try {
    res = await fetchImpl(`${CF_API}/accounts?per_page=50`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    return {
      error: `Cloudflare's API is not answering (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  const parsed = EnvelopeSchema.safeParse(await res.json().catch(() => null));
  const said = parsed.success
    ? (parsed.data.errors ?? []).map((e) => e.message ?? "error").join("; ")
    : "";
  if (!res.ok) {
    return {
      error: `Cloudflare refused CLOUDFLARE_API_TOKEN (HTTP ${res.status}${said ? `: ${said}` : ""})`,
    };
  }
  const accounts = AccountsSchema.safeParse(parsed.success ? parsed.data.result : null);
  if (!accounts.success) {
    return { error: "Cloudflare's answer listing the token's accounts was not a list" };
  }
  return { accounts: accounts.data };
}

/**
 * The account to use: the one `--account` names (it must be one the token sees), else the token's
 * only one. "choose" when it sees several and none was named.
 */
export function pickAccount(
  accounts: ReadonlyArray<CfAccount>,
  named: string | null,
): { account: CfAccount } | { choose: ReadonlyArray<CfAccount> } | { error: string } {
  if (named) {
    const found = accounts.find((account) => account.id === named);
    return found
      ? { account: found }
      : {
          error: `CLOUDFLARE_API_TOKEN can't use account ${named} (it can use: ${accounts.map((a) => a.id).join(", ") || "none"})`,
        };
  }
  if (accounts.length === 1 && accounts[0]) {
    return { account: accounts[0] };
  }
  if (accounts.length === 0) {
    return {
      error:
        "CLOUDFLARE_API_TOKEN can use no Cloudflare account: give it the account permissions the setup needs (Workers, D1, KV, Queues, Turnstile, Email Sending) and run this again",
    };
  }
  return { choose: accounts };
}
