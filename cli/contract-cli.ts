// Contract-driven CLI generator: walks the oRPC contract (`server/contract/`) and each procedure's
// Zod v4 input schema to auto-generate CLI commands, --flag parsing/coercion, validation,
// --yes destructive confirmation, --all cursor pagination, and --help output directly from the
// single source of truth.
//
// Any procedure added to `server/contract/` is immediately callable via:
//   bun run admin <dotted.path or space path> [--flag value] [--help] [--json] [--all] [--yes]
import { z } from "zod";
import { procedureAccess } from "../server/lib/admin/capability-access";
import { contractProcedures } from "../server/lib/admin/mcp-tools";
import type { createRpcLink } from "../server/lib/shared/rpc-client";
import { scopeInfo } from "../server/lib/admin/scopes";
import { cliCommand } from "./lib/runtime";

export type CliScalar = string | number | boolean | null;
export type CliValue = CliScalar | Array<CliScalar>;
export type CliInput = Record<string, CliValue>;
export type RpcLinkLike = ReturnType<typeof createRpcLink>;

export interface JsonSchemaProperty {
  type?: string | Array<string>;
  enum?: Array<string | number | boolean>;
  default?: CliValue;
  description?: string;
  items?: JsonSchemaProperty;
  anyOf?: Array<JsonSchemaProperty>;
}

export interface ContractCommand {
  /** Dotted oRPC path (e.g. "clients.list", "users.staff.add"). */
  readonly path: string;
  /** Space-separated CLI path (e.g. "clients list", "users staff add"). */
  readonly cliPath: string;
  readonly title: string;
  readonly description: string;
  readonly destructive: boolean;
  readonly preset?: Readonly<CliInput>;
  readonly properties: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required: ReadonlySet<string>;
  readonly validate: (
    input: CliInput,
  ) => { ok: true; data: CliInput } | { ok: false; error: string };
}

/** Short aliases for ergonomic `bun run admin` commands mapped onto oRPC contract procedures. */
export const ADMIN_CLI_ALIASES: Readonly<
  Record<string, { readonly rpc: string; readonly preset?: Readonly<CliInput> }>
> = {
  "clients disable": { rpc: "clients.update", preset: { disabled: true } },
  "clients enable": { rpc: "clients.update", preset: { disabled: false } },
  "clients staff-only": { rpc: "clients.update", preset: { staffOnly: true } },
  "clients open": { rpc: "clients.update", preset: { staffOnly: false } },
  "clients rotate": { rpc: "clients.update", preset: { rotateSecret: true } },
  "clients first-party": { rpc: "clients.update", preset: { firstParty: true } },
  "clients not-first-party": { rpc: "clients.update", preset: { firstParty: false } },
  "clients credentials": { rpc: "clients.credentials.list" },
  "clients issue-credential": { rpc: "clients.credentials.issue" },
  "clients revoke-credential": { rpc: "clients.credentials.revoke" },
  "users revoke-sessions": { rpc: "users.revokeSessions" },
  "staff list": { rpc: "users.staff.list" },
  "staff add": { rpc: "users.staff.add" },
  "staff remove": { rpc: "users.staff.remove" },
};

function toKebab(name: string): string {
  return name.replaceAll(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

function unwrapType(prop: JsonSchemaProperty): string {
  if (typeof prop.type === "string") {
    return prop.type;
  }
  if (Array.isArray(prop.type)) {
    return prop.type.find((t) => t !== "null") ?? "string";
  }
  if (prop.anyOf) {
    for (const branch of prop.anyOf) {
      const t = unwrapType(branch);
      if (t !== "null") {
        return t;
      }
    }
  }
  return "string";
}

function coerceScalar(raw: string, prop: JsonSchemaProperty): CliScalar {
  const kind = unwrapType(prop);
  if (kind === "boolean") {
    if (raw === "true" || raw === "1" || raw === "") {
      return true;
    }
    if (raw === "false" || raw === "0") {
      return false;
    }
    return raw;
  }
  if (kind === "number" || kind === "integer") {
    const n = Number(raw);
    return Number.isNaN(n) ? raw : n;
  }
  return raw;
}

const ObjectSchemaShape = z.object({
  properties: z
    .record(
      z.string(),
      z.custom<JsonSchemaProperty>((v) => typeof v === "object" && v !== null),
    )
    .optional(),
  required: z.array(z.string()).optional(),
});

const CliInputSchema = z.record(
  z.string(),
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])),
  ]),
);

function isZodSchema(value: unknown): value is z.ZodType {
  return typeof value === "object" && value !== null && "_zod" in value;
}

function extractSchemaInfo(inputSchema: unknown): {
  properties: Record<string, JsonSchemaProperty>;
  required: Set<string>;
  validate: ContractCommand["validate"];
} {
  if (!isZodSchema(inputSchema)) {
    return {
      properties: {},
      required: new Set(),
      validate: (input) => ({ ok: true, data: input }),
    };
  }
  let properties: Record<string, JsonSchemaProperty> = {};
  let required = new Set<string>();
  try {
    const raw = z.toJSONSchema(inputSchema, { unrepresentable: "any" });
    const parsed = ObjectSchemaShape.safeParse(raw);
    if (parsed.success) {
      if (parsed.data.properties) {
        properties = parsed.data.properties;
      }
      if (parsed.data.required) {
        required = new Set(
          parsed.data.required.filter((k) => properties[k]?.default === undefined),
        );
      }
    }
  } catch {
    properties = {};
    required = new Set();
  }
  return {
    properties,
    required,
    validate: (input) => {
      const res = inputSchema.safeParse(input);
      if (!res.success) {
        const msg = res.error.issues
          .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
          .join("; ");
        return { ok: false, error: msg };
      }
      const checked = CliInputSchema.safeParse(res.data);
      return { ok: true, data: checked.success ? checked.data : input };
    },
  };
}

/** All procedures from `server/contract/` + short aliases as CLI commands. */
export function buildContractCommands(): ReadonlyMap<string, ContractCommand> {
  const map = new Map<string, ContractCommand>();
  for (const { path, procedure } of contractProcedures()) {
    const def = procedure["~orpc"];
    const meta = (def.meta ?? {}) as { tool?: { title?: string; description?: string } };
    const { properties, required, validate } = extractSchemaInfo(def.inputSchemas?.[0]);
    const access = procedureAccess(path);
    const destructive = access.scope !== null && scopeInfo(access.scope).kind === "destructive";
    const cliPath = path.replaceAll(".", " ");
    const cmd: ContractCommand = {
      path,
      cliPath,
      title: meta.tool?.title ?? path,
      description: meta.tool?.description ?? "",
      destructive,
      properties,
      required,
      validate,
    };
    map.set(path, cmd);
    map.set(cliPath, cmd);
  }
  for (const [alias, target] of Object.entries(ADMIN_CLI_ALIASES)) {
    const base = map.get(target.rpc);
    if (base) {
      map.set(alias, {
        ...base,
        cliPath: alias,
        ...(target.preset ? { preset: target.preset } : null),
      });
    }
  }
  return map;
}

/** Match a positional argv prefix to a contract command (longest match wins). */
export function matchContractCommand(
  positionals: ReadonlyArray<string>,
  commands: ReadonlyMap<string, ContractCommand>,
): { command: ContractCommand; rest: Array<string> } | null {
  for (let len = Math.min(3, positionals.length); len >= 1; len--) {
    const key = positionals.slice(0, len).join(" ");
    const found = commands.get(key);
    if (found) {
      return { command: found, rest: positionals.slice(len) };
    }
  }
  return null;
}

/** Build validated procedure input from CLI positionals + flags using the Zod schema. */
export function buildContractInput(
  command: ContractCommand,
  positionals: ReadonlyArray<string>,
  flags: ReadonlyMap<string, ReadonlyArray<string>>,
): { ok: true; input: CliInput } | { ok: false; error: string } {
  if (command.destructive && !flags.has("yes")) {
    return {
      ok: false,
      error: `${command.cliPath} is destructive. Re-run with --yes to confirm.`,
    };
  }

  const input: CliInput = { ...(command.preset ?? {}) };
  const propKeys = Object.keys(command.properties);

  // Map kebab-case and camelCase flags to schema properties.
  for (const key of propKeys) {
    const prop = command.properties[key];
    if (!prop) {
      continue;
    }
    const rawValues = flags.get(toKebab(key)) ?? flags.get(key);
    if (!rawValues || rawValues.length === 0) {
      continue;
    }
    const kind = unwrapType(prop);
    if (kind === "array") {
      input[key] = rawValues.map((v) => coerceScalar(v, prop.items ?? {}));
    } else {
      const last = rawValues.at(-1);
      if (last !== undefined) {
        input[key] = coerceScalar(last, prop);
      }
    }
  }

  // Map positional arguments to missing required string fields in declaration order.
  if (positionals.length > 0) {
    const missingRequired = [...command.required].filter(
      (k) => input[k] === undefined && unwrapType(command.properties[k] ?? {}) === "string",
    );
    for (let i = 0; i < Math.min(positionals.length, missingRequired.length); i++) {
      const key = missingRequired[i];
      const val = positionals[i];
      if (key && val !== undefined) {
        input[key] = val;
      }
    }
  }

  const validated = command.validate(input);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  return { ok: true, input: validated.data };
}

function formatDefault(value: CliValue): string {
  return Array.isArray(value) ? JSON.stringify(value) : String(value);
}

/** One-line CLI signature derived straight from the contract's Zod schema (never drifts). */
export function formatContractCommandSignature(command: ContractCommand): string {
  const parts: Array<string> = [`bun run admin -- ${command.cliPath}`];
  const presetKeys = new Set(Object.keys(command.preset ?? {}));
  const entries = Object.entries(command.properties).filter(([k]) => !presetKeys.has(k));
  const positionalStrings = [...command.required].filter(
    (k) => !presetKeys.has(k) && unwrapType(command.properties[k] ?? {}) === "string",
  );
  for (const key of positionalStrings) {
    parts.push(`<${key}>`);
  }
  const positionalSet = new Set(positionalStrings);
  for (const [key, prop] of entries) {
    if (positionalSet.has(key)) {
      continue;
    }
    const flag = `--${toKebab(key)}`;
    const kind = unwrapType(prop);
    const val = kind === "array" ? `<${unwrapType(prop.items ?? {})}>...` : `<${kind}>`;
    parts.push(command.required.has(key) ? `${flag} ${val}` : `[${flag} ${val}]`);
  }
  if ("cursor" in command.properties) {
    parts.push("[--all]");
  }
  if (command.destructive) {
    parts.push("--yes");
  }
  return cliCommand(parts.join(" "));
}

/** Render --help for a single contract command straight from its Zod schema and metadata. */
export function formatContractCommandHelp(command: ContractCommand): string {
  const lines: Array<string> = [
    cliCommand(`Usage: bun run admin -- ${command.cliPath} [options]`),
    "",
    command.title,
  ];
  if (command.description) {
    lines.push("", command.description);
  }
  const entries = Object.entries(command.properties);
  if (entries.length > 0) {
    lines.push("", "Options:");
    for (const [key, prop] of entries) {
      const flag = `--${toKebab(key)}`;
      const kind = unwrapType(prop);
      const req = command.required.has(key)
        ? " (required)"
        : prop.default !== undefined
          ? ` (default: ${formatDefault(prop.default)})`
          : "";
      const desc = prop.description ? `  ${prop.description}` : "";
      lines.push(`  ${flag} <${kind}>${req}${desc}`);
    }
  }
  if (command.destructive) {
    lines.push("  --yes                  Confirm destructive action (required)");
  }
  if ("cursor" in command.properties) {
    lines.push("  --all                  Follow nextCursor and return every page");
  }
  lines.push(
    "  --json                 Print raw JSON output",
    "  --url <origin>         Target a specific Remy ID origin",
  );
  return lines.join("\n");
}

const PageShape = z.object({
  items: z.array(z.unknown()),
  nextCursor: z.string().nullable(),
});

export type ProcedureOutput = object | CliScalar;
export type ProcedureCaller = (path: Array<string>, input: CliInput) => Promise<ProcedureOutput>;

/** Invoke a procedure on any oRPC link/caller, following `nextCursor` when `all` is true. */
export async function invokeContractProcedure(
  call: ProcedureCaller,
  path: string,
  input: CliInput,
  options: { all?: boolean } = {},
): Promise<string> {
  const segments = path.split(".");
  const first = await call(segments, input);
  if (!options.all) {
    return JSON.stringify(first, null, 2);
  }
  const firstPage = PageShape.safeParse(first);
  if (!firstPage.success || firstPage.data.nextCursor === null) {
    return JSON.stringify(first, null, 2);
  }
  const collected = [...firstPage.data.items];
  let cursor: string | null = firstPage.data.nextCursor;
  let lastRaw: unknown = first;
  while (cursor !== null) {
    lastRaw = await call(segments, { ...input, cursor });
    const page = PageShape.safeParse(lastRaw);
    if (!page.success) {
      break;
    }
    collected.push(...page.data.items);
    cursor = page.data.nextCursor;
  }
  const merged =
    typeof lastRaw === "object" && lastRaw !== null
      ? { ...lastRaw, items: collected, nextCursor: null }
      : { items: collected, nextCursor: null };
  return JSON.stringify(merged, null, 2);
}

/** Convenience wrapper around an oRPC `RPCLink`. */
export function linkCaller(link: RpcLinkLike): ProcedureCaller {
  return async (path, input) => {
    const out: unknown = await link.call(path, input, { context: {} });
    return typeof out === "object" && out !== null ? out : String(out);
  };
}
