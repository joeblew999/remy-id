// The Setup CLI, on the target the runner picked (production, or `-- --target staging`); the
// remy-id binary runs it as `remy-id setup …` and `remy-id doctor` (cli/remy-id.ts):
//   bun run setup           -> its help (`-- --help` too; the text is in cli/remy-id-commands.ts)
//   bun run setup -- --target <name> [--admin <emails>] [--with <steps> | --without <steps>]
//                           -> the walk: takes the target from nothing to fully set up, pausing only
//                              where a person must act (cli/setup-walk.ts; done steps are skipped).
//                              Only on a named target: without --target a terminal asks for the
//                              target's name, and a run with no terminal stops (walkGate).
//   bun run doctor          -> read-only drift & readiness report (exits 1 if required items missing)
//   bun run setup email     -> the email sending subdomain ready (`void email setup` in a terminal)
//   bun run setup deploy    -> deploy (= bun run deploy: ids by name, the gate, void deploy, smoke)
//   bun run setup email-otp -> turns 6-digit email codes back on (oRPC setup.restore, signed CLI)
//   bun run setup docs-try  -> registers the public client /docs/try signs in with (setup.restore:
//                              the Worker does it itself; src/lib/docs-try.ts)
//   bun run setup secrets   -> delegates to cli/setup-secrets.ts (-- --sync re-pushes NodeWarden's values)
//   bun run setup turnstile -> delegates to cli/setup-turnstile.ts
//   bun run setup google    -> delegates to cli/setup-google.ts
//   bun run setup apple     -> delegates to cli/setup-apple.ts
//   bun run setup mcp       -> registers/repairs the staff-only MCP client (public: no secret), prints connect steps
//   bun run setup cli       -> registers/repairs the command-line client `bun run admin login` signs in with
//                              (oRPC setup.restore; cli/setup-cli.ts)
//   bun run setup access    -> delegates to cli/setup-access.ts: Cloudflare Access in front of Admin
//                              and the staff procedures (one-time PIN for staff, a service token for
//                              the CLIs; plans/admin-access.md)
//   bun run setup alerts -- --webhook <url>
//                           -> delegates to cli/setup-alerts.ts: the alert webhook, a second channel
//                              for the health job's alerts (URL and signing secret, a signed test)
//   bun run setup app …     -> delegates to cli/setup-app.ts: the "add app" item, one Remy app at a
//                              time (list, check, add, update, remove; oRPC apps.*)
//   bun run setup <item> -- --remove [--yes] [--keep-vault] [--keep-provider]
//                           -> undo one item (email-otp, secrets, turnstile, google, apple, mcp, cli,
//                              access, docs-try, alerts) so it
//                              can be set up again. email-otp: the Worker turns codes off. secrets:
//                              typed host confirmation; the Worker refuses every request until
//                              `bun run setup secrets -- --sync` (with --keep-vault) or
//                              `bun run setup secrets`. The rest re-run their wizard
//                              from a clean slate: also deletes the Google OAuth client (walked in the
//                              console, then confirmed with Google), the Apple Services ID and key, or
//                              the Turnstile widget. --keep-provider (--keep-google, --keep-apple) leaves
//                              those alone; --yes skips only the typed confirmation.
//   bun run setup deploy -- --remove [--keep-data] [--yes]
//   bun run setup email -- --remove [--yes]
//                           -> the two environment items (not a protected one): the Worker, domain,
//                              queues, KV and D1; the email sending subdomain (cli/remove-all.ts)
//   bun run setup -- --remove-all [--yes] [--keep-data]
//                           -> every item's remove, newest first, then a nothing-left check. Refuses
//                              a protected environment (remy-id.instance.json); --yes skips only the
//                              typed confirmation of its address.
//   bun run setup smoke     -> delegates to cli/check-live.ts
//   bun run setup selftest  -> delegates to cli/setup-selftest.ts (= bun run setup:selftest): removes
//                              each item, sees it missing, sets it up again, sees it ready
// Never prints secret values — only key names, booleans, the public GCP project prefix and the Apple
// key's public thumbprint.
import { z } from "zod";
import { appleSetupFacts, appleSetupHealth, shortThumbprint } from "../src/lib/apple-setup";
import {
  ALERT_WEBHOOK_NAMES,
  alertWebhookHost,
  alertWebhookUrlProblem,
} from "../src/lib/alert-webhook-spec";
import {
  parseGcpProjectNumber,
  providerRedirectUris,
  providerSecretNames,
} from "../src/lib/setup-spec";
import {
  EMAIL_OTP_DETAIL,
  SETUP_ITEMS,
  SETUP_STATUSES,
  SETUP_STATUS_LABEL,
  SETUP_TIERS,
  SETUP_TIER_TITLE,
  orderChecks,
  pickNextAction,
  setupCheck,
  setupItem,
  tierCounts,
} from "../src/lib/setup-checklist";
import type { SetupCheck, SetupItemId, SetupStatusWord } from "../src/lib/setup-checklist";
import {
  classifyGoogleAuthorize,
  fetchLiveGoogleAuthorizeUrl,
  googleProbeWarning,
  googleSecretWarning,
  probeGoogleClientSecret,
} from "../src/lib/setup-providers";
import { DOCS_TRY_CLIENT_ID, DOCS_TRY_DETAIL, MCP_CLIENT_DETAIL } from "../src/lib/setup-spec";
import type { GoogleProbeResult } from "../src/lib/setup-providers";
import { ACCESS_VAULT_NAMES, ACCESS_WORKER_NAMES } from "../src/lib/admin-access";
import { createRpcClient } from "../src/lib/rpc-client";
import { rpcErrorMessage } from "../src/lib/rpc-errors";
import {
  accessHeaders,
  adminAuth,
  cliSite,
  cliVault,
  readLine,
  remyIdOrigin,
  repoRoot,
  say,
  stop,
  targetCmd,
  targetRpc,
  tryWorkerSecretNames,
  walkCmd,
} from "./_lib";
import { accessCloudReport, findAccessPieces } from "./admin-access";
import { answerHelpOrVersion, isWalk, walkGate } from "./remy-id-commands";
import { interactive, scriptCommand } from "./runtime";
import type { CliScript } from "./runtime";
import { TARGET_NAMED_ENV } from "./target-args";
import { cloudflareApi } from "./cloudflare-api";
import { CORE_SYNC_COMMAND } from "./core-secrets";
import { runDeploy } from "./deploy";
import { removeDeploymentItem, removeEmailItem, runRemoveAll } from "./remove-all";
import { setupCli } from "./setup-cli";
import { remyIdStaffEmails } from "./staff-emails";
import { restoreServerItem, setupEmailOtp } from "./setup-email-otp";
import { removeItem, setupMcp } from "./setup-remove";
import { ensureEmailSending, runWalk, walkFlags } from "./setup-walk";
import { liveTurnstileSiteKey, probeTurnstileSecret, shortSiteKey } from "./turnstile";
import { readTurnstileWidget, storedTurnstileKeys } from "./turnstile-widget";
import type { TurnstileKeys } from "./turnstile-widget";
import { workerProblem, workerState } from "./worker-state";

// Rows, order, labels, status words and commands come from src/lib/setup-checklist.ts — the same
// module the Worker uses for /admin/setup and the setup_status MCP tool. This file only supplies
// what the CLI can observe: NodeWarden values, Worker secret names, and live HTTP probes.

const SCRIPT_MAP: Readonly<Record<string, CliScript>> = {
  secrets: "setup-secrets",
  turnstile: "setup-turnstile",
  access: "setup-access",
  alerts: "setup-alerts",
  google: "setup-google",
  apple: "setup-apple",
  app: "setup-app",
  smoke: "check-live",
  selftest: "setup-selftest",
  // Puts removed values back into the env store or Sigillo (`bun run secrets:restore`).
  "restore-secrets": "secrets-restore",
};

function hasWorkerKey(onWorker: string, key: string): boolean {
  return new RegExp(`\\b${key}\\b`).test(onWorker);
}

function pairRow(
  id: SetupItemId,
  keys: ReadonlyArray<string>,
  onWorker: string,
  extraMeta?: (values: ReadonlyArray<string>) => { detail?: string; warn?: string },
): SetupCheck {
  const command = setupItem(id).command ?? "";
  const vaultHas = keys.map((k) => Boolean(process.env[k]?.trim()));
  const workerHas = keys.map((k) => hasWorkerKey(onWorker, k));
  const allVault = vaultHas.every(Boolean);
  const allWorker = workerHas.every(Boolean);
  const anyVault = vaultHas.some(Boolean);
  const anyWorker = workerHas.some(Boolean);

  if (allVault && allWorker) {
    const meta = extraMeta?.(keys.map((key) => process.env[key]?.trim() ?? ""));
    if (meta?.warn) {
      return setupCheck(id, "warn", meta.warn, `${command} -- --wizard`);
    }
    return setupCheck(
      id,
      "ok",
      meta?.detail
        ? `${cliVault().name} & Worker in sync · ${meta.detail}`
        : `${cliVault().name} & Worker in sync`,
    );
  }

  if (allWorker && !allVault) {
    const missingVault = keys.filter((_, i) => !vaultHas[i]);
    return setupCheck(
      id,
      "drifted",
      `On Worker, missing in ${cliVault().place}: ${missingVault.join(", ")}`,
      `${command} -- --wizard`,
    );
  }

  if (anyVault && !allWorker) {
    const missingWorker = keys.filter((_, i) => !workerHas[i]);
    return setupCheck(
      id,
      "drifted",
      `In ${cliVault().name}, missing on Worker: ${missingWorker.join(", ")}`,
      `${command} -- --sync`,
    );
  }

  if (anyVault || anyWorker) {
    const missing = keys.filter((_, i) => !vaultHas[i] || !workerHas[i]);
    return setupCheck(id, "drifted", `Incomplete pair: ${missing.join(", ")}`);
  }

  return setupCheck(id, "missing", "Not configured yet");
}

/** Without BETTER_AUTH_SECRET the live Worker refuses every request (Void fails closed). */
const WORKER_DOWN = "the live Worker refuses every request until core secrets are restored";

/** Email codes: a D1 switch only the live Worker knows (setup.status), not a Worker secret. */
function emailOtpRow(live: LiveStatus | null, workerDown: boolean): SetupCheck {
  if (live?.emailOtpEnabled === undefined) {
    // Unknown: say why, but leave the next action to whatever broke the live Worker.
    return setupCheck(
      "email-otp",
      "warn",
      workerDown ? `Unknown: ${WORKER_DOWN}` : "Unknown: could not read the live Worker",
      null,
    );
  }
  return live.emailOtpEnabled
    ? setupCheck("email-otp", "ok", EMAIL_OTP_DETAIL.on)
    : setupCheck("email-otp", "missing", EMAIL_OTP_DETAIL.off);
}

const TURNSTILE_KEYS = ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"] as const;

/**
 * Turnstile's row: its keys are read back from Cloudflare (cli/turnstile-widget.ts), so the row
 * compares the target's widget with the Worker's secret names. A pair the store still holds is
 * tolerated (it finds a widget set up by hand, and is compared when Cloudflare can't be asked).
 * Also the keys, for the live probe.
 */
async function turnstileRow(
  onWorker: string,
): Promise<{ row: SetupCheck; keys: TurnstileKeys | null }> {
  const command = setupItem("turnstile").command ?? "";
  const name = cliSite().clientName;
  const missingOnWorker = TURNSTILE_KEYS.filter((key) => !hasWorkerKey(onWorker, key));
  const anyWorker = missingOnWorker.length < TURNSTILE_KEYS.length;
  const stored = storedTurnstileKeys(process.env);
  const api = cloudflareApi();
  const read = api
    ? await readTurnstileWidget(api, name, stored?.sitekey)
    : { kind: "unknown" as const, reason: "no CLOUDFLARE_API_TOKEN", refused: false };
  if (read.kind === "unknown") {
    const asked = `Cloudflare not asked (${read.reason})`;
    if (stored) {
      const row = pairRow("turnstile", TURNSTILE_KEYS, onWorker);
      return { row: { ...row, detail: `${row.detail} · ${asked}` }, keys: stored };
    }
    return {
      row: setupCheck(
        "turnstile",
        missingOnWorker.length === 0 ? "warn" : anyWorker ? "drifted" : "missing",
        missingOnWorker.length === 0 ? `${asked}; both keys are on the Worker` : asked,
        command,
      ),
      keys: null,
    };
  }
  if (read.kind === "absent") {
    return {
      row: anyWorker
        ? setupCheck(
            "turnstile",
            "drifted",
            `On the Worker, but Cloudflare has no "${name}" widget (deleted?): every email code request fails`,
            `${command} -- --wizard`,
          )
        : setupCheck("turnstile", "missing", "Not configured yet"),
      keys: null,
    };
  }
  const widget =
    read.via === "name"
      ? `Cloudflare widget "${name}"`
      : `Cloudflare widget "${read.name}" (${cliVault().name}'s site key)`;
  const older =
    stored && (stored.sitekey !== read.sitekey || stored.secret !== read.secret)
      ? ` · ${cliVault().name} holds an older pair (ignored)`
      : "";
  return {
    row:
      missingOnWorker.length === 0
        ? setupCheck("turnstile", "ok", `${widget} & Worker in sync${older}`)
        : setupCheck(
            "turnstile",
            anyWorker ? "drifted" : "missing",
            `${widget}; missing on the Worker: ${missingOnWorker.join(", ")}${older}`,
            `${command} -- --sync`,
          ),
    keys: read,
  };
}

/** The command-line client's row: the live Worker's own, plus this computer's sign-in. */
function cliRow(live: LiveStatus | null, workerDown: boolean): SetupCheck {
  const row = live?.rows?.get("cli");
  if (!row) {
    return setupCheck(
      "cli",
      "warn",
      workerDown ? `Unknown: ${WORKER_DOWN}` : "Unknown: could not read the live Worker",
      null,
    );
  }
  const auth = adminAuth();
  const here =
    auth.kind === "person"
      ? `this computer is signed in as ${auth.email || "a person"}`
      : "this computer is not signed in";
  return setupCheck(
    "cli",
    row.status,
    row.status === "ok" ? `${row.detail} · ${here}` : row.detail,
    row.command ?? undefined,
  );
}

function buildRows(
  onWorker: string,
  live: LiveStatus | null,
  turnstile: SetupCheck,
): Array<SetupCheck> {
  const authWorker = hasWorkerKey(onWorker, "BETTER_AUTH_SECRET");
  const coreSecrets: SetupCheck = (() => {
    const authVault = Boolean(process.env.BETTER_AUTH_SECRET?.trim());
    const adminVault = Boolean(process.env.ADMIN_EMAILS?.trim());
    const adminWorker = hasWorkerKey(onWorker, "ADMIN_EMAILS");

    if (authVault && authWorker && adminVault && adminWorker) {
      return setupCheck("core-secrets", "ok", `${cliVault().name} & Worker in sync`);
    }
    // In NodeWarden but not on the Worker (e.g. after `-- --remove --keep-vault`): sync them back.
    const vaultOnly = [
      authVault && !authWorker ? "BETTER_AUTH_SECRET" : null,
      adminVault && !adminWorker ? "ADMIN_EMAILS" : null,
    ].filter((name): name is string => name !== null);
    if (vaultOnly.length > 0 && (authVault || authWorker) && (adminVault || adminWorker)) {
      return setupCheck(
        "core-secrets",
        authWorker || adminWorker ? "drifted" : "missing",
        `In ${cliVault().name}, missing on Worker: ${vaultOnly.join(", ")}${authWorker ? "" : ` (${WORKER_DOWN})`}`,
        CORE_SYNC_COMMAND,
      );
    }
    const missing: Array<string> = [];
    if (!authVault || !authWorker) {
      missing.push("BETTER_AUTH_SECRET");
    }
    if (!adminVault || !adminWorker) {
      missing.push("ADMIN_EMAILS");
    }
    return setupCheck(
      "core-secrets",
      authWorker || adminWorker ? "drifted" : "missing",
      `Needs sync: ${missing.join(", ")}${authWorker ? "" : ` (${WORKER_DOWN})`}`,
    );
  })();

  const google = pairRow(
    "google",
    ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
    onWorker,
    ([idVal = ""]) => {
      const project = parseGcpProjectNumber(idVal);
      return project ? { detail: `GCP project ${project}` } : {};
    },
  );

  // Services ID, Team ID, Key ID and key; the probe and key comparison come in withAppleProbe.
  const apple = pairRow("apple", providerSecretNames("apple"), onWorker);

  // The alert webhook: its URL (whose host is shown) and signing secret.
  const alerts = pairRow("alerts", ALERT_WEBHOOK_NAMES, onWorker, ([url = ""]) => {
    const problem = alertWebhookUrlProblem(url);
    return problem ? { warn: problem } : { detail: `alerts to ${alertWebhookHost(url)}` };
  });

  return [
    emailOtpRow(live, !authWorker),
    coreSecrets,
    turnstile,
    google,
    apple,
    cliRow(live, !authWorker),
    alerts,
  ];
}

function badge(status: SetupStatusWord): string {
  return `[${SETUP_STATUS_LABEL[status].toLowerCase()}]`.padEnd(9);
}

function runScript(target: string, extraArgs: Array<string>): number {
  const script = SCRIPT_MAP[target];
  if (!script) {
    stop(
      `Unknown setup target: ${target}. Use: email-otp, secrets, turnstile, google, apple, mcp, cli, access, docs-try, alerts, smoke, selftest, status`,
    );
  }
  const proc = Bun.spawnSync(scriptCommand(script, extraArgs), {
    cwd: repoRoot,
    env: process.env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return proc.exitCode ?? 1;
}

interface LiveStatus {
  progress?: {
    requiredCompleted: number;
    requiredTotal: number;
    optionalCompleted: number;
    optionalTotal: number;
  };
  mcp?: { clientRegistered?: boolean; clientState?: string };
  /** Whether 6-digit email codes are on (an admin can turn them off). */
  emailOtpEnabled?: boolean;
  /** The Apple card's hint ("key a1B2c3D4e5F6… · 1 app"): which key the live Worker holds. */
  appleHint?: string;
  /** The live checklist's rows the Worker alone can see (its D1), by id. */
  rows?: ReadonlyMap<string, { status: SetupStatusWord; detail: string; command: string | null }>;
}

const LiveRowsSchema = z.object({
  readiness: z.array(
    z.object({
      id: z.string(),
      status: z.enum(SETUP_STATUSES),
      detail: z.string(),
      command: z.string().nullable().optional(),
    }),
  ),
});

/** The live checklist rows in a setup.status answer, by id (older deploys lack some). */
function liveRowsOf(json: unknown): LiveStatus["rows"] {
  const parsed = LiveRowsSchema.safeParse(json);
  return parsed.success
    ? new Map(
        parsed.data.readiness.map((row) => [
          row.id,
          { status: row.status, detail: row.detail, command: row.command ?? null },
        ]),
      )
    : undefined;
}

const LiveProvidersSchema = z.object({
  providers: z.array(z.object({ id: z.string(), hint: z.string().nullable().optional() })),
});

/** The Apple card's hint in a setup.status answer, if any. */
function appleHintOf(json: unknown): string | undefined {
  const parsed = LiveProvidersSchema.safeParse(json);
  return parsed.success
    ? (parsed.data.providers.find((provider) => provider.id === "apple")?.hint ?? undefined)
    : undefined;
}

function num(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

/** The parts of `setup.status` the CLI reads, checked at runtime (older deploys lack some). */
function parseLiveStatus(json: unknown): LiveStatus | null {
  if (typeof json !== "object" || json === null) {
    return null;
  }
  const progress = "progress" in json ? json.progress : null;
  const mcp = "mcp" in json ? json.mcp : null;
  const emailOtp = "emailOtpEnabled" in json ? json.emailOtpEnabled : null;
  return {
    emailOtpEnabled: typeof emailOtp === "boolean" ? emailOtp : undefined,
    appleHint: appleHintOf(json),
    rows: liveRowsOf(json),
    progress:
      typeof progress === "object" && progress !== null
        ? {
            requiredCompleted: num(
              "requiredCompleted" in progress ? progress.requiredCompleted : 0,
            ),
            requiredTotal: num("requiredTotal" in progress ? progress.requiredTotal : 0),
            optionalCompleted: num(
              "optionalCompleted" in progress ? progress.optionalCompleted : 0,
            ),
            optionalTotal: num("optionalTotal" in progress ? progress.optionalTotal : 0),
          }
        : undefined,
    mcp:
      typeof mcp === "object" && mcp !== null && "clientRegistered" in mcp
        ? {
            clientRegistered: mcp.clientRegistered === true,
            clientState:
              "clientState" in mcp && typeof mcp.clientState === "string"
                ? mcp.clientState
                : undefined,
          }
        : undefined,
  };
}

/**
 * The deployed Worker's own view: oRPC `setup.status` through the typed client (the same
 * procedure as /admin/setup; anonymous, so the short view). REMY_ID_URL, else the target. Null if
 * unreachable.
 */
async function fetchLiveStatus(): Promise<LiveStatus | null> {
  const origin = remyIdOrigin();
  try {
    // Behind Cloudflare Access, /api/rpc/setup needs the target's service token (cli/_lib.ts).
    const status: unknown = await targetRpc(origin).setup.status({});
    return parseLiveStatus(status);
  } catch (error) {
    say(`\nwarn live status check failed (${origin}): ${rpcErrorMessage(error)}`);
    return null;
  }
}

/**
 * Asks the LIVE Worker for the Google authorize URL it really sends users to, then asks Google
 * whether it accepts it (same classifier the Worker uses for /admin/setup). Null if not checkable.
 */
async function probeLiveGoogle(): Promise<GoogleProbeResult | null> {
  const url = await fetchLiveGoogleAuthorizeUrl(remyIdOrigin());
  if (!url) {
    return null;
  }
  try {
    const page = await fetch(url, { redirect: "follow" });
    return classifyGoogleAuthorize(await page.text());
  } catch {
    return null;
  }
}

/**
 * Folds Apple into its row: NodeWarden's values asked of Apple (Services ID and return URL, a
 * client secret minted from the key, each bundle ID), and the key the live Worker holds compared
 * with NodeWarden's by thumbprint (Worker secrets can't be read back).
 */
async function withAppleProbe(
  rows: Array<SetupCheck>,
  live: LiveStatus | null,
): Promise<Array<SetupCheck>> {
  const row = rows.find((r) => r.id === "apple");
  if (!row || row.status === "missing") {
    return rows;
  }
  const facts = await appleSetupFacts(process.env);
  if (!facts.settings) {
    return rows;
  }
  const health = await appleSetupHealth(facts, {
    redirectUri: providerRedirectUris("apple", cliSite())[0],
    probe: true,
  });
  const liveKey = /key (\S+)/.exec(live?.appleHint ?? "")?.[1] ?? null;
  const vaultKey = facts.thumbprint ? shortThumbprint(facts.thumbprint) : null;
  const otherKey =
    liveKey && vaultKey && liveKey !== vaultKey
      ? `The live Worker holds key ${liveKey}, ${cliVault().name} has ${vaultKey}.`
      : null;
  const warning = health.warning ?? otherKey;
  const command = setupItem("apple").command ?? "";
  if (warning) {
    const extra = row.status === "ok" ? "" : ` Also: ${row.detail}`;
    return rows.map((r) =>
      r === row
        ? setupCheck(
            "apple",
            "warn",
            `Live: ${warning}${extra}`,
            `${command} -- ${otherKey && !health.warning ? "--sync" : "--wizard"}`,
          )
        : r,
    );
  }
  const detail = [health.detail, liveKey === vaultKey ? "same key on the live Worker" : null]
    .filter(Boolean)
    .join(" · ");
  return row.status === "ok" && detail
    ? rows.map((r) => (r === row ? { ...r, detail: `${r.detail} · ${detail}` } : r))
    : rows;
}

/** Folds the live Google probe into the Google row: keys present but rejected by Google → warn. */
async function withGoogleProbe(rows: Array<SetupCheck>): Promise<Array<SetupCheck>> {
  const row = rows.find((r) => r.id === "google");
  if (!row || row.status === "missing") {
    return rows;
  }
  const result = await probeLiveGoogle();
  // NodeWarden's copy of the secret (fnox): wrong secret = sign-in dies after the account chooser.
  const vaultId = process.env.GOOGLE_CLIENT_ID?.trim();
  const vaultSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const secret =
    vaultId && vaultSecret
      ? await probeGoogleClientSecret(
          vaultId,
          vaultSecret,
          providerRedirectUris("google", cliSite())[0],
        )
      : null;
  const warning =
    (result ? googleProbeWarning(result) : null) ?? (secret ? googleSecretWarning(secret) : null);
  if (!warning) {
    const accepted = [
      result === "accepted" ? "Google accepts redirect" : null,
      secret === "valid" ? "secret" : null,
    ].filter(Boolean);
    return accepted.length > 0 && row.status === "ok"
      ? rows.map((r) => (r === row ? { ...r, detail: `${r.detail} · ${accepted.join(" + ")}` } : r))
      : rows;
  }
  const extra = row.status === "ok" ? "" : ` Also: ${row.detail}`;
  return rows.map((r) =>
    r === row
      ? setupCheck(
          "google",
          "warn",
          `Live: ${warning}${extra}`,
          `${setupItem("google").command} -- --wizard`,
        )
      : r,
  );
}

/**
 * Folds live Turnstile checks into its row: keys being set is not enough. A deleted widget's keys
 * still look "in sync", but then every email code request fails. Checks the site key the live
 * /sign-in renders against the widget's, and asks Cloudflare whether the widget's secret verifies.
 */
async function withTurnstileProbe(
  rows: Array<SetupCheck>,
  keys: TurnstileKeys | null,
): Promise<Array<SetupCheck>> {
  const row = rows.find((r) => r.id === "turnstile");
  const siteKey = keys?.sitekey;
  const secret = keys?.secret;
  if (!row || row.status !== "ok" || !siteKey || !secret) {
    return rows;
  }
  const [live, verdict] = await Promise.all([
    liveTurnstileSiteKey(remyIdOrigin()),
    probeTurnstileSecret(secret),
  ]);
  const command = setupItem("turnstile").command ?? "";
  const replacement =
    verdict === "invalid"
      ? setupCheck(
          "turnstile",
          "warn",
          "Cloudflare rejects the Turnstile secret (widget deleted?): every email code request fails",
          `${command} -- --wizard`,
        )
      : typeof live === "string" && live !== siteKey
        ? setupCheck(
            "turnstile",
            "drifted",
            `Live /sign-in renders site key ${shortSiteKey(live)}, the widget's is ${shortSiteKey(siteKey)}`,
            `${command} -- --sync`,
          )
        : null;
  if (replacement) {
    return rows.map((r) => (r === row ? replacement : r));
  }
  const proven = [
    live === siteKey ? "live /sign-in renders it" : null,
    verdict === "valid" ? "Cloudflare accepts secret" : null,
  ].filter(Boolean);
  return proven.length > 0
    ? rows.map((r) => (r === row ? { ...r, detail: `${r.detail} · ${proven.join(" + ")}` } : r))
    : rows;
}

/** The /docs/try page's public client: only the live Worker sees it (its D1), so its row as is. */
function docsTryRow(live: LiveStatus | null, workerDown: boolean): SetupCheck {
  const row = live?.rows?.get("docs-try");
  if (!row) {
    return setupCheck(
      "docs-try",
      "warn",
      workerDown
        ? `Unknown: ${WORKER_DOWN}`
        : live?.rows
          ? "The live Worker predates the try-it page: deploy, then run the doctor again"
          : "Unknown: could not read the live Worker",
      workerDown || !live?.rows ? null : "bun run deploy",
    );
  }
  return setupCheck(
    "docs-try",
    row.status,
    row.detail,
    row.detail === DOCS_TRY_DETAIL.disabled
      ? `bun run admin clients enable ${DOCS_TRY_CLIENT_ID}`
      : undefined,
  );
}

/** MCP row: endpoint lock-down (probed here) + staff-only client (from the live Worker's D1). */
async function checkMcpLive(live: LiveStatus | null, workerDown: boolean): Promise<SetupCheck> {
  if (workerDown) {
    // Never suggest `bun run deploy` here: Void's deploy would create a random BETTER_AUTH_SECRET.
    return setupCheck("mcp", "warn", `Unknown: ${WORKER_DOWN}`, null);
  }
  const site = cliSite();
  try {
    const prmRes = await fetch(site.mcpMetadataUrl);
    const mcpRes = await fetch(site.mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    if (!prmRes.ok) {
      return setupCheck(
        "mcp",
        "warn",
        `Protected resource metadata returned HTTP ${prmRes.status} (deploy latest commit)`,
        "bun run deploy",
      );
    }
    const lockedDown =
      mcpRes.status === 401 &&
      (mcpRes.headers.get("www-authenticate") ?? "").includes("resource_metadata=");
    if (!lockedDown) {
      return setupCheck(
        "mcp",
        "warn",
        `Expected 401 OAuth challenge, got HTTP ${mcpRes.status} (deploy OAuth lock-down)`,
        "bun run deploy",
      );
    }
    // The canonical MCP client, as the live Worker sees it (older deploys only report a boolean).
    const state = live?.mcp?.clientState;
    if (state === "missing" || (!state && live?.mcp?.clientRegistered === false)) {
      return setupCheck("mcp", "missing", `Endpoint locked down · ${MCP_CLIENT_DETAIL.missing}`);
    }
    if (state === "open" || state === "disabled" || state === "stale" || state === "confidential") {
      return setupCheck("mcp", "warn", MCP_CLIENT_DETAIL[state], "bun run setup mcp");
    }
    return setupCheck(
      "mcp",
      state === "ok" ? "ok" : "warn",
      state === "ok"
        ? `Locked down (401 + RFC 9728) · ${MCP_CLIENT_DETAIL.ok} · ${site.mcpUrl}`
        : "Live Worker predates the MCP client check: deploy, then re-run doctor",
      "bun run deploy",
    );
  } catch {
    return setupCheck("mcp", "warn", `Could not reach ${site.mcpUrl}`, "bun run smoke");
  }
}

/**
 * Cloudflare Access's row: the Worker's three values, the service token in NodeWarden, and what
 * only Cloudflare's API can see (the application, both policies, the token and its end date, the
 * staff policy's emails against Remy ID's staff: ADMIN_EMAILS plus those added in /admin/users),
 * asked with the Shared Cloudflare token.
 */
async function accessRow(onWorker: string): Promise<SetupCheck> {
  const target = cliSite().target;
  const onWorkerNames = ACCESS_WORKER_NAMES.filter((name) => hasWorkerKey(onWorker, name));
  const inVault = ACCESS_VAULT_NAMES.filter((name) => Boolean(process.env[name]?.trim()));
  const api = cloudflareApi();
  // Remy ID's staff: ADMIN_EMAILS plus those added in /admin/users (read only when Access is there).
  const staff = api ? await remyIdStaffEmails() : { emails: [], warning: null };
  const cloud = api
    ? accessCloudReport(await findAccessPieces(api, target), target, staff.emails)
    : {
        problems: ["Cloudflare's side not checked (no CLOUDFLARE_API_TOKEN)"],
        facts: [],
        present: false,
      };
  if (onWorkerNames.length === 0 && inVault.length === 0 && !cloud.present) {
    const off = cloud.facts.includes("Zero Trust is not on") ? " (Zero Trust is not on yet)" : "";
    return setupCheck(
      "access",
      "missing",
      `Not configured yet${off}: staff pages rely on Remy ID's sign-in alone`,
    );
  }
  const gaps = [
    ...ACCESS_WORKER_NAMES.filter((name) => !onWorkerNames.includes(name)).map(
      (name) => `${name} not on the Worker`,
    ),
    ...ACCESS_VAULT_NAMES.filter((name) => !inVault.includes(name)).map(
      (name) => `${name} not in ${cliVault().place}`,
    ),
    ...cloud.problems,
  ];
  if (gaps.length === 0) {
    return setupCheck(
      "access",
      "ok",
      [`Worker, ${cliVault().name} and Cloudflare in sync`, ...cloud.facts].join(" · "),
    );
  }
  // An ending token or a changed staff list still works today: it needs attention, not a repair.
  const attention = gaps.every((gap) => /^the service token ends|staff policy's emails/.test(gap));
  return setupCheck("access", attention ? "warn" : "drifted", gaps.join("; "));
}

/**
 * The "add app" item: one line for all apps (each is added and removed on its own with
 * `bun run setup app`). Signed with BETTER_AUTH_SECRET like the admin CLI; skipped without it.
 */
async function printAppsLine() {
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  if (!secret) {
    return;
  }
  try {
    const { apps } = await createRpcClient(remyIdOrigin(), {
      signWith: secret,
      headers: accessHeaders(),
    }).apps.list({});
    const problems = apps.flatMap((app) => app.problems.map((problem) => `${app.id}: ${problem}`));
    say(
      `Apps (${apps.length}): ${apps.map((app) => app.id).join(", ") || "none yet"}${problems.length ? "" : " — bun run setup app list"}`,
    );
    for (const problem of problems) {
      say(`  ${badge("warn")} ${problem}`);
    }
    say("");
  } catch (error) {
    say(`Apps: could not list (${rpcErrorMessage(error)})\n`);
  }
}

function printMcpGuide() {
  const site = cliSite();
  say("\n=== Remy ID — MCP Connector Setup ===");
  say(`MCP Server URL:       ${site.mcpUrl}`);
  say(`OAuth Discovery URL:  ${site.mcpMetadataUrl}`);
  say(`Auth mode:            OAuth 2.1 (staff only; a public client, no secret)`);
}

/**
 * Bare `setup` with no item: the walk, but only on a named target (walkGate). Help when nothing at
 * all was given; a person types the target's name in a terminal; no terminal, no walk.
 */
async function walk(args: ReadonlyArray<string>) {
  const target = cliSite().target;
  const gate = walkGate(args, process.env[TARGET_NAMED_ENV] === "1", interactive(), target.name);
  if (gate.kind === "help") {
    answerHelpOrVersion("setup", ["--help"]);
    return;
  }
  if (gate.kind === "refuse") {
    stop(gate.message);
  }
  if (gate.kind === "ask") {
    say(
      `\nThe walk takes ${target.name} (${target.host}) from nothing to fully set up. Done steps are skipped.`,
    );
    const typed = await readLine(
      `     Type the target's name (${target.name}) to start it: `,
      false,
      `--target ${target.name}`,
    );
    if (typed.trim() !== target.name) {
      stop(`Cancelled: nothing changed. Next time name the target: ${walkCmd()}`);
    }
  }
  await runWalk(walkFlags(args));
}

async function main() {
  const args = process.argv.slice(2);
  const sub = args[0]?.toLowerCase();
  const yes = args.includes("--yes");
  const keepData = args.includes("--keep-data");
  const noBackup = args.includes("--no-backup");
  const helpOf = args.includes("--remove-all")
    ? "remove"
    : sub === "status" || sub === "doctor"
      ? "doctor"
      : "setup";
  if (answerHelpOrVersion(helpOf, args)) {
    return;
  }

  // `bun run setup -- --remove-all`: every item's remove, newest first (cli/remove-all.ts).
  if (args.includes("--remove-all")) {
    process.exit((await runRemoveAll({ yes, keepData, noBackup })) ? 0 : 1);
  }
  // The two environment items: the first deploy and the email sending subdomain.
  if (sub === "deploy") {
    const ok = args.includes("--remove")
      ? await removeDeploymentItem({ yes, keepData, noBackup })
      : await runDeploy({
          gate: true,
          smoke: true,
          deleteEmptyWorker: args.includes("--delete-empty-worker"),
        });
    process.exit(ok ? 0 : 1);
  }
  if (sub === "email") {
    if (args.includes("--remove")) {
      process.exit((await removeEmailItem({ yes })) ? 0 : 1);
    }
    await ensureEmailSending(args.includes("--onboard-email"));
    return;
  }
  // `bun run setup -- --target <name>`: from nothing to fully set up (cli/setup-walk.ts).
  if (isWalk(args)) {
    await walk(args);
    return;
  }

  // `bun run setup <item> -- --remove`: undo one item (rules in src/lib/setup-checklist.ts).
  if (args.includes("--remove")) {
    const id = sub === "secrets" ? "core-secrets" : sub;
    const item = SETUP_ITEMS.find((candidate) => candidate.id === id);
    if (!item) {
      stop(
        `Usage: bun run setup <${SETUP_ITEMS.filter((i) => setupItem(i.id).removeVia !== "none")
          .map((i) => (i.id === "core-secrets" ? "secrets" : i.id))
          .join("|")}> -- --remove [--yes] [--keep-vault] [--keep-provider]`,
      );
    }
    await removeItem(item.id, {
      yes: args.includes("--yes"),
      keepVault: args.includes("--keep-vault"),
      keepProvider: ["--keep-provider", "--keep-google", "--keep-apple"].some((flag) =>
        args.includes(flag),
      ),
    });
    return;
  }

  if (sub === "mcp") {
    printMcpGuide();
    await setupMcp(args);
    return;
  }

  if (sub === "cli") {
    await setupCli();
    return;
  }

  if (sub === "email-otp") {
    await setupEmailOtp();
    return;
  }

  if (sub === "docs-try") {
    await restoreServerItem("docs-try");
    return;
  }

  if (sub && sub in SCRIPT_MAP) {
    const code = runScript(sub, args.slice(1));
    process.exit(code);
  }

  if (sub !== "status" && sub !== "doctor" && sub !== "check") {
    stop(
      `Unknown setup step: ${sub}. Use: status, email, deploy, secrets, email-otp, turnstile, google, apple, mcp, cli, access, docs-try, alerts, app, smoke, selftest, restore-secrets; -- --target <name> for the walk; -- --remove-all. See: bun run setup -- --help`,
    );
  }
  const target = cliSite().target;
  const listed = await tryWorkerSecretNames();
  if ("error" in listed) {
    // No Worker yet, or a half-created one: the checklist can't be read, so say what to do.
    const problem = workerProblem(await workerState());
    say(`\n=== Remy ID Setup & Drift Report — ${target.name} (${target.host}) ===`);
    if (problem) {
      say(problem);
      say(`\nNext action: ${walkCmd()} (takes ${target.name} from nothing to set up)`);
    } else {
      // Not a missing Worker: the read itself failed (a refused token, the API down).
      say(`Could not read the Worker's secret names:\n${listed.error}`);
      say(
        `\nNext action: check CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (the token needs the account's Workers permissions), then run ${targetCmd("bun run doctor")} again.`,
      );
    }
    process.exit(1);
  }
  const onWorker = listed.names;
  const workerDown = !hasWorkerKey(onWorker, "BETTER_AUTH_SECRET");
  const live = await fetchLiveStatus();
  if (!live && workerDown) {
    say(`warn BETTER_AUTH_SECRET is not on the Worker: ${WORKER_DOWN}`);
  }
  const turnstile = await turnstileRow(onWorker);
  const rows = orderChecks(
    await withAppleProbe(
      await withTurnstileProbe(
        await withGoogleProbe([
          ...buildRows(onWorker, live, turnstile.row),
          await checkMcpLive(live, workerDown),
          await accessRow(onWorker),
          docsTryRow(live, workerDown),
        ]),
        turnstile.keys,
      ),
      live,
    ),
  ).map((row) => (row.command ? { ...row, command: targetCmd(row.command) } : row));

  say(`\n=== Remy ID Setup & Drift Report — ${target.name} ===`);
  say(`Secrets store: ${cliVault().place}`);
  say(`Web GUI:      ${remyIdOrigin()}/admin/setup\n`);

  for (const tier of SETUP_TIERS) {
    const { ready, total } = tierCounts(rows, tier);
    say(`${SETUP_TIER_TITLE[tier]} (${ready}/${total} ready):`);
    for (const row of rows.filter((r) => r.tier === tier)) {
      say(`  ${badge(row.status)} ${row.label} — ${row.detail}`);
    }
    say("");
  }

  await printAppsLine();

  const p = live?.progress;
  if (p) {
    say(
      `Live (${target.host}): required ${p.requiredCompleted}/${p.requiredTotal} ready · optional social ${p.optionalCompleted}/${p.optionalTotal} enabled`,
    );
  }

  const actionable = rows.filter((r) => r.command !== null);
  const requiredBroken = rows.some((r) => r.tier === "required" && r.status !== "ok");
  const next = pickNextAction(rows);

  if (!next) {
    say(`\nAll checks clean — ${cliVault().name}, Worker, and MCP are in sync.`);
    return;
  }

  say(`\nNext action: ${next.title} — ${next.reason}`);
  say(`  ${next.command}`);
  if (actionable.length > 1) {
    say("\nAll suggested commands:");
    for (const row of actionable) {
      say(`  ${row.command}   (${row.label}: ${SETUP_STATUS_LABEL[row.status].toLowerCase()})`);
    }
  }
  process.exit(requiredBroken ? 1 : 0);
}

await main();
