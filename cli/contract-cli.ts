// Contract-driven CLI generator: walks the oRPC contract (`src/contract/`) and each procedure's
// Zod v4 input schema to auto-generate CLI commands, --flag parsing/coercion, validation, and
// --help output directly from the single source of truth.
//
// Any procedure added to `src/contract/` is immediately callable via:
//   bun run admin <dotted.path or space path> [--flag value] [--help] [--json]
import { z } from "zod";
import { contractProcedures } from "../src/lib/mcp-tools";
import type { createRpcLink } from "../src/lib/rpc-client";

export type CliScalar = string | number | boolean | null;
export type CliValue = CliScalar | Array<CliScalar>;
export type CliInput = Record<string, CliValue>;
export type RpcLinkLike = ReturnType<typeof createRpcLink>;

export interface JsonSchemaProperty {
  type?: string | Array<string>;
  enum?: Array<string | number | boolean>;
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
  readonly properties: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required: ReadonlySet<string>;
  readonly validate: (
    input: CliInput,
  ) => { ok: true; data: CliInput } | { ok: false; error: string };
}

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
        required = new Set(parsed.data.required);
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

/** All procedures from `src/contract/` as CLI commands, keyed by both dotted and space paths. */
export function buildContractCommands(): ReadonlyMap<string, ContractCommand> {
  const map = new Map<string, ContractCommand>();
  for (const { path, procedure } of contractProcedures()) {
    const def = procedure["~orpc"];
    const meta = (def.meta ?? {}) as { tool?: { title?: string; description?: string } };
    const { properties, required, validate } = extractSchemaInfo(def.inputSchemas?.[0]);
    const cliPath = path.replaceAll(".", " ");
    const cmd: ContractCommand = {
      path,
      cliPath,
      title: meta.tool?.title ?? path,
      description: meta.tool?.description ?? "",
      properties,
      required,
      validate,
    };
    map.set(path, cmd);
    map.set(cliPath, cmd);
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
  const input: CliInput = {};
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

  // If a single required string field wasn't supplied as a flag, accept the first positional arg.
  if (positionals.length > 0) {
    const missingRequired = [...command.required].filter(
      (k) => input[k] === undefined && unwrapType(command.properties[k] ?? {}) === "string",
    );
    if (missingRequired.length === 1 && missingRequired[0]) {
      input[missingRequired[0]] = positionals[0];
    }
  }

  const validated = command.validate(input);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  return { ok: true, input: validated.data };
}

/** Render --help for a single contract command straight from its Zod schema and metadata. */
export function formatContractCommandHelp(command: ContractCommand): string {
  const lines: Array<string> = [
    `Usage: bun run admin -- ${command.cliPath} [options]`,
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
      const req = command.required.has(key) ? " (required)" : "";
      const desc = prop.description ? `  ${prop.description}` : "";
      lines.push(`  ${flag} <${kind}>${req}${desc}`);
    }
  }
  lines.push(
    "  --json                 Print raw JSON output",
    "  --url <origin>         Target a specific Remy ID origin",
  );
  return lines.join("\n");
}

/** Dynamically invoke a procedure on the oRPC link by dotted path and return pretty JSON. */
export async function invokeContractProcedure(
  link: RpcLinkLike,
  path: string,
  input: CliInput,
): Promise<string> {
  const result = await link.call(path.split("."), input, { context: {} });
  return JSON.stringify(result, null, 2);
}
