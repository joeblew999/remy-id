// The instance: one Remy ID installation, as its operator describes it in remy-id.instance.json at
// the repo root (plans/product.md stage 2, "settings, not our constants"). Everything about where
// it runs follows from these few settings by the naming convention (src/lib/deploy-targets.ts):
// the Worker of each environment, its address, D1, KV, queues, dataset, sender and vault folder.
// Our own Remy ID is one instance among any: its file holds our domain and environments, and no
// code names them. Another operator edits that one file (their domain, zone, environments) and
// changes no code.
//
// What the Setup CLI learns from Cloudflare (the D1 and KV ids its names resolve to) is the
// instance's state, not its settings: src/lib/instance-state.ts, kept in instance-state/.
//
// This module is the file's shape and its checks, with no file of its own: the Worker and
// void.config.ts get the checkout's file compiled in (src/lib/instance.ts), and the remy-id binary
// reads the operator's file at run time and checks it here first (cli/instance-file.ts).
import { z } from "zod";

/** The file an operator edits, at the repo root (or wherever the remy-id binary finds it). */
export const INSTANCE_FILE = "remy-id.instance.json";

/**
 * Where the Setup CLI keeps the secrets a target needs (plans/product.md stage 3, "the secrets
 * store"): `env`, environment variables plus a 0600 file per target (`.remy-id/<target>.env`
 * beside the instance file), the default; `fnox`, a fnox profile per target (fnox.toml), with
 * Sigillo picked automatically when this Mac's keychain holds its tokens and the instance names
 * one (secretsOrigin); `sigillo`, Sigillo only.
 */
export const SECRETS_STORE_KINDS = ["env", "fnox", "sigillo"] as const;
export type SecretsStoreKind = (typeof SECRETS_STORE_KINDS)[number];

/** A DNS label in lower case: letters, digits and inner hyphens. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A name Cloudflare takes for a Worker, D1 database, KV namespace and queue prefix. */
const NAME = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;
/**
 * The longest Worker name: its longest queue (`<worker>-provider-revocations`) must stay within
 * Cloudflare's 63 characters for a queue name.
 */
const WORKER_MAX = 42;

/**
 * Rate-limit namespace ids belong to the Cloudflare account: two Workers with the same id share
 * their counts (developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/). Each instance
 * takes a block of RATE_LIMIT_BLOCK ids, its environments 1,000 apart inside it
 * (src/lib/deploy-targets.ts), and every id stays below 2^31.
 */
export const RATE_LIMIT_BLOCK = 100_000;
const RATE_LIMIT_BLOCKS = 20_000;
/** At most this many environments fit one block (1,000 ids each). */
const ENVIRONMENTS_MAX = RATE_LIMIT_BLOCK / 1000 - 1;

/** 32-bit FNV-1a: a stable, dependency-free hash for picking a block (not for security). */
function fnv1a32(text: string): number {
  let hash = 0x81_1c_9d_c5;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01_00_01_93) >>> 0;
  }
  return hash;
}

/**
 * The block an instance's rate limits count in when its file names none: picked from its service
 * and domain, so two instances on one account almost never meet (1 in 20,000), never block 0 (an
 * instance that pins `rateLimitOffset: 0` keeps the plain 1001–1007), and the same every run.
 */
export function derivedRateLimitOffset(service: string, domain: string): number {
  return RATE_LIMIT_BLOCK * (1 + (fnv1a32(`${service}.${domain}`) % RATE_LIMIT_BLOCKS));
}

const hostname = z
  .string()
  .min(1)
  .max(253)
  .refine(
    (value) => value.split(".").length >= 2 && value.split(".").every((part) => LABEL.test(part)),
    "a DNS name in lower case, such as example.com",
  );

const httpsUrl = z.url().refine((value) => value.startsWith("https://"), "an https:// address");

export const InstanceEnvironmentSchema = z
  .object({
    /** The environment's name: `--target <name>` picks it. */
    name: z.string().regex(NAME, "lower-case letters, digits and inner hyphens").max(20),
    /**
     * A protected environment is never removed by a script, and never created again over data it
     * had: once its D1 and KV ids are recorded, a missing one stops the deploy. An unprotected one
     * can be created and removed (remove-all asks for its address).
     */
    protected: z.boolean(),
  })
  .strict();

export const InstanceSchema = z
  .object({
    /**
     * The service's slug: the default environment's Worker, and the prefix of every other one's
     * (`<service>-<environment>`), its D1, KV, queues, dataset and the sender's local part.
     */
    service: z.string().regex(NAME, "lower-case letters, digits and inner hyphens"),
    /** Every environment's address is `<worker>.<domain>`. */
    domain: hostname,
    /**
     * The Cloudflare zone the domain is in (the domain itself, or a parent of it): each address's
     * custom domain and email sending subdomain are made there. Defaults to the domain.
     */
    zone: hostname.optional(),
    /**
     * The environments, the default one first: it runs when `--target` is absent, and its Worker is
     * the service's own name.
     */
    environments: z.array(InstanceEnvironmentSchema).min(1).max(ENVIRONMENTS_MAX),
    /**
     * The account's workers.dev subdomain (`<worker>.<this>.workers.dev`). When set, each Worker's
     * workers.dev address is registered with Google, Apple and Turnstile next to its custom
     * domain. When absent, only the custom domain is, and the Setup CLI asks Cloudflare where it
     * needs it (`GET /accounts/{account}/workers/subdomain`).
     */
    workersDevSubdomain: z.string().regex(LABEL).optional(),
    /** A Sigillo secrets store for the Setup CLI (plans/secrets.md). Absent: no Sigillo. */
    secretsOrigin: httpsUrl.optional(),
    /**
     * The secrets store the Setup CLI reads and writes (SECRETS_STORE_KINDS); REMY_ID_VAULT
     * overrides it for one run. Absent: `env`, which needs nothing installed.
     */
    secrets: z
      .object({ store: z.enum(SECRETS_STORE_KINDS) })
      .strict()
      .optional(),
    /** The privacy policy Google's consent screen links to (`bun run setup google`). */
    privacyUrl: httpsUrl.optional(),
    /**
     * Where this instance's rate-limit namespace ids start (RATE_LIMIT_BLOCK): set it only to keep
     * ids an instance already counts in, or when two instances on one Cloudflare account happen to
     * meet. Absent: derivedRateLimitOffset(service, domain).
     */
    rateLimitOffset: z
      .number()
      .int()
      .min(0)
      .max(RATE_LIMIT_BLOCK * RATE_LIMIT_BLOCKS)
      .multipleOf(RATE_LIMIT_BLOCK, `a multiple of ${RATE_LIMIT_BLOCK}`)
      .optional(),
    /** The display name of every email's sender (`<this> <service@address>`). Defaults to the service. */
    senderName: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[^<>"\r\n]+$/, "no angle brackets, quotes or line breaks")
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.secrets?.store === "sigillo" && !value.secretsOrigin) {
      ctx.addIssue({
        code: "custom",
        path: ["secrets", "store"],
        message: "the sigillo store needs secretsOrigin, the Sigillo it reads",
      });
    }
    const zone = value.zone ?? value.domain;
    if (value.domain !== zone && !value.domain.endsWith(`.${zone}`)) {
      ctx.addIssue({
        code: "custom",
        path: ["zone"],
        message: `the zone must be ${value.domain} or a parent of it`,
      });
    }
    const names = value.environments.map((environment) => environment.name);
    for (const [index, name] of names.entries()) {
      if (names.indexOf(name) !== index) {
        ctx.addIssue({
          code: "custom",
          path: ["environments", index, "name"],
          message: `${name} is listed twice`,
        });
      }
      // The default environment runs under fnox's profile "default"; another one can't take it.
      if (index > 0 && name === "default") {
        ctx.addIssue({
          code: "custom",
          path: ["environments", index, "name"],
          message: `"default" is the default environment's fnox profile: pick another name`,
        });
      }
      const worker = index === 0 ? value.service : `${value.service}-${name}`;
      if (worker.length > WORKER_MAX) {
        ctx.addIssue({
          code: "custom",
          path: ["environments", index, "name"],
          message: `its Worker ${worker} is longer than ${WORKER_MAX} characters`,
        });
      }
    }
  });

export type InstanceEnvironment = z.infer<typeof InstanceEnvironmentSchema>;

/** An instance with its defaults filled in. */
export interface Instance {
  readonly service: string;
  readonly domain: string;
  readonly zone: string;
  readonly environments: ReadonlyArray<InstanceEnvironment>;
  readonly workersDevSubdomain: string | null;
  readonly secretsOrigin: string | null;
  readonly secretsStore: SecretsStoreKind;
  readonly privacyUrl: string | null;
  readonly senderName: string;
  /** Where its rate-limit namespace ids start (`rateLimitOffset`, else derived). */
  readonly rateLimitOffset: number;
}

/** Reads and checks an instance's settings; a mistake stops with the field it is in. */
export function parseInstance(value: unknown, where = INSTANCE_FILE): Instance {
  const parsed = InstanceSchema.safeParse(value);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  ${issue.path.join(".") || "(the file)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`${where} is not a valid Remy ID instance:\n${problems}`);
  }
  const data = parsed.data;
  return {
    service: data.service,
    domain: data.domain,
    zone: data.zone ?? data.domain,
    environments: data.environments,
    workersDevSubdomain: data.workersDevSubdomain ?? null,
    secretsOrigin: data.secretsOrigin ?? null,
    secretsStore: data.secrets?.store ?? "env",
    privacyUrl: data.privacyUrl ?? null,
    senderName: data.senderName ?? data.service,
    rateLimitOffset: data.rateLimitOffset ?? derivedRateLimitOffset(data.service, data.domain),
  };
}

/**
 * The operator's own instance, found at run time by the remy-id binary (cli/instance-file.ts) and
 * already checked, with where it was found. Set once, before any module reads the instance
 * (src/lib/instance.ts); never in the Worker or void.config.ts, which keep the compiled-in file.
 */
export interface InstanceOverride {
  readonly instance: Instance;
  /** The instance file's absolute path: its state and secrets file live beside it. */
  readonly path: string;
}

let override: InstanceOverride | null = null;

/** Sets the run-time instance: only cli/instance-file.ts, before anything reads INSTANCE. */
export function setInstanceOverride(value: InstanceOverride): void {
  override = value;
}

/** The run-time instance the binary found, if any. */
export function instanceOverride(): InstanceOverride | null {
  return override;
}
