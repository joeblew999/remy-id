import { describe, expect, it } from "vite-plus/test";
import {
  buildContractCommands,
  buildContractInput,
  formatContractCommandHelp,
  formatContractCommandSignature,
  matchContractCommand,
} from "../cli/contract-cli";
import { contractProcedures } from "../server/lib/admin/mcp-tools";

describe("contract-driven CLI (cli/contract-cli.ts)", () => {
  const commands = buildContractCommands();

  it("discovers every procedure in src/contract/ automatically", () => {
    for (const { path } of contractProcedures()) {
      expect(commands.has(path), `missing dotted path ${path}`).toBe(true);
      expect(commands.has(path.replaceAll(".", " ")), `missing CLI path ${path}`).toBe(true);
    }
  });

  it("matches longest command path (e.g. users staff add, apps list, setup status)", () => {
    const m1 = matchContractCommand(["users", "staff", "add", "a@example.com"], commands);
    expect(m1?.command.path).toBe("users.staff.add");
    expect(m1?.rest).toEqual(["a@example.com"]);

    const m2 = matchContractCommand(["setup", "status"], commands);
    expect(m2?.command.path).toBe("setup.status");
    expect(m2?.rest).toEqual([]);
  });

  it("coerces kebab-case flags, numbers, booleans, and single required positional IDs", () => {
    const listCmd = commands.get("clients.list");
    expect(listCmd).toBeDefined();
    const parsedList = buildContractInput(
      listCmd!,
      [],
      new Map([
        ["limit", ["25"]],
        ["client-id", ["my-app"]],
      ]),
    );
    expect(parsedList).toEqual({ ok: true, input: { limit: 25, clientId: "my-app" } });

    const deleteCmd = commands.get("clients.delete");
    expect(deleteCmd).toBeDefined();
    expect(buildContractInput(deleteCmd!, ["my-app"], new Map()).ok).toBe(false);
    const parsedDelete = buildContractInput(deleteCmd!, ["my-app"], new Map([["yes", ["true"]]]));
    expect(parsedDelete).toEqual({ ok: true, input: { clientId: "my-app" } });
  });

  it("rejects invalid inputs using the procedure's Zod schema before hitting the network", () => {
    const deleteCmd = commands.get("clients.delete");
    expect(deleteCmd).toBeDefined();
    const missing = buildContractInput(deleteCmd!, [], new Map([["yes", ["true"]]]));
    expect(missing.ok).toBe(false);
  });

  it("generates --help and signatures straight from the contract metadata and Zod schema", () => {
    const cmd = commands.get("clients.list");
    expect(cmd).toBeDefined();
    const help = formatContractCommandHelp(cmd!);
    expect(help).toContain("Usage: bun run admin -- clients list [options]");
    expect(help).toContain("--limit <integer> (default: 50)");
    expect(help).toContain("--json");

    const reg = commands.get("clients.register");
    expect(reg).toBeDefined();
    expect(formatContractCommandHelp(reg!)).toContain("--redirect-uris <array> (default: [])");
    const sig = formatContractCommandSignature(reg!);
    expect(sig).toContain("--application-type");
    expect(sig).toContain("--redirect-uris");
    expect(sig).not.toContain("--type ");
  });
});
