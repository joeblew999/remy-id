// The alert webhook (src/lib/alert-webhook-spec.ts, src/lib/alert-webhook.ts, cli/setup-alerts.ts):
// the health job's alerts also go to a receiver, signed; a failed one is retried on the `notices`
// queue and audited when given up; the setup item stores, puts, tests and removes it.
//
// The receiver is a real HTTP server on 127.0.0.1 that checks each signature the way the docs tell
// a receiver to. The queue is tests/_fake-queue.ts; the setup item runs against in-memory fakes of
// the secrets store and the Worker (no Cloudflare, no vault).
import { createServer } from "node:http";
import { call } from "@orpc/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { parseAlertsArgs, setupAlerts, testAlert } from "../cli/setup-alerts";
import type { AlertsEffects, AlertsFlags } from "../cli/setup-alerts";
import { throwOnStop } from "../cli/_lib";
import { ENVIRONMENT_SETUP_ORDER, removeAllList } from "../cli/environment-plan";
import { planSelftest, walkArgsOf } from "../cli/setup-selftest-plan";
import { OPTIONAL_STEPS, parseWalkChoices } from "../cli/setup-walk-plan";
import { router } from "../src/app/router";
import {
  ALERT_RETRY_DELAYS_S,
  ALERT_SECRET_PREFIX,
  ALERT_SIGNATURE_HEADER,
  AlertPayloadSchema,
  alertSignature,
  alertWebhookUrlProblem,
  postAlert,
  verifyAlertSignature,
} from "../src/lib/alert-webhook-spec";
import type { AlertPayload } from "../src/lib/alert-webhook-spec";
import { retryAlertWebhooks } from "../src/lib/alert-webhook";
import type { AlertWebhookMessage } from "../src/lib/alert-webhook";
import { checkHealthAndAlert } from "../src/lib/health";
import { deliverOutbound } from "../src/lib/notices-batch";
import { Mailbox } from "./auth-harness";
import { asAnonymous, asSignedCli } from "./_callers";
import { exec, rows, setupTestEnv } from "./_env";
import { ACME_STAGING } from "./_instance";
import { FakeQueue, batchOf, bindQueue } from "./_fake-queue";

const ADMIN = "admin@remy-id.test";
const SECRET = `${ALERT_SECRET_PREFIX}test-secret-not-a-real-one`;
const MINUTE = 60 * 1000;

/** A receiver on this machine: answers `status`, records each request and whether it verified. */
interface Received {
  event: string | null;
  verified: boolean;
  header: string | null;
  body: string;
}

function concat(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

const receiver = {
  url: "",
  status: 202,
  secret: SECRET,
  got: [] as Array<Received>,
};

const server = createServer((req, res) => {
  const chunks: Array<Uint8Array> = [];
  req.on("data", (chunk: Uint8Array) => chunks.push(chunk));
  req.on("end", () => {
    const body = new TextDecoder().decode(concat(chunks));
    const raw = req.headers[ALERT_SIGNATURE_HEADER.toLowerCase()];
    const header = typeof raw === "string" ? raw : null;
    void verifyAlertSignature(receiver.secret, header, body, Math.floor(Date.now() / 1000)).then(
      (verified) => {
        const event = req.headers["x-remy-id-event"];
        receiver.got.push({
          event: typeof event === "string" ? event : null,
          verified,
          header,
          body,
        });
        res.writeHead(receiver.status).end();
      },
    );
  });
});

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  receiver.url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/hooks/remy-id`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

beforeEach(() => {
  receiver.status = 202;
  receiver.secret = SECRET;
  receiver.got = [];
});

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
afterAll(() => mail.dispose());

function setWebhook(url: string | null, secret: string | null = SECRET) {
  for (const [name, value] of [
    ["ALERT_WEBHOOK_URL", url],
    ["ALERT_WEBHOOK_SECRET", secret],
  ] as const) {
    if (value === null) {
      Reflect.deleteProperty(fx.t.env, name);
    } else {
      Reflect.set(fx.t.env, name, value);
    }
  }
}

afterEach(() => setWebhook(null, null));

async function seedFailures(n: number, at: number) {
  for (let i = 0; i < n; i++) {
    await exec(
      fx.db,
      "INSERT INTO audit_log (id, action, createdAt, status) VALUES (?, 'auth.sign_in_failed', ?, 'success')",
      crypto.randomUUID(),
      at - i,
    );
  }
}

function sampleAlert(): AlertPayload {
  return {
    type: "health.alert",
    id: crypto.randomUUID(),
    service: "remy-id",
    site: "https://remy-id.test",
    version: "0.0.0-test",
    at: new Date(0).toISOString(),
    windowMinutes: 15,
    checks: [
      {
        id: "sign_in_failures",
        label: "Sign-in failure share",
        value: 100,
        unit: "percent",
        threshold: 50,
        detail: "25 of 25 sign-ins failed (100%)",
        advice: "Look at the audit log.",
      },
    ],
  };
}

describe("the rules (alert-webhook-spec)", () => {
  it("takes https anywhere and http only on this machine", () => {
    expect(alertWebhookUrlProblem("https://hooks.example.com/x?token=1")).toBeNull();
    expect(alertWebhookUrlProblem("http://127.0.0.1:9000/x")).toBeNull();
    expect(alertWebhookUrlProblem("http://localhost/x")).toBeNull();
    expect(alertWebhookUrlProblem("http://hooks.example.com/x")).toMatch(/https:\/\//);
    expect(alertWebhookUrlProblem("ftp://hooks.example.com")).toMatch(/https:\/\//);
    expect(alertWebhookUrlProblem("not a url")).toMatch(/not a URL/);
    expect(alertWebhookUrlProblem(" ")).toMatch(/No webhook URL/);
  });

  it("signs `<t>.<body>` with HMAC-SHA256, and a receiver refuses a changed body, key or old time", async () => {
    const body = JSON.stringify(sampleAlert());
    const t = 1_800_000_000;
    const header = await alertSignature(SECRET, body, t);
    expect(header).toMatch(/^t=1800000000,v1=[0-9a-f]{64}$/);
    // The documented recipe, by hand: HMAC-SHA256(secret, "<t>.<body>") in hex.
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`));
    const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(header).toBe(`t=${t},v1=${hex}`);

    expect(await verifyAlertSignature(SECRET, header, body, t + 60)).toBe(true);
    expect(await verifyAlertSignature(SECRET, header, `${body} `, t)).toBe(false);
    expect(await verifyAlertSignature("another-secret", header, body, t)).toBe(false);
    expect(await verifyAlertSignature(SECRET, header, body, t + 301)).toBe(false);
    expect(await verifyAlertSignature(SECRET, null, body, t)).toBe(false);
    expect(await verifyAlertSignature(SECRET, "v1=abc", body, t)).toBe(false);
  });

  it("calls only a 2xx accepted, and reports a refusal or a dead receiver without throwing", async () => {
    const config = { url: receiver.url, secret: SECRET };
    expect(await postAlert(config, sampleAlert())).toEqual({ ok: true, status: 202 });
    receiver.status = 500;
    expect(await postAlert(config, sampleAlert())).toEqual({
      ok: false,
      status: 500,
      error: "HTTP 500",
    });
    receiver.status = 302;
    expect(await postAlert(config, sampleAlert())).toMatchObject({ ok: false, status: 302 });
    const dead = await postAlert({ url: "http://127.0.0.1:1/x", secret: SECRET }, sampleAlert());
    expect(dead).toMatchObject({ ok: false, status: null });
    expect(receiver.got.every((r) => r.verified && r.event === "health.alert")).toBe(true);
  });
});

describe("the health job's second channel", () => {
  it("sends each new alert to the webhook, signed, with counts only, and the audit row says so", async () => {
    mail.clear();
    setWebhook(receiver.url);
    const now = Date.now();
    await seedFailures(25, now - MINUTE);

    const run = await checkHealthAndAlert(now);
    expect(run.alerted).toEqual(["sign_in_failures"]);
    expect(run.webhook).toEqual({ kind: "sent" });
    expect(mail.sent).toHaveLength(1);

    expect(receiver.got).toHaveLength(1);
    const [got] = receiver.got;
    expect(got?.verified).toBe(true);
    expect(got?.event).toBe("health.alert");
    const payload = AlertPayloadSchema.parse(JSON.parse(got?.body ?? ""));
    expect(payload).toMatchObject({ type: "health.alert", service: "remy-id", windowMinutes: 15 });
    expect(payload.checks).toEqual([
      expect.objectContaining({
        id: "sign_in_failures",
        value: 100,
        unit: "percent",
        detail: "25 of 25 sign-ins failed (100%)",
      }),
    ]);
    expect(payload.checks[0]?.advice.length).toBeGreaterThan(0);
    // Never an address, a secret or the receiver's URL in the body.
    expect(got?.body).not.toContain(ADMIN);
    expect(got?.body).not.toContain(SECRET);
    expect(got?.body).not.toContain("127.0.0.1");

    const [alert] = await rows<{ detail: string }>(
      fx.db,
      "SELECT detail FROM audit_log WHERE action = 'health.alert'",
    );
    expect(alert?.detail).toContain("Emailed 1 staff.");
    expect(alert?.detail).toContain("Webhook accepted it.");

    // Within the cooldown: neither channel again.
    const again = await checkHealthAndAlert(now + 5 * MINUTE);
    expect(again.alerted).toEqual([]);
    expect(receiver.got).toHaveLength(1);
  });

  it("without a webhook (or with half of one) sends email only, as before", async () => {
    mail.clear();
    setWebhook(receiver.url, null);
    const now = Date.now();
    await seedFailures(25, now - MINUTE);
    const run = await checkHealthAndAlert(now);
    expect(run.webhook).toEqual({ kind: "off" });
    expect(receiver.got).toEqual([]);
    const [alert] = await rows<{ detail: string }>(
      fx.db,
      "SELECT detail FROM audit_log WHERE action = 'health.alert'",
    );
    expect(alert?.detail).toMatch(/Emailed 1 staff\.$/);
  });

  it("queues a failed first attempt on the notices queue, after the first retry wait", async () => {
    const queue = new FakeQueue<AlertWebhookMessage>();
    const unbind = bindQueue(fx, "QUEUE_NOTICES", queue);
    try {
      setWebhook(receiver.url);
      receiver.status = 503;
      const now = Date.now();
      await seedFailures(25, now - MINUTE);
      const run = await checkHealthAndAlert(now);
      expect(run.webhook).toEqual({ kind: "queued", error: "HTTP 503" });
      const sent = queue.take();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.delaySeconds).toBe(ALERT_RETRY_DELAYS_S[0]);
      expect(sent[0]?.body).toMatchObject({ attempts: 1, alert: { type: "health.alert" } });
      const [alert] = await rows<{ detail: string }>(
        fx.db,
        "SELECT detail FROM audit_log WHERE action = 'health.alert'",
      );
      expect(alert?.detail).toContain("Webhook failed (HTTP 503): retrying.");
    } finally {
      unbind();
    }
  });

  it("with no queue to retry on, records the webhook as not sent", async () => {
    setWebhook("http://127.0.0.1:1/down");
    const now = Date.now();
    await seedFailures(25, now - MINUTE);
    const run = await checkHealthAndAlert(now);
    expect(run.webhook.kind).toBe("failed");
    const [alert] = await rows<{ detail: string }>(
      fx.db,
      "SELECT detail FROM audit_log WHERE action = 'health.alert'",
    );
    expect(alert?.detail).toContain("Webhook not sent:");
  });
});

describe("retries on the notices queue", () => {
  it("delivers a retry once the receiver answers, signed afresh with the same id", async () => {
    setWebhook(receiver.url);
    const alert = sampleAlert();
    const { batch, decisions } = batchOf<AlertWebhookMessage>("remy-id-notices", [
      { alert, attempts: 1 },
    ]);
    expect(await retryAlertWebhooks(batch.messages)).toEqual({
      sent: 1,
      retrying: 0,
      failed: 0,
      dropped: 0,
    });
    expect(decisions).toEqual([{ index: 0, ack: true }]);
    expect(receiver.got[0]?.verified).toBe(true);
    expect(JSON.parse(receiver.got[0]?.body ?? "{}")).toMatchObject({ id: alert.id });
  });

  it("waits longer after each failure, then gives up and audits it, naming only the host", async () => {
    setWebhook(receiver.url);
    receiver.status = 500;
    const alert = sampleAlert();
    for (let attempts = 1; attempts <= ALERT_RETRY_DELAYS_S.length - 1; attempts++) {
      const { batch, decisions } = batchOf<AlertWebhookMessage>(
        "remy-id-notices",
        [{ alert, attempts: 1 }],
        attempts,
      );
      expect((await retryAlertWebhooks(batch.messages)).retrying).toBe(1);
      expect(decisions).toEqual([{ index: 0, retry: ALERT_RETRY_DELAYS_S[attempts] }]);
    }
    expect(
      await rows(fx.db, "SELECT id FROM audit_log WHERE action = 'health.alert_webhook_failed'"),
    ).toEqual([]);

    const last = batchOf<AlertWebhookMessage>(
      "remy-id-notices",
      [{ alert, attempts: 1 }],
      ALERT_RETRY_DELAYS_S.length,
    );
    expect((await retryAlertWebhooks(last.batch.messages)).failed).toBe(1);
    expect(last.decisions).toEqual([{ index: 0, ack: true }]);
    const [given] = await rows<{ target: string; detail: string; status: string }>(
      fx.db,
      "SELECT target, detail, status FROM audit_log WHERE action = 'health.alert_webhook_failed'",
    );
    expect(given?.target).toBe("sign_in_failures");
    expect(given?.detail).toBe(
      `Gave up sending a health alert to ${new URL(receiver.url).host} after ${ALERT_RETRY_DELAYS_S.length + 1} attempts (HTTP 500)`,
    );
    expect(given?.detail).not.toContain("/hooks/remy-id");
  });

  it("drops the retries of a webhook removed meanwhile", async () => {
    const { batch, decisions } = batchOf<AlertWebhookMessage>("remy-id-notices", [
      { alert: sampleAlert(), attempts: 1 },
    ]);
    expect((await retryAlertWebhooks(batch.messages)).dropped).toBe(1);
    expect(decisions).toEqual([{ index: 0, ack: true }]);
    expect(receiver.got).toEqual([]);
  });

  it("the notices queue (deliverOutbound) hands alerts to the retry and leaves notices to their own delivery", async () => {
    setWebhook(receiver.url);
    const { batch, decisions } = batchOf<AlertWebhookMessage | { id: string }>("remy-id-notices", [
      { id: "no-such-notice" },
      { alert: sampleAlert(), attempts: 1 },
    ]);
    expect(await deliverOutbound(batch)).toMatchObject({ alerts: { sent: 1 } });
    expect(receiver.got).toHaveLength(1);
    // The unknown notice is acknowledged unsent by the notices' own code; the alert was sent.
    expect([...decisions].sort((a, b) => a.index - b.index)).toEqual([
      { index: 0, ack: true },
      { index: 1, ack: true },
    ]);
  });
});

/** The secrets store and the Worker, in memory; the receiver is the real one above. */
function world(stored: Record<string, string> = {}) {
  const store = new Map(Object.entries(stored));
  const worker = new Map<string, string>();
  const said: Array<string> = [];
  const order: Array<string> = [];
  const asked: Array<string> = [];
  const effects = (answer?: string): AlertsEffects => ({
    stored: (name) => store.get(name) ?? "",
    store: async (name, value) => {
      store.set(name, value);
    },
    onWorker: async () => [...worker.keys()].join("\n"),
    put: async (name, value) => {
      order.push(name);
      worker.set(name, value);
    },
    ask: async (_label, flag) => {
      asked.push(flag);
      if (answer === undefined) {
        throw new Error(`no terminal: ${flag}`);
      }
      return answer;
    },
    post: (config, payload) => postAlert(config, payload),
    say: (line) => said.push(line),
    terminal: false,
    storeName: "the env store",
    storePlace: ".remy-id/staging.env",
    site: "https://remy-id-staging.test",
    version: "0.0.0-test",
  });
  return { store, worker, said, order, asked, effects };
}

function flags(args: Array<string>): AlertsFlags {
  const parsed = parseAlertsArgs(args);
  if ("error" in parsed) {
    throw new Error(parsed.error);
  }
  return parsed;
}

describe("bun run setup alerts (cli/setup-alerts.ts)", () => {
  beforeAll(() => throwOnStop());

  it("takes every answer from a flag, and refuses typos and contradictions", () => {
    expect(flags(["--webhook", "https://h.example/x"])).toMatchObject({
      webhook: "https://h.example/x",
      test: "auto",
    });
    expect(flags(["--webhook=https://h.example/x", "--no-test"])).toMatchObject({
      webhook: "https://h.example/x",
      test: "never",
    });
    expect(parseAlertsArgs(["--webhok", "x"])).toHaveProperty("error");
    expect(parseAlertsArgs(["--webhook"])).toHaveProperty("error");
    expect(parseAlertsArgs(["--sync", "--wizard"])).toHaveProperty("error");
  });

  it("sets it up: makes the secret, stores both, puts the secret first, and the receiver verifies a test", async () => {
    const w = world();
    const result = await setupAlerts(flags(["--webhook", receiver.url]), w.effects());
    expect(result).toMatchObject({ url: receiver.url, madeSecret: true });
    const secret = w.store.get("ALERT_WEBHOOK_SECRET") ?? "";
    expect(secret.startsWith(ALERT_SECRET_PREFIX)).toBe(true);
    expect(w.store.get("ALERT_WEBHOOK_URL")).toBe(receiver.url);
    expect(w.order).toEqual(["ALERT_WEBHOOK_SECRET", "ALERT_WEBHOOK_URL"]);
    expect(w.worker.get("ALERT_WEBHOOK_SECRET")).toBe(secret);
    // No terminal: the secret is named, never printed.
    expect(w.said.join("\n")).not.toContain(secret);
    expect(w.said.join("\n")).toContain("--show-secret");

    // The receiver, given the secret the item made, verifies the test alert.
    expect(receiver.got).toHaveLength(1);
    expect(receiver.got[0]?.event).toBe("test");
    expect(
      await verifyAlertSignature(
        secret,
        receiver.got[0]?.header ?? null,
        receiver.got[0]?.body ?? "",
        Math.floor(Date.now() / 1000),
      ),
    ).toBe(true);
    expect(result.test).toEqual({ ok: true, status: 202 });
    expect(JSON.parse(receiver.got[0]?.body ?? "{}")).toMatchObject({ type: "test", checks: [] });
  });

  it("keeps a secret the store already has", async () => {
    const w = world({ ALERT_WEBHOOK_SECRET: SECRET });
    const result = await setupAlerts(flags(["--webhook", receiver.url]), w.effects());
    expect(result.madeSecret).toBe(false);
    expect(receiver.got[0]?.verified).toBe(true);
  });

  it("run again with nothing changed: changes nothing and sends no test (unless --test)", async () => {
    const w = world({ ALERT_WEBHOOK_URL: receiver.url, ALERT_WEBHOOK_SECRET: SECRET });
    w.worker.set("ALERT_WEBHOOK_URL", receiver.url);
    w.worker.set("ALERT_WEBHOOK_SECRET", SECRET);
    const quiet = await setupAlerts(flags([]), w.effects());
    expect(quiet).toMatchObject({ madeSecret: false, put: [], test: null });
    expect(receiver.got).toEqual([]);
    const tested = await setupAlerts(flags(["--test"]), w.effects());
    expect(tested.test).toEqual({ ok: true, status: 202 });
    expect(receiver.got[0]?.verified).toBe(true);
  });

  it("asks for the URL only in a terminal; without one it stops, naming --webhook", async () => {
    const w = world();
    await expect(setupAlerts(flags(["--no-test"]), w.effects())).rejects.toThrow(
      /no terminal: --webhook <url>/,
    );
    expect(w.store.size).toBe(0);
    const typed = world();
    const result = await setupAlerts(flags(["--no-test"]), typed.effects(receiver.url));
    expect(typed.asked).toEqual(["--webhook <url>"]);
    expect(result.url).toBe(receiver.url);
  });

  it("refuses a URL that isn't https before storing anything", async () => {
    const w = world();
    await expect(
      setupAlerts(flags(["--webhook", "http://hooks.example.com/x"]), w.effects()),
    ).rejects.toThrow(/https:\/\//);
    expect(w.store.size).toBe(0);
    expect(w.worker.size).toBe(0);
  });

  it("--sync puts the stored pair back after a remove that kept the store's copy (the selftest's loop)", async () => {
    const w = world({ ALERT_WEBHOOK_URL: receiver.url, ALERT_WEBHOOK_SECRET: SECRET });
    // The remove with --keep-vault took both off the Worker; the store kept them.
    const result = await setupAlerts(flags(["--sync"]), w.effects());
    expect(result.put.sort()).toEqual(["ALERT_WEBHOOK_SECRET", "ALERT_WEBHOOK_URL"]);
    expect(w.worker.get("ALERT_WEBHOOK_SECRET")).toBe(SECRET);
    expect(receiver.got[0]?.verified).toBe(true);

    const empty = world();
    await expect(setupAlerts(flags(["--sync"]), empty.effects())).rejects.toThrow(
      /--webhook <url>/,
    );
  });

  it("--wizard makes a new secret (the receiver needs it again)", async () => {
    const w = world({ ALERT_WEBHOOK_URL: receiver.url, ALERT_WEBHOOK_SECRET: SECRET });
    w.worker.set("ALERT_WEBHOOK_URL", receiver.url);
    w.worker.set("ALERT_WEBHOOK_SECRET", SECRET);
    const result = await setupAlerts(
      flags(["--wizard", "--webhook", receiver.url, "--no-test"]),
      w.effects(),
    );
    expect(result.madeSecret).toBe(true);
    expect(w.store.get("ALERT_WEBHOOK_SECRET")).not.toBe(SECRET);
    expect(result.put).toEqual(["ALERT_WEBHOOK_SECRET"]);
  });

  it("names a receiver that refuses the test, and still sets it up", async () => {
    receiver.status = 401;
    const w = world();
    const result = await setupAlerts(flags(["--webhook", receiver.url]), w.effects());
    expect(result.test).toMatchObject({ ok: false, status: 401 });
    expect(w.said.join("\n")).toMatch(/did not accept the test alert \(HTTP 401\)/);
    expect(w.worker.size).toBe(2);
  });

  it("makes a test alert that is a valid alert with no checks", () => {
    const alert = testAlert("https://remy-id.test", "1.2.3", 0);
    expect(AlertPayloadSchema.parse(alert)).toMatchObject({ type: "test", checks: [] });
  });
});

/** The alerts row of setup.status, for staff or anyone, with these Worker values. */
async function row(env: Record<string, string>, staff = true) {
  const context = staff ? asSignedCli({ ...fx.env, ...env }) : asAnonymous({ ...fx.env, ...env });
  const status = await call(router.setup.status, {}, { context });
  return status.readiness.find((r) => r.id === "alerts");
}

describe("the setup item everywhere items are listed", () => {
  it("setup.status (/admin/setup, MCP setup_status): missing, half set, set; the host for staff only", async () => {
    expect(await row({})).toMatchObject({
      status: "missing",
      tier: "optional",
      detail: "Not configured yet: health alerts go by email only",
      command: "bun run setup alerts",
      removeCommand: "bun run setup alerts -- --remove",
    });
    expect(await row({ ALERT_WEBHOOK_URL: "https://hooks.example.com/x" })).toMatchObject({
      status: "drifted",
      detail: "Incomplete on Worker: missing ALERT_WEBHOOK_SECRET",
    });
    const set = {
      ALERT_WEBHOOK_URL: "https://hooks.example.com/x?t=1",
      ALERT_WEBHOOK_SECRET: SECRET,
    };
    expect(await row(set)).toMatchObject({
      status: "ok",
      detail: "Set on Worker · health alerts also go to hooks.example.com, signed",
    });
    const anonymous = await row(set, false);
    expect(anonymous?.status).toBe("ok");
    expect(JSON.stringify(anonymous)).not.toContain("hooks.example.com");
    expect(
      await row({ ALERT_WEBHOOK_URL: "http://hooks.example.com/x", ALERT_WEBHOOK_SECRET: SECRET }),
    ).toMatchObject({ status: "warn" });
  });

  it("setup.remove hands it to the terminal, whose remove takes both values", async () => {
    const removed = await call(
      router.setup.remove,
      { id: "alerts" },
      { context: asSignedCli(fx.env) },
    );
    expect(removed).toMatchObject({
      outcome: "terminal",
      command: "bun run setup alerts -- --remove",
    });
  });

  it("is an optional step of the walk (with --webhook), in remove-all, and in the selftest's loop", () => {
    expect(OPTIONAL_STEPS).toContain("alerts");
    expect(parseWalkChoices("alerts", undefined)).toMatchObject({ alerts: true, access: false });
    // --from-nothing hands the walk its --webhook (cli/setup-walk.ts passes it to setup alerts).
    expect(
      walkArgsOf(["--from-nothing", "--with", "alerts", "--webhook", "https://h.example/x"]),
    ).toEqual(["--with", "alerts", "--webhook", "https://h.example/x"]);
    // After Access and the docs' try-it client: the newest item, so remove-all takes it first.
    expect(ENVIRONMENT_SETUP_ORDER.indexOf("alerts")).toBe(
      ENVIRONMENT_SETUP_ORDER.indexOf("docs-try") + 1,
    );
    expect(ENVIRONMENT_SETUP_ORDER.indexOf("docs-try")).toBe(
      ENVIRONMENT_SETUP_ORDER.indexOf("access") + 1,
    );
    const line = removeAllList(ACME_STAGING, { keepData: false }).find((l) => l.id === "alerts");
    expect(line?.line).toContain("ALERT_WEBHOOK_URL and ALERT_WEBHOOK_SECRET");
    expect(planSelftest({ live: true, includeCoreSecrets: false, only: ["alerts"] })).toEqual([
      expect.objectContaining({
        id: "alerts",
        restore: { kind: "sync", script: "setup-alerts" },
        removeCommand: "bun run setup alerts -- --remove --yes --keep-provider --keep-vault",
        restoreCommand: "bun run setup alerts -- --sync",
      }),
    ]);
  });
});
