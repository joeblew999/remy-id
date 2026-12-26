// What the Setup CLI learned from Cloudflare about an instance (src/lib/instance.ts): the D1
// database and KV namespace ids each environment's names resolve to. It lives outside src/, in
// instance-state/<the default environment's address>.json, so each instance has a file of its own:
// a fork that runs another instance writes its own file and never conflicts with ours when it
// pulls. Written by the Setup CLI, never by hand (cli/cloudflare-ids.ts): before each deploy it
// looks the names up on Cloudflare and records what they resolve to, and removing an environment
// clears its entry. Commit it when it changes.
//
// Why every command needs the ids, not only a deploy: void.lock.json holds whichever target ran
// last, and Void keeps an id it recorded unless void.config.ts names one (reference/config.md,
// `cloudflare`). Without the active target's ids here, a command on one target could carry another
// target's D1 id under its own database name. A protected environment never switches: its deploy
// stops when Cloudflare's database of that name has another id than the recorded one.
//
// Pure (no file access): void.config.ts and cli/cloudflare-ids.ts read and write the file.
import { z } from "zod";
import { INSTANCE } from "./instance";
import type { Instance } from "./instance";

/** The D1 and KV ids Cloudflare gave one environment's names. */
export interface CloudflareIds {
  readonly database?: string;
  readonly kv?: string;
}

export interface InstanceState {
  /** Per environment name. */
  readonly cloudflareIds: Readonly<Record<string, CloudflareIds>>;
}

export const EMPTY_INSTANCE_STATE: InstanceState = { cloudflareIds: {} };

const IdsSchema = z
  .object({
    database: z
      .string()
      .regex(/^[0-9a-f-]{32,36}$/)
      .optional(),
    kv: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .optional(),
  })
  .strict();

const StateSchema = z.object({ cloudflareIds: z.record(z.string(), IdsSchema) }).strict();

/** The directory every instance's state file lives in, at the repo root. */
export const INSTANCE_STATE_DIR = "instance-state";

/** An instance's state file (repo-relative): named after its default environment's address. */
export function instanceStateFile(instance: Instance = INSTANCE): string {
  return `${INSTANCE_STATE_DIR}/${instance.service}.${instance.domain}.json`;
}

/** Reads a state file's text; a file that isn't one stops with the reason. */
export function parseInstanceState(text: string, where = instanceStateFile()): InstanceState {
  const parsed = StateSchema.safeParse(JSON.parse(text));
  if (!parsed.success) {
    throw new Error(
      `${where} is not Remy ID instance state (the Setup CLI writes it): ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
    );
  }
  return parsed.data;
}

/**
 * The file's whole text for this state, always in the same form: environments in the instance's
 * order, then any others by name; empty ids left out.
 */
export function renderInstanceState(state: InstanceState, instance: Instance = INSTANCE): string {
  const order = instance.environments.map((environment) => environment.name);
  const names = Object.keys(state.cloudflareIds).sort((a, b) => {
    const [ia, ib] = [order.indexOf(a), order.indexOf(b)];
    if (ia !== -1 || ib !== -1) {
      return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib);
    }
    return a.localeCompare(b);
  });
  const cloudflareIds: Record<string, CloudflareIds> = {};
  for (const name of names) {
    const ids = state.cloudflareIds[name];
    const clean = {
      ...(ids?.database ? { database: ids.database } : null),
      ...(ids?.kv ? { kv: ids.kv } : null),
    };
    if (clean.database || clean.kv) {
      cloudflareIds[name] = clean;
    }
  }
  return `${JSON.stringify({ cloudflareIds }, null, 2)}\n`;
}

/** The state with one environment's ids replaced (an empty value drops that id). */
export function withEnvironmentIds(
  state: InstanceState,
  name: string,
  ids: CloudflareIds,
): InstanceState {
  const next: Record<string, CloudflareIds> = { ...state.cloudflareIds };
  const clean: CloudflareIds = {
    ...(ids.database ? { database: ids.database } : null),
    ...(ids.kv ? { kv: ids.kv } : null),
  };
  if (clean.database || clean.kv) {
    next[name] = clean;
  } else {
    delete next[name];
  }
  return { cloudflareIds: next };
}
