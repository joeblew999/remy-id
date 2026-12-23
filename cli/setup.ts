// Unified setup & drift-check hub for remy-id:
//   bun run setup           -> shows full NodeWarden <-> Worker <-> live report + offers next fix
//   bun run doctor          -> read-only drift & readiness report (exits 1 if required items missing)
//   bun run setup secrets   -> delegates to cli/setup-secrets.ts
//   bun run setup turnstile -> delegates to cli/setup-turnstile.ts
//   bun run setup google    -> delegates to cli/setup-google.ts
//   bun run setup apple     -> delegates to cli/setup-apple.ts
//   bun run setup mcp       -> prints MCP URL, OAuth discovery URL, and connector steps
//   bun run setup smoke     -> delegates to cli/check-live.ts
// Never prints secret values — only key names, booleans, public GCP project prefix, and JWT expiry.
import {
  APPLE_JWT_WARN_DAYS,
  REMY_ID_MCP_METADATA_URL,
  REMY_ID_MCP_URL,
  REMY_ID_PRIMARY_HOST,
  REMY_ID_VAULT_FOLDER,
  decodeJwtExp,
  parseGcpProjectNumber,
} from "../src/lib/setup-spec";
import { readLine, repoRoot, say, stop, workerSecretNames } from "./_lib";

type ItemStatus = "ok" | "drifted" | "missing" | "warn";

interface AuditRow {
  label: string;
  tier: "required" | "optional";
  status: ItemStatus;
  detail: string;
  command: string | null;
}

const SCRIPT_MAP: Record<string, string> = {
  secrets: "cli/setup-secrets.ts",
  turnstile: "cli/setup-turnstile.ts",
  google: "cli/setup-google.ts",
  apple: "cli/setup-apple.ts",
  smoke: "cli/check-live.ts",
};

function hasWorkerKey(onWorker: string, key: string): boolean {
  return new RegExp(`\\b${key}\\b`).test(onWorker);
}

function pairRow(
  label: string,
  tier: "required" | "optional",
  keys: [string, string],
  onWorker: string,
  command: string,
  extraMeta?: (idVal: string, secretVal: string) => { detail?: string; warn?: string },
): AuditRow {
  const vaultHas = keys.map((k) => Boolean(process.env[k]?.trim()));
  const workerHas = keys.map((k) => hasWorkerKey(onWorker, k));
  const allVault = vaultHas.every(Boolean);
  const allWorker = workerHas.every(Boolean);
  const anyVault = vaultHas.some(Boolean);
  const anyWorker = workerHas.some(Boolean);

  if (allVault && allWorker) {
    const meta = extraMeta?.(
      process.env[keys[0]]?.trim() ?? "",
      process.env[keys[1]]?.trim() ?? "",
    );
    if (meta?.warn) {
      return { label, tier, status: "warn", detail: meta.warn, command };
    }
    return {
      label,
      tier,
      status: "ok",
      detail: meta?.detail
        ? `NodeWarden & Worker in sync · ${meta.detail}`
        : "NodeWarden & Worker in sync",
      command: null,
    };
  }

  if (allWorker && !allVault) {
    const missingVault = keys.filter((_, i) => !vaultHas[i]);
    return {
      label,
      tier,
      status: "drifted",
      detail: `On Worker, missing in NodeWarden (${REMY_ID_VAULT_FOLDER}): ${missingVault.join(", ")}`,
      command: `${command} -- --wizard`,
    };
  }

  if (anyVault && !allWorker) {
    const missingWorker = keys.filter((_, i) => !workerHas[i]);
    return {
      label,
      tier,
      status: "drifted",
      detail: `In NodeWarden, missing on Worker: ${missingWorker.join(", ")}`,
      command: `${command} -- --sync`,
    };
  }

  if (anyVault || anyWorker) {
    const missing = keys.filter((_, i) => !vaultHas[i] || !workerHas[i]);
    return {
      label,
      tier,
      status: "drifted",
      detail: `Incomplete pair: ${missing.join(", ")}`,
      command,
    };
  }

  return {
    label,
    tier,
    status: "missing",
    detail: "Not configured yet",
    command,
  };
}

function buildRows(onWorker: string): Array<AuditRow> {
  const coreSecrets: AuditRow = (() => {
    const authVault = Boolean(process.env.BETTER_AUTH_SECRET?.trim());
    const authWorker = hasWorkerKey(onWorker, "BETTER_AUTH_SECRET");
    const adminVault = Boolean(process.env.ADMIN_EMAILS?.trim());
    const adminWorker = hasWorkerKey(onWorker, "ADMIN_EMAILS");

    if (authVault && authWorker && adminVault && adminWorker) {
      return {
        label: "Core secrets (auth + admins)",
        tier: "required",
        status: "ok",
        detail: "NodeWarden & Worker in sync",
        command: null,
      };
    }
    const missing: Array<string> = [];
    if (!authVault || !authWorker) {
      missing.push("BETTER_AUTH_SECRET");
    }
    if (!adminVault || !adminWorker) {
      missing.push("ADMIN_EMAILS");
    }
    return {
      label: "Core secrets (auth + admins)",
      tier: "required",
      status: authWorker || adminWorker ? "drifted" : "missing",
      detail: `Needs sync: ${missing.join(", ")}`,
      command: "bun run setup secrets",
    };
  })();

  const turnstile = pairRow(
    "Turnstile bot check",
    "required",
    ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"],
    onWorker,
    "bun run setup turnstile",
  );

  const google = pairRow(
    "Google Sign-In",
    "optional",
    ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
    onWorker,
    "bun run setup google",
    (idVal) => {
      const project = parseGcpProjectNumber(idVal);
      return project ? { detail: `GCP project ${project}` } : {};
    },
  );

  const apple = pairRow(
    "Sign in with Apple",
    "optional",
    ["APPLE_CLIENT_ID", "APPLE_CLIENT_SECRET"],
    onWorker,
    "bun run setup apple",
    (_idVal, secretVal) => {
      const expMs = decodeJwtExp(secretVal);
      if (expMs === null) {
        return { warn: "APPLE_CLIENT_SECRET is not a valid JWT — regenerate with --wizard" };
      }
      const daysLeft = Math.floor((expMs - Date.now()) / 86_400_000);
      if (daysLeft < 0) {
        return { warn: `JWT expired ${Math.abs(daysLeft)}d ago — rotate now` };
      }
      if (daysLeft <= APPLE_JWT_WARN_DAYS) {
        return { warn: `JWT expires in ${daysLeft}d — rotate soon` };
      }
      return { detail: `JWT expires in ${daysLeft}d` };
    },
  );

  return [coreSecrets, turnstile, google, apple];
}

function badge(status: ItemStatus): string {
  if (status === "ok") {
    return "[ok]     ";
  }
  if (status === "drifted") {
    return "[drifted]";
  }
  if (status === "warn") {
    return "[warn]   ";
  }
  return "[missing]";
}

function runScript(target: string, extraArgs: Array<string>): number {
  const script = SCRIPT_MAP[target];
  if (!script) {
    stop(
      `Unknown setup target: ${target}. Use: secrets, turnstile, google, apple, mcp, smoke, status`,
    );
  }
  const proc = Bun.spawnSync(["bun", script, ...extraArgs], {
    cwd: repoRoot,
    env: process.env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return proc.exitCode ?? 1;
}

async function checkMcpLive(): Promise<AuditRow> {
  try {
    const prmRes = await fetch(REMY_ID_MCP_METADATA_URL);
    const mcpRes = await fetch(REMY_ID_MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    if (!prmRes.ok) {
      return {
        label: "MCP OAuth 2.1 endpoint",
        tier: "optional",
        status: "warn",
        detail: `Protected resource metadata returned HTTP ${prmRes.status} (deploy latest commit)`,
        command: "bun run deploy",
      };
    }
    if (
      mcpRes.status === 401 &&
      (mcpRes.headers.get("www-authenticate") ?? "").includes("resource_metadata=")
    ) {
      return {
        label: "MCP OAuth 2.1 endpoint",
        tier: "optional",
        status: "ok",
        detail: `Locked down (401 + RFC 9728 metadata) · ${REMY_ID_MCP_URL}`,
        command: null,
      };
    }
    return {
      label: "MCP OAuth 2.1 endpoint",
      tier: "optional",
      status: "warn",
      detail: `Expected 401 OAuth challenge, got HTTP ${mcpRes.status} (deploy OAuth lock-down)`,
      command: "bun run deploy",
    };
  } catch {
    return {
      label: "MCP OAuth 2.1 endpoint",
      tier: "optional",
      status: "warn",
      detail: `Could not reach ${REMY_ID_MCP_URL}`,
      command: "bun run smoke",
    };
  }
}

function printMcpGuide() {
  say("\n=== Remy ID — MCP Connector Setup ===");
  say(`MCP Server URL:       ${REMY_ID_MCP_URL}`);
  say(`OAuth Discovery URL:  ${REMY_ID_MCP_METADATA_URL}`);
  say(`Auth mode:            OAuth 2.1 (ADMIN_EMAILS only)`);
  say("");
  say("Steps:");
  say(`  1. Open https://${REMY_ID_PRIMARY_HOST}/admin/clients`);
  say("  2. Click 'Register client', check 'Staff only', and copy Client ID & Secret.");
  say("  3. In Gemini / Claude / Cursor, add a Streamable HTTP MCP connector:");
  say(`     URL: ${REMY_ID_MCP_URL}`);
  say("  4. Complete OAuth sign-in with an email in ADMIN_EMAILS.");
  say("");
}

async function checkLiveSummary() {
  const url = `https://${REMY_ID_PRIMARY_HOST}/api/rpc/setup/status`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: {} }),
    });
    if (!res.ok) {
      say(`\nwarn live status check returned HTTP ${res.status} (${url})`);
      return;
    }
    const data = (await res.json()) as {
      json?: {
        progress?: {
          requiredCompleted: number;
          requiredTotal: number;
          optionalCompleted: number;
          optionalTotal: number;
        };
      };
    };
    const p = data.json?.progress;
    if (p) {
      say(
        `\nLive (${REMY_ID_PRIMARY_HOST}): required ${p.requiredCompleted}/${p.requiredTotal} ready · optional social ${p.optionalCompleted}/${p.optionalTotal} enabled`,
      );
    }
  } catch {
    say(`\nwarn could not reach ${url}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const sub = args[0]?.toLowerCase();

  if (sub === "mcp") {
    printMcpGuide();
    const mcpRow = await checkMcpLive();
    say(`Status: ${badge(mcpRow.status)} ${mcpRow.detail}`);
    return;
  }

  if (sub && sub in SCRIPT_MAP) {
    const code = runScript(sub, args.slice(1));
    process.exit(code);
  }

  const readOnly = sub === "status" || sub === "doctor" || sub === "check";
  const onWorker = workerSecretNames();
  const rows = buildRows(onWorker);
  const mcpRow = await checkMcpLive();
  rows.push(mcpRow);
  const required = rows.filter((r) => r.tier === "required");
  const optional = rows.filter((r) => r.tier === "optional");

  say("\n=== Remy ID Setup & Drift Report ===");
  say(`Vault folder: ${REMY_ID_VAULT_FOLDER}`);
  say(`Web GUI:      https://${REMY_ID_PRIMARY_HOST}/admin/setup\n`);

  say("Required:");
  for (const row of required) {
    say(`  ${badge(row.status)} ${row.label} — ${row.detail}`);
  }
  say("\nOptional providers & integrations:");
  for (const row of optional) {
    say(`  ${badge(row.status)} ${row.label} — ${row.detail}`);
  }

  await checkLiveSummary();

  const actionable = rows.filter((r) => r.command !== null);
  const requiredBroken = required.some((r) => r.status !== "ok");

  if (actionable.length === 0) {
    say("\nAll checks clean — NodeWarden, Worker, and MCP are in sync.");
    return;
  }

  say("\nSuggested commands:");
  for (const row of actionable) {
    say(`  ${row.command}   (${row.label}: ${row.status})`);
  }

  if (readOnly) {
    process.exit(requiredBroken ? 1 : 0);
  }

  const first = actionable[0];
  const answer = readLine(
    `\nRun first suggested fix now? (${first.command}) [y/N]: `,
    false,
  ).toLowerCase();
  if (answer === "y") {
    const parts = first.command!.replace(/^bun run\s+/, "").split(/\s+/);
    if (parts[0] === "deploy") {
      const proc = Bun.spawnSync(["bun", "run", "deploy"], {
        cwd: repoRoot,
        env: process.env,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      process.exit(proc.exitCode ?? 1);
    }
    const target = parts[1];
    const extra = parts.slice(2).filter((p) => p !== "--");
    const code = runScript(target, extra);
    if (code === 0) {
      runScript("smoke", []);
    }
    process.exit(code);
  }
}

await main();
