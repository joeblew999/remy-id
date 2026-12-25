// `bun run setup:selftest` safety rules (cli/setup-selftest-plan.ts): a deployed target only on purpose,
// never a provider-side deletion, core secrets only when asked, and every item it runs has a way
// back. Plus the Turnstile siteverify verdicts the doctor, removal and selftest rely on.
import { describe, expect, it } from "vite-plus/test";
import {
  GENTLE_REMOVE,
  isSkip,
  parseSelftestArgs,
  planSelftest,
  targetError,
} from "../cli/setup-selftest-plan";
import type { SelftestStep } from "../cli/setup-selftest-plan";
import { classifyTurnstileSiteverify } from "../cli/turnstile";
import { SETUP_ITEMS, setupItem } from "../src/lib/setup-checklist";

const PROD = { live: true, includeCoreSecrets: false, only: null } as const;
const LOCAL = { live: false, includeCoreSecrets: false, only: null } as const;

function steps(entries: ReturnType<typeof planSelftest>): Array<SelftestStep> {
  return entries.filter((entry): entry is SelftestStep => !isSkip(entry));
}

describe("setup selftest plan", () => {
  it("covers every checklist item exactly once, core secrets last", () => {
    const ids = planSelftest(PROD).map((entry) => entry.id);
    expect([...ids].sort()).toEqual(SETUP_ITEMS.map((item) => item.id).sort());
    expect(ids.at(-1)).toBe("core-secrets");
  });

  it("locally runs only the server-side items, through the Worker", () => {
    const plan = planSelftest(LOCAL);
    expect(steps(plan).map((s) => s.id)).toEqual(["email-otp", "mcp", "cli", "docs-try"]);
    for (const entry of plan.filter(isSkip)) {
      expect(setupItem(entry.id).removeVia).toBe("terminal");
      expect(entry.skip).toContain("--live");
    }
  });

  it("never deletes anything at a provider: terminal items only take the gentle loop", () => {
    const all = planSelftest({ ...PROD, includeCoreSecrets: true });
    for (const step of steps(all)) {
      if (setupItem(step.id).removeVia === "terminal") {
        expect(step.remove).toEqual(GENTLE_REMOVE);
        expect(step.remove.keepProvider).toBe(true);
        expect(step.remove.keepVault).toBe(true);
        expect(step.restore.kind).toBe("sync");
        expect(step.restoreCommand).toMatch(/-- --sync$/);
      }
      // Scripts never stop at a typed confirmation.
      expect(step.remove.yes).toBe(true);
    }
    expect(Object.isFrozen(GENTLE_REMOVE)).toBe(true);
  });

  it("runs the provider loops on production and core secrets only when asked", () => {
    expect(steps(planSelftest(PROD)).map((s) => s.id)).toEqual([
      "email-otp",
      "turnstile",
      "google",
      "apple",
      "mcp",
      "cli",
      "docs-try",
      "alerts",
    ]);
    const core = planSelftest(PROD).find((entry) => entry.id === "core-secrets");
    expect(core && isSkip(core) && core.skip).toContain("--include-core-secrets");
    const withCore = steps(planSelftest({ ...PROD, includeCoreSecrets: true }));
    expect(withCore.at(-1)?.id).toBe("core-secrets");
    expect(withCore.at(-1)?.removeCommand).toBe(
      "bun run setup secrets -- --remove --yes --keep-vault",
    );
    expect(withCore.at(-1)?.restoreCommand).toBe("bun run setup secrets -- --sync");
  });

  it("puts server items back the way the Web and MCP do", () => {
    const byId = new Map(steps(planSelftest(PROD)).map((s) => [s.id, s]));
    expect(byId.get("email-otp")?.restore).toEqual({ kind: "rpc" });
    expect(byId.get("email-otp")?.restoreCommand).toBe("bun run setup email-otp");
    expect(byId.get("mcp")?.restore).toEqual({ kind: "mcp" });
    expect(byId.get("mcp")?.restoreCommand).toBe("bun run setup mcp");
    expect(byId.get("cli")?.restore).toEqual({ kind: "rpc" });
    expect(byId.get("cli")?.removeCommand).toBe("bun run setup cli -- --remove --yes");
    expect(byId.get("cli")?.restoreCommand).toBe("bun run setup cli");
    // The try-it page's client: the Worker registers it again itself, as the Web button does.
    expect(byId.get("docs-try")?.restore).toEqual({ kind: "rpc" });
    expect(byId.get("docs-try")?.restoreCommand).toBe("bun run setup docs-try");
    expect(byId.get("docs-try")?.removeCommand).toBe("bun run setup docs-try -- --remove --yes");
    expect(byId.get("turnstile")?.removeCommand).toBe(
      "bun run setup turnstile -- --remove --yes --keep-provider --keep-vault",
    );
  });

  it("--only limits the run and accepts `secrets` for core secrets", () => {
    const flags = parseSelftestArgs(["--live", "--only", "secrets,turnstile"]);
    expect("error" in flags).toBe(false);
    if (!("error" in flags)) {
      expect(planSelftest(flags).map((entry) => entry.id)).toEqual(["turnstile", "core-secrets"]);
    }
    expect(parseSelftestArgs(["--only", "nope"])).toHaveProperty("error");
  });
});

describe("setup selftest flags and target", () => {
  it("parses flags (after bun's --) and rejects unknown ones", () => {
    expect(parseSelftestArgs(["--", "--live", "--yes", "--json"])).toEqual({
      live: true,
      fromNothing: false,
      yes: true,
      json: true,
      includeCoreSecrets: false,
      only: null,
    });
    expect(parseSelftestArgs(["--production"])).toHaveProperty("error");
    expect(parseSelftestArgs(["--include-core-secrets"])).toHaveProperty("error");
  });

  it("--from-nothing is the whole cycle: it takes only --yes, --admin and --with", () => {
    expect(
      parseSelftestArgs(["--", "--from-nothing", "--yes", "--admin", "a@b.co", "--with", "none"]),
    ).toMatchObject({ fromNothing: true, yes: true, live: false });
    expect(parseSelftestArgs(["--from-nothing", "--live"])).toHaveProperty("error");
    expect(parseSelftestArgs(["--from-nothing", "--only", "mcp"])).toHaveProperty("error");
  });

  it("touches a deployed target only with --live, and never with a local REMY_ID_URL", () => {
    const prod = "https://remy-id.example.com";
    expect(targetError({ live: false }, prod, true, "production")).toContain("--live");
    expect(targetError({ live: false }, prod, true, "production")).toContain("production");
    expect(targetError({ live: true }, prod, true, "production")).toBeNull();
    expect(targetError({ live: false }, "http://localhost:5174", false, "staging")).toBeNull();
    expect(targetError({ live: true }, "http://localhost:5174", false, "staging")).toContain(
      "REMY_ID_URL",
    );
  });
});

describe("Turnstile siteverify verdicts", () => {
  it("a live secret only gets the dummy token refused", () => {
    expect(
      classifyTurnstileSiteverify({ success: false, "error-codes": ["invalid-input-response"] }),
    ).toBe("valid");
  });

  it("a deleted widget's secret is refused", () => {
    expect(
      classifyTurnstileSiteverify({ success: false, "error-codes": ["invalid-input-secret"] }),
    ).toBe("invalid");
    expect(
      classifyTurnstileSiteverify({ success: false, "error-codes": ["missing-input-secret"] }),
    ).toBe("invalid");
  });

  it("anything else is unknown, never valid", () => {
    expect(classifyTurnstileSiteverify({ success: false, "error-codes": ["internal-error"] })).toBe(
      "unknown",
    );
    expect(classifyTurnstileSiteverify(null)).toBe("unknown");
    expect(classifyTurnstileSiteverify({ success: true })).toBe("unknown");
  });
});
