// `/health?deep=1` (src/routes/health.ts; shape in src/lib/deep-health-spec.ts): checks each part
// the Worker needs, so an outside monitor can tell "the Worker answers" from "the Worker works".
//
//   database      D1 answers a read (one row of runtime_setting, a table of a few rows)
//   kv            Workers KV answers a read (a key nobody writes, so it is a miss)
//   email         the Email Sending binding and the sender are there (nothing is sent)
//   queues        the three queue producers are bound (nothing is sent)
//   signing-keys  a token signing key signs now (only the keys' times are read, never the keys)
//   release       the release the database records (self-hosted from a release) is the one running
//
// Every read is cheap and bounded: a primary key or LIMIT 1, never a count. The route limits each
// IP (HEALTH_DEEP_LIMITER). No secret and no id leaves: no D1 or KV id, no key id, no address.
import { runtimeSetting } from "@schema";
import { jwksTable } from "@auth-schema";
import { db, eq } from "void/db";
import { env } from "void/env";
import { kv } from "void/kv";
import { z } from "zod";
import { signingKeyOf } from "./key-schedule";
import { queueProducer } from "./queue-producer";
import { readStringProp } from "./setup-spec";
import { REMY_ID_COMMIT, REMY_ID_VERSION } from "./version";
import { DEEP_CHECK_TIMEOUT_MS } from "./deep-health-spec";
import type { DeepCheck, DeepCheckId, DeepHealth, DeepStatus } from "./deep-health-spec";

/** Where a self-host deploy records the release the database runs (cli/bundle.ts, the same key). */
export const INSTALLED_RELEASE_KEY = "installed_release";
/** Void's Email Sending binding and sender var (its email runtime reads them). */
const SEND_EMAIL_BINDING = "SEND_EMAIL";
const EMAIL_FROM_VAR = "__VOID_EMAIL_FROM";
/** Every queue the Worker sends to (src/queues/). */
const QUEUE_NAMES = ["notices", "sign-in-codes", "provider-revocations"] as const;
/** A KV key nobody writes: reading it proves KV answers. */
const KV_PROBE = kv.map<string>("health");

export interface DeepHealthOptions {
  /** A local dev server or a test: missing email is a warning, not a failure. */
  local: boolean;
  now?: number;
  /** The Worker env (void/env by default). */
  env?: unknown;
}

type Outcome = { status: DeepStatus; detail: string };

class CheckTimeout extends Error {
  override name = "Timeout";
}

/** Runs one check, timed; a throw or a timeout fails it, naming only the error's kind. */
async function timed(id: DeepCheckId, check: () => Promise<Outcome>): Promise<DeepCheck> {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      check(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CheckTimeout()), DEEP_CHECK_TIMEOUT_MS);
      }),
    ]);
    return { id, ...outcome, ms: Math.round(performance.now() - started) };
  } catch (error) {
    const kind = error instanceof Error ? error.name : "Error";
    return {
      id,
      status: "fail",
      detail:
        kind === "Timeout"
          ? `No answer within ${DEEP_CHECK_TIMEOUT_MS / 1000} seconds`
          : `Did not answer (${kind})`,
      ms: Math.round(performance.now() - started),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** A binding is an object (a string is a var or a secret). */
function hasBinding(workerEnv: unknown, name: string): boolean {
  const binding = z.custom<object>((value) => typeof value === "object" && value !== null);
  return z.object({ [name]: binding }).safeParse(workerEnv).success;
}

async function checkDatabase(): Promise<Outcome> {
  await db.select({ key: runtimeSetting.key }).from(runtimeSetting).limit(1);
  return { status: "ok", detail: "Answers reads" };
}

async function checkKv(): Promise<Outcome> {
  await KV_PROBE.get("probe");
  return { status: "ok", detail: "Answers reads" };
}

async function checkEmail(workerEnv: unknown, local: boolean): Promise<Outcome> {
  const binding = hasBinding(workerEnv, SEND_EMAIL_BINDING);
  const sender = readStringProp(workerEnv, EMAIL_FROM_VAR).length > 0;
  if (binding && sender) {
    return { status: "ok", detail: "Email Sending and the sender are set" };
  }
  const missing = [binding ? null : "the Email Sending binding", sender ? null : "the sender"]
    .filter(Boolean)
    .join(" and ");
  return local
    ? { status: "warn", detail: `Missing ${missing} (a local server captures email)` }
    : { status: "fail", detail: `Missing ${missing}: sign-in codes can't be sent` };
}

async function checkQueues(): Promise<Outcome> {
  const missing = QUEUE_NAMES.filter((name) => queueProducer(name) === null);
  if (missing.length === 0) {
    return { status: "ok", detail: `${QUEUE_NAMES.length} queues bound` };
  }
  // Every sender falls back to its direct path (src/lib/queue-producer.ts): slower, not broken.
  return {
    status: "warn",
    detail: `Not bound: ${missing.join(", ")} (their work runs directly instead)`,
  };
}

function toMs(raw: Date | number | null): number | null {
  if (raw === null) {
    return null;
  }
  const n = typeof raw === "number" ? raw : raw.getTime();
  return Number.isFinite(n) ? n : null;
}

async function checkSigningKeys(now: number): Promise<Outcome> {
  // A handful of rows (the key job keeps the signer, the next one and a few retired ones).
  const rows = await db
    .select({ id: jwksTable.id, createdAt: jwksTable.createdAt, expiresAt: jwksTable.expiresAt })
    .from(jwksTable)
    .limit(100);
  const times = rows.map((row) => ({
    id: row.id,
    createdAt: toMs(row.createdAt) ?? 0,
    expiresAt: toMs(row.expiresAt),
  }));
  if (signingKeyOf(times, now)) {
    return { status: "ok", detail: `A key signs now (${rows.length} kept)` };
  }
  // The first sign-in makes one, and the key job mints the next before the current one ends.
  return rows.length === 0
    ? { status: "warn", detail: "No key yet: the first sign-in or the key job makes one" }
    : { status: "fail", detail: "No key signs now: tokens can't be issued" };
}

/** The version in a recorded release (`{"version", "commit"}`), or "" when it can't be read. */
function recordedVersion(value: string): string {
  try {
    return readStringProp(JSON.parse(value), "version");
  } catch {
    return "";
  }
}

async function checkRelease(): Promise<Outcome> {
  const [row] = await db
    .select({ value: runtimeSetting.value })
    .from(runtimeSetting)
    .where(eq(runtimeSetting.key, INSTALLED_RELEASE_KEY))
    .limit(1);
  if (!row) {
    return {
      status: "ok",
      detail: `Runs ${REMY_ID_VERSION}; no release recorded (built from source)`,
    };
  }
  const recorded = recordedVersion(row.value);
  if (!recorded) {
    return {
      status: "warn",
      detail: `Runs ${REMY_ID_VERSION}; the recorded release can't be read`,
    };
  }
  return recorded === REMY_ID_VERSION
    ? { status: "ok", detail: `Runs ${REMY_ID_VERSION}, the installed release` }
    : {
        status: "warn",
        detail: `Runs ${REMY_ID_VERSION}, but the database records ${recorded}: finish the update`,
      };
}

/** Every deep check, at once; `ok` is false when any failed. */
export async function readDeepHealth(options: DeepHealthOptions): Promise<DeepHealth> {
  const now = options.now ?? Date.now();
  const workerEnv = options.env ?? env;
  const checks = await Promise.all([
    timed("database", checkDatabase),
    timed("kv", checkKv),
    timed("email", () => checkEmail(workerEnv, options.local)),
    timed("queues", checkQueues),
    timed("signing-keys", () => checkSigningKeys(now)),
    timed("release", checkRelease),
  ]);
  return {
    ok: checks.every((check) => check.status !== "fail"),
    service: "remy-id",
    version: REMY_ID_VERSION,
    commit: REMY_ID_COMMIT,
    checkedAt: new Date(now).toISOString(),
    checks,
  };
}
