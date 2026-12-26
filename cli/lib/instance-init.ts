// `remy-id init`: writes a starter remy-id.instance.json (server/lib/instance-schema.ts), the one file
// an operator writes before anything else, from flags or, in a terminal, questions. It needs no
// instance and no target, and reaches nothing: it only writes the file, checked with the same schema
// every command checks it with, and says what to do next.
//
//   remy-id init --domain example.com [--service remy-id] [--environments production,staging]
//                [--protected production] [--zone example.com] [--store env|fnox|sigillo]
//                [--secrets-origin <url>] [--workers-dev <subdomain>] [--privacy-url <url>]
//                [--sender-name <name>] [--out <path>] [--force]
//
// With no terminal, --domain is required (the question fails at once, naming the flag); every other
// field has a default. No Bun-only APIs at import time: tests load starterInstance.
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  INSTANCE_FILE,
  SECRETS_STORE_KINDS,
  parseInstance,
} from "../../server/lib/setup/instance-schema";
import type { Instance } from "../../server/lib/setup/instance-schema";
import { ENV_STORE_DIR } from "./env-store";
import { BINARY_NAME, interactive, unattendedProblem } from "./runtime";
import { PromptCancelledError, ask } from "./terminal";

/** What `init` was told, by flags or answers. */
export interface InitAnswers {
  readonly domain: string;
  readonly service?: string;
  readonly zone?: string;
  /** Comma-separated, the default one first. */
  readonly environments?: string;
  /** Comma-separated names that are protected, or "none"; default: the first environment. */
  readonly protected?: string;
  readonly store?: string;
  readonly secretsOrigin?: string;
  readonly workersDev?: string;
  readonly privacyUrl?: string;
  readonly senderName?: string;
}

export const INIT_DEFAULTS = {
  service: "remy-id",
  environments: "production,staging",
} as const;

function names(list: string): Array<string> {
  return list
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * The file's content for these answers, checked (a mistake throws with the fields it is in), and
 * the instance it makes.
 */
export function starterInstance(answers: InitAnswers): { json: string; instance: Instance } {
  const environments = names(answers.environments ?? INIT_DEFAULTS.environments);
  const protectedNames =
    answers.protected === undefined
      ? environments.slice(0, 1)
      : answers.protected.trim().toLowerCase() === "none"
        ? []
        : names(answers.protected);
  const unknown = protectedNames.filter((name) => !environments.includes(name));
  if (unknown.length > 0) {
    throw new Error(`--protected names ${unknown.join(", ")}, which --environments doesn't list`);
  }
  const store = answers.store?.trim().toLowerCase();
  if (store !== undefined && !(SECRETS_STORE_KINDS as ReadonlyArray<string>).includes(store)) {
    throw new Error(`--store takes ${SECRETS_STORE_KINDS.join(", ")}, not ${store}`);
  }
  const domain = answers.domain.trim().toLowerCase();
  const value = {
    service: (answers.service ?? INIT_DEFAULTS.service).trim().toLowerCase(),
    domain,
    ...(answers.zone && answers.zone.trim().toLowerCase() !== domain
      ? { zone: answers.zone.trim().toLowerCase() }
      : null),
    environments: environments.map((name) => ({
      name,
      protected: protectedNames.includes(name),
    })),
    ...(answers.workersDev
      ? { workersDevSubdomain: answers.workersDev.trim().toLowerCase() }
      : null),
    ...(answers.secretsOrigin ? { secretsOrigin: answers.secretsOrigin.trim() } : null),
    secrets: { store: store ?? "env" },
    ...(answers.privacyUrl ? { privacyUrl: answers.privacyUrl.trim() } : null),
    ...(answers.senderName ? { senderName: answers.senderName.trim() } : null),
  };
  const instance = parseInstance(value, INSTANCE_FILE);
  return { json: `${JSON.stringify(value, null, 2)}\n`, instance };
}

/** `--name value` or `--name=value`. */
function flag(args: ReadonlyArray<string>, name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === name) {
      const next = args[i + 1];
      return next !== undefined && !next.startsWith("--") ? next : "";
    }
    if (arg.startsWith(`${name}=`)) {
      return arg.slice(name.length + 1);
    }
  }
  return undefined;
}

const HELP = [
  `Usage: ${BINARY_NAME} init --domain <domain> [options]`,
  "",
  `Writes a starter ${INSTANCE_FILE} in this folder: your domain, the service's name and its`,
  "environments. Every Cloudflare name follows from them: the default environment's Worker is",
  "<service>, at <service>.<domain>; another environment's is <service>-<name>.",
  "",
  "Options:",
  "  --domain <domain>       where Remy ID answers (a Cloudflare zone on your account, or inside one)",
  `  --service <slug>        the Worker and resource prefix (default ${INIT_DEFAULTS.service})`,
  `  --environments <names>  comma-separated, the default one first (default ${INIT_DEFAULTS.environments})`,
  "  --protected <names>     never removed by a script (default: the first environment; none for none)",
  "  --zone <zone>           the Cloudflare zone, when the domain is inside a parent zone",
  "  --store <kind>          the secrets store: env (default), fnox or sigillo",
  "  --secrets-origin <url>  the Sigillo the sigillo store reads",
  "  --workers-dev <name>    the account's workers.dev subdomain (optional)",
  "  --privacy-url <url>     the privacy policy Google's consent screen links to (optional)",
  "  --sender-name <name>    the display name of every email's sender (default: the service)",
  `  --out <path>            where to write it (default ./${INSTANCE_FILE})`,
  "  --force                 replace a file that is already there",
  "",
  "In a terminal it asks for the domain, the service and the environments when they aren't given.",
  "With no terminal, --domain is required.",
].join("\n");

/** Asks in the terminal with a default; "" keeps the default. */
async function askFor(question: string, fallback?: string): Promise<string> {
  const answer = await ask(`${question}${fallback ? ` [${fallback}]` : ""}: `);
  return answer || fallback || "";
}

/** Runs `remy-id init`; returns the exit code. */
export async function initMain(args: ReadonlyArray<string>): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const out = resolve(process.cwd(), flag(args, "--out") || INSTANCE_FILE);
  if (existsSync(out) && !args.includes("--force")) {
    process.stderr.write(
      `\n${out} is already there. Edit it, or replace it with ${BINARY_NAME} init --force.\n`,
    );
    return 1;
  }
  let domain = flag(args, "--domain");
  let service = flag(args, "--service");
  let environments = flag(args, "--environments");
  try {
    if (!domain) {
      if (!interactive()) {
        process.stderr.write(
          `\n${unattendedProblem("Your domain", "--domain <domain>")}\n\n${HELP}\n`,
        );
        return 2;
      }
      process.stdout.write(`Writes ${out}. Enter keeps the value in brackets.\n`);
      domain = await askFor("     Your domain (where Remy ID answers, e.g. example.com)");
      service ??= await askFor("     The service's name", INIT_DEFAULTS.service);
      environments ??= await askFor(
        "     Environments, the default one first",
        INIT_DEFAULTS.environments,
      );
    }
  } catch (error) {
    if (error instanceof PromptCancelledError) {
      process.stderr.write("\nCancelled: nothing written.\n");
      return 1;
    }
    throw error;
  }
  let made: ReturnType<typeof starterInstance>;
  try {
    made = starterInstance({
      domain,
      ...(service ? { service } : null),
      ...(environments ? { environments } : null),
      ...optional(args),
    });
  } catch (error) {
    process.stderr.write(
      `\n${error instanceof Error ? error.message : String(error)}\nNothing written.\n`,
    );
    return 2;
  }
  writeFileSync(out, made.json);
  const instance = made.instance;
  const [first, ...others] = instance.environments;
  const trial = others[0]?.name ?? first?.name ?? "";
  // A file written elsewhere is found only when named.
  const named = flag(args, "--out") ? ` --instance ${out}` : "";
  process.stdout.write(
    [
      `ok   wrote ${out}`,
      `     ${instance.service} on ${instance.domain}: ${instance.environments
        .map(
          (e, i) =>
            `${e.name} (${i === 0 ? `${instance.service}` : `${instance.service}-${e.name}`}.${instance.domain}${e.protected ? ", protected" : ""})`,
        )
        .join(", ")}`,
      "",
      "Next:",
      `  1. A Cloudflare API token for the account that holds ${instance.zone}:`,
      "       export CLOUDFLARE_API_TOKEN=…",
      "     (and CLOUDFLARE_ACCOUNT_ID when the token can use more than one account)",
      `  2. ${BINARY_NAME} doctor --target ${trial}${named}`,
      `  3. ${BINARY_NAME} setup --target ${trial}${named}`,
      "     (deploys this release to your account, from nothing; run it again later to update)",
      instance.secretsStore === "env"
        ? `Secrets the setup makes (BETTER_AUTH_SECRET, provider keys) go to ${ENV_STORE_DIR}/<environment>.env beside this file, readable by you only. Keep that folder out of git.`
        : `Secrets go to the ${instance.secretsStore} store.`,
      "",
    ].join("\n"),
  );
  return 0;
}

/** The optional fields from their flags. */
function optional(args: ReadonlyArray<string>): Partial<InitAnswers> {
  const fields: Array<[keyof InitAnswers, string]> = [
    ["zone", "--zone"],
    ["protected", "--protected"],
    ["store", "--store"],
    ["secretsOrigin", "--secrets-origin"],
    ["workersDev", "--workers-dev"],
    ["privacyUrl", "--privacy-url"],
    ["senderName", "--sender-name"],
  ];
  const found: Record<string, string> = {};
  for (const [key, name] of fields) {
    const value = flag(args, name);
    if (value !== undefined) {
      found[key] = value;
    }
  }
  return found;
}
