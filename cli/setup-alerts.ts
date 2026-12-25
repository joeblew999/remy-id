// `bun run setup alerts`: the alert webhook (src/lib/alert-webhook-spec.ts), a second channel for the
// health job's alerts beside the staff email, on the target the runner picked (`-- --target staging`).
// Keeps ALERT_WEBHOOK_URL and ALERT_WEBHOOK_SECRET in the target's secrets store and puts them on the
// Worker (never printed, except the secret once in a terminal, for the receiver), then sends the
// receiver a signed test alert.
//   -- --webhook <url>  where alerts go (https; http only on localhost); asked in a terminal when
//                       the secrets store has none
//   -- --sync           put the secrets store's URL and secret on the Worker again
//   -- --wizard         a new signing secret (the URL is asked again unless --webhook gives it)
//   -- --show-secret    show the signing secret once (a terminal only)
//   -- --test           send the test alert even when nothing changed (it goes when something did)
//   -- --no-test        don't send the test alert
// `bun run setup alerts -- --remove` is cli/setup-remove.ts's, like every terminal item's.
import {
  ALERT_WEBHOOK_NAMES,
  alertWebhookHost,
  alertWebhookUrlProblem,
  newAlertSecret,
  postAlert,
} from "../src/lib/alert-webhook-spec";
import type { AlertAttempt, AlertPayload } from "../src/lib/alert-webhook-spec";
import { HEALTH_WINDOW_MINUTES } from "../src/lib/health-spec";
import { setupItem } from "../src/lib/setup-checklist";
import {
  SHOW_SECRET_FLAG,
  cliSite,
  cliVault,
  putSecret,
  readLine,
  say,
  stop,
  targetCmd,
  vaultSet,
} from "./_lib";
import { cliVersion } from "./runtime";
import { requireWorkerSecretNames } from "./worker-state";

/** The flag that gives the URL up front (every question takes one). */
export const WEBHOOK_FLAG = "--webhook";

export interface AlertsFlags {
  /** `--webhook <url>`. */
  webhook?: string;
  sync: boolean;
  wizard: boolean;
  showSecret: boolean;
  /** The signed test alert: when something changed (auto), `--test` always, `--no-test` never. */
  test: "auto" | "always" | "never";
}

const KNOWN_SWITCHES = ["--sync", "--wizard", SHOW_SECRET_FLAG, "--test", "--no-test"] as const;

/** The item's flags; an unknown one is an error (a typo must not change what runs). */
export function parseAlertsArgs(args: ReadonlyArray<string>): AlertsFlags | { error: string } {
  const flags: AlertsFlags = {
    sync: false,
    wizard: false,
    showSecret: false,
    test: "auto",
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--" || arg === "alerts") {
      continue;
    }
    if (arg === WEBHOOK_FLAG || arg.startsWith(`${WEBHOOK_FLAG}=`)) {
      const value = arg === WEBHOOK_FLAG ? args[++i] : arg.slice(WEBHOOK_FLAG.length + 1);
      if (!value) {
        return { error: `${WEBHOOK_FLAG} needs the URL: ${WEBHOOK_FLAG} https://…` };
      }
      flags.webhook = value.trim();
    } else if (arg === "--sync") {
      flags.sync = true;
    } else if (arg === "--wizard") {
      flags.wizard = true;
    } else if (arg === SHOW_SECRET_FLAG) {
      flags.showSecret = true;
    } else if (arg === "--test") {
      flags.test = "always";
    } else if (arg === "--no-test") {
      flags.test = "never";
    } else {
      return {
        error: `Unknown flag: ${arg}. bun run setup alerts takes ${WEBHOOK_FLAG} <url>, ${KNOWN_SWITCHES.join(", ")} (and -- --remove).`,
      };
    }
  }
  if (flags.sync && flags.wizard) {
    return { error: "--sync puts the stored values back; --wizard makes new ones: pick one" };
  }
  return flags;
}

/** What the item does to the world: real in main(), fakes in tests/alert-webhook.test.ts. */
export interface AlertsEffects {
  /** The secrets store's value of `name` ("" when absent), as the runner put it in the environment. */
  stored(name: string): string;
  store(name: string, value: string): Promise<void>;
  /** The Worker's secret names. */
  onWorker(): Promise<string>;
  put(name: string, value: string): Promise<void>;
  /** Asks in a terminal; without one it stops, naming `flag`. */
  ask(label: string, flag: string): Promise<string>;
  post(config: { url: string; secret: string }, payload: AlertPayload): Promise<AlertAttempt>;
  say(line: string): void;
  /** Both ends are a terminal: a secret may be shown. */
  terminal: boolean;
  /** "the env store" / "NodeWarden", and the target's place in it. */
  storeName: string;
  storePlace: string;
  /** The Remy ID the test alert names (its public address). */
  site: string;
  version: string;
}

export interface AlertsResult {
  url: string;
  /** A new signing secret was made (the receiver needs it). */
  madeSecret: boolean;
  /** What went onto the Worker. */
  put: Array<string>;
  test: AlertAttempt | null;
}

/** The test alert: no checks, so a receiver can tell it from a real one by `type` too. */
export function testAlert(site: string, version: string, now: number): AlertPayload {
  return {
    type: "test",
    id: crypto.randomUUID(),
    service: "remy-id",
    site,
    version,
    at: new Date(now).toISOString(),
    windowMinutes: HEALTH_WINDOW_MINUTES,
    checks: [],
  };
}

function onWorkerHas(names: string, name: string): boolean {
  return new RegExp(`\\b${name}\\b`).test(names);
}

/**
 * Sets the webhook up (or again, or changes it): the URL from the flag, the store, or a question;
 * a signing secret made when the store has none (or with --wizard); both stored, both put on the
 * Worker (the secret first, so the Worker never holds a URL without its key); then a test alert.
 */
export async function setupAlerts(flags: AlertsFlags, fx: AlertsEffects): Promise<AlertsResult> {
  const [urlName, secretName] = ALERT_WEBHOOK_NAMES;
  const storedUrl = fx.stored(urlName);
  const storedSecret = fx.stored(secretName);
  if (flags.sync && (!storedUrl || !storedSecret)) {
    stop(
      `--sync needs both values in ${fx.storePlace}, which has ${[storedUrl ? null : urlName, storedSecret ? null : secretName].filter(Boolean).join(" and ")} missing. Set it up with: ${targetCmd(`${setupItem("alerts").command} -- ${WEBHOOK_FLAG} <url>`)}`,
    );
  }
  let url = flags.webhook ?? (flags.wizard ? "" : storedUrl);
  if (!url) {
    url = (
      await fx.ask(
        "     Where should health alerts go? Webhook URL (https://…): ",
        `${WEBHOOK_FLAG} <url>`,
      )
    ).trim();
  }
  const problem = alertWebhookUrlProblem(url);
  if (problem) {
    stop(problem);
  }
  const madeSecret = flags.wizard || !storedSecret;
  const secret = madeSecret ? newAlertSecret() : storedSecret;

  if (url !== storedUrl) {
    await fx.store(urlName, url);
  }
  if (madeSecret) {
    await fx.store(secretName, secret);
  }
  if (url !== storedUrl || madeSecret) {
    fx.say(
      `ok   stored ${[url !== storedUrl ? urlName : null, madeSecret ? secretName : null].filter(Boolean).join(" and ")} in ${fx.storePlace}`,
    );
  }

  const onWorker = await fx.onWorker();
  const put: Array<string> = [];
  // The secret first: the Worker sends alerts only once it holds both.
  if (flags.sync || madeSecret || !onWorkerHas(onWorker, secretName)) {
    await fx.put(secretName, secret);
    put.push(secretName);
  }
  if (flags.sync || url !== storedUrl || !onWorkerHas(onWorker, urlName)) {
    await fx.put(urlName, url);
    put.push(urlName);
  }
  if (put.length === 0) {
    fx.say(`ok   ${urlName} and ${secretName} already in ${fx.storeName} and on the Worker`);
  }
  fx.say(
    `ok   health alerts also go to ${alertWebhookHost(url)}, signed (header X-Remy-ID-Signature)`,
  );

  if (madeSecret || flags.showSecret) {
    // A new secret once, in a terminal: the receiver needs it. --show-secret shows the stored one.
    if (fx.terminal) {
      fx.say(
        `\n!!   The receiver checks each alert with this signing secret. Copy it into the receiver's settings now:`,
      );
      fx.say(`     ${secretName}=${secret}`);
      fx.say(`     It is also kept in ${fx.storePlace}.`);
    } else {
      fx.say(
        `\n!!   ${madeSecret ? "A new signing secret was made" : "The signing secret"} is in ${fx.storePlace} as ${secretName}: the receiver needs it to check each alert. To see it here once, run this again in a terminal with ${SHOW_SECRET_FLAG}.`,
      );
    }
  }

  let test: AlertAttempt | null = null;
  const changed = put.length > 0 || madeSecret || url !== storedUrl;
  if (flags.test === "always" || (flags.test === "auto" && changed)) {
    test = await fx.post({ url, secret }, testAlert(fx.site, fx.version, Date.now()));
    fx.say(
      test.ok
        ? `ok   ${alertWebhookHost(url)} accepted a signed test alert (HTTP ${test.status})`
        : `warn ${alertWebhookHost(url)} did not accept the test alert (${test.error}): real alerts are retried for about 80 minutes, so check the receiver. Send another test with ${targetCmd(`${setupItem("alerts").command ?? ""} -- --test`)}.`,
    );
  }
  return { url, madeSecret, put, test };
}

/** `bun run setup alerts [-- --webhook <url> | --sync | --wizard …]`, also a step of the walk. */
export async function setupAlertsMain(argv: ReadonlyArray<string> = process.argv.slice(2)) {
  const flags = parseAlertsArgs(argv);
  if ("error" in flags) {
    stop(flags.error);
  }
  await setupAlerts(flags, {
    stored: (name) => process.env[name]?.trim() ?? "",
    store: (name, value) => vaultSet(name, value),
    onWorker: requireWorkerSecretNames,
    put: putSecret,
    ask: (label, flag) => readLine(label, false, flag),
    post: (config, payload) => postAlert(config, payload),
    say,
    terminal: process.stdout.isTTY === true && process.stdin.isTTY === true,
    storeName: cliVault().name,
    storePlace: cliVault().place,
    site: cliSite().origin,
    version: cliVersion(),
  });
}

if (import.meta.main) {
  await setupAlertsMain();
}
