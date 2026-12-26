// `bun run mcp:connect` (`remy-id mcp connect`, plans/product.md stage 8): connecting an MCP client
// needs nothing from the secrets store. remy-id-mcp is a public client, so Claude Code's add command
// carries only the client ID, and the runner hands the script no secret (`--no-vault`).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
  isClaudeCodeScope,
  mcpConnectPlan,
  serverNameProblem,
  shellLine,
} from "../cli/setup/mcp-connect";
import { deriveTarget } from "../src/lib/setup/deploy-targets";
import { REMY_ID_MCP_CLIENT_ID, remyIdSite } from "../src/lib/setup/setup-spec";

const ROOT = join(import.meta.dirname, "..");
const STAGING = remyIdSite(deriveTarget("staging"));
const PRODUCTION = remyIdSite(deriveTarget("production"));

describe("the MCP connect plan", () => {
  it("is Claude Code's add command with the client ID only: no secret, no secrets store", () => {
    const plan = mcpConnectPlan(STAGING);
    expect(plan.name).toBe(STAGING.target.worker);
    expect(plan.add).toEqual([
      "claude",
      "mcp",
      "add",
      "--transport",
      "http",
      "--client-id",
      REMY_ID_MCP_CLIENT_ID,
      "--callback-port",
      "33418",
      STAGING.target.worker,
      STAGING.mcpUrl,
    ]);
    expect(shellLine(plan.add)).toBe(STAGING.mcpClaudeCodeCommand);
    const text = JSON.stringify(plan);
    expect(text).not.toMatch(/client-secret|fnox|MCP_CLIENT_SECRET/);
    expect(Object.fromEntries(plan.facts)).toMatchObject({
      "MCP server URL": STAGING.mcpUrl,
      "Client ID": REMY_ID_MCP_CLIENT_ID,
      "Who can sign in": "staff only",
    });
  });

  it("takes a server name and Claude Code's scope, and refuses what Claude Code won't", () => {
    const plan = mcpConnectPlan(PRODUCTION, { name: "remy", scope: "user" });
    expect(plan.add).toContain("remy");
    expect(plan.add.slice(5, 7)).toEqual(["--scope", "user"]);
    expect(plan.remove).toEqual(["claude", "mcp", "remove", "--scope", "user", "remy"]);
    expect(isClaudeCodeScope("project")).toBe(true);
    expect(isClaudeCodeScope("global")).toBe(false);
    expect(serverNameProblem("remy-id_staging")).toBeNull();
    expect(serverNameProblem("has space")).toContain("--name");
    expect(shellLine(["echo", "it's"])).toBe(`echo 'it'\\''s'`);
  });
});

describe("the mcp:connect script", () => {
  it("is a script and a binary command that run without the secrets store", () => {
    const pkg = z
      .object({ scripts: z.record(z.string(), z.string()) })
      .parse(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
    expect(pkg.scripts["mcp:connect"]).toBe("bun cli/target.ts --no-vault bun cli/mcp.ts connect");
  });

  it("prints the plan as JSON without reaching Remy ID or any store", () => {
    const env = { ...process.env };
    for (const name of [
      "REMY_ID_TARGET",
      "REMY_ID_URL",
      "BETTER_AUTH_SECRET",
      "MCP_CLIENT_SECRET",
    ]) {
      delete env[name];
    }
    const done = spawnSync("bun", ["cli/mcp.ts", "connect", "--json"], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(done.status, done.stderr).toBe(0);
    const out = z
      .object({ name: z.string(), add: z.array(z.string()) })
      .parse(JSON.parse(done.stdout));
    expect(out.add).toEqual(mcpConnectPlan(PRODUCTION).add);
  });
});
