// Pure unit tests for environment teardown ordering, protection rules, and helper parsing
// (cli/environment-plan.ts, cli/environment.ts).
import { describe, expect, it } from "vite-plus/test";
import type { CfApi } from "../cli/cloudflare/cloudflare-api";
import { findWorkersDevSubdomain, secretNamesIn } from "../cli/cloudflare/environment";
import type { StepReport } from "../cli/cloudflare/environment";
import {
  ENVIRONMENT_REMOVE_ORDER,
  ENVIRONMENT_SETUP_ORDER,
  removeAll,
} from "../cli/cloudflare/environment-plan";
import type { RemovableStep } from "../cli/cloudflare/environment-plan";
import { ACME_PRODUCTION, ACME_STAGING, ODD_LIVE, ODD_PRODUCTION } from "./_instance";

const STAGING = ACME_STAGING;
const PRODUCTION = ACME_PRODUCTION;

describe("remove-all (cli/environment-plan.ts)", () => {
  it("runs every item's remove in the walk's reverse order", () => {
    expect([...ENVIRONMENT_REMOVE_ORDER]).toEqual(
      ENVIRONMENT_SETUP_ORDER.filter((step) => step !== "vault" && step !== "smoke").reverse(),
    );
    expect(ENVIRONMENT_REMOVE_ORDER[0]).toBe("apps");
    expect(ENVIRONMENT_REMOVE_ORDER.at(-2)).toBe("deploy");
    expect(ENVIRONMENT_REMOVE_ORDER.at(-1)).toBe("email");
  });

  it("refuses a protected environment outright, before asking or removing anything", async () => {
    for (const target of [PRODUCTION, ODD_LIVE]) {
      const ran: Array<string> = [];
      const result = await removeAll(
        target,
        {
          say: () => {},
          ask: () => Promise.resolve(target.host),
          removeItem: async (id) => {
            ran.push(id);
            return [];
          },
          leftovers: async () => [],
        },
        { yes: true, keepData: false },
      );
      expect(result.ok, target.name).toBe(false);
      expect(result.refused).toContain(`${target.name}`);
      expect(result.refused).toContain("protected");
      expect(ran).toEqual([]);
    }
  });

  it("removes an unprotected environment whatever its name (one called production too)", async () => {
    const ran: Array<string> = [];
    const result = await removeAll(
      ODD_PRODUCTION,
      {
        say: () => {},
        ask: () => Promise.resolve(ODD_PRODUCTION.host),
        removeItem: async (id) => {
          ran.push(id);
          return [];
        },
        leftovers: async () => [],
      },
      { yes: false, keepData: false },
    );
    expect(result.ok).toBe(true);
    expect(ran).toEqual([...ENVIRONMENT_REMOVE_ORDER]);
  });

  it("shows the list, needs the target's address typed (--yes skips only that), then runs in order", async () => {
    const log: Array<string> = [];
    const ran: Array<RemovableStep> = [];
    const plan = {
      say: (line: string) => log.push(line),
      removeItem: async (id: RemovableStep): Promise<Array<StepReport>> => {
        ran.push(id);
        return [{ what: id, outcome: "removed", detail: "" }];
      },
      leftovers: async () => [],
    };
    const asked: Array<string> = [];
    for (const answer of ["staging", STAGING.name, `${STAGING.host}x`, ""]) {
      const cancelled = await removeAll(
        STAGING,
        {
          ...plan,
          ask: (question: string) => {
            asked.push(question);
            return Promise.resolve(answer);
          },
        },
        { yes: false, keepData: false },
      );
      expect(cancelled.ok, answer).toBe(false);
    }
    expect(ran).toEqual([]);
    expect(log.join("\n")).toContain(STAGING.kvTitle);
    expect(asked[0]).toContain(`Type the environment's address (${STAGING.host})`);

    const done = await removeAll(
      STAGING,
      { ...plan, ask: () => Promise.resolve(` ${STAGING.host.toUpperCase()} `) },
      { yes: false, keepData: false },
    );
    expect(done.ok).toBe(true);
    expect(ran).toEqual([...ENVIRONMENT_REMOVE_ORDER]);
  });

  it("keeps going past a failed item and reports it, and fails on anything left", async () => {
    const result = await removeAll(
      STAGING,
      {
        say: () => {},
        ask: () => Promise.resolve(""),
        removeItem: async (id) => {
          if (id === "google") {
            throw new Error("console step not done");
          }
          return [];
        },
        leftovers: async () => [
          { where: "Cloudflare", what: "queue acme-id-staging-notices" },
          { where: "Cloudflare", what: "Workers Logs", expected: true },
        ],
      },
      { yes: true, keepData: false },
    );
    expect(result.ran).toEqual([...ENVIRONMENT_REMOVE_ORDER]);
    expect(result.steps).toContainEqual(
      expect.objectContaining({ what: "google", outcome: "failed" }),
    );
    expect(result.ok).toBe(false);
  });
});

function noting(ran: Array<string>) {
  return {
    say: () => {},
    ask: () => Promise.resolve(""),
    removeItem: async (id: RemovableStep): Promise<Array<StepReport>> => {
      ran.push(id);
      return [];
    },
    leftovers: async () => [],
  };
}

describe("remove-all backs the data up first (cli/backup.ts)", () => {
  it("backs up before the first remove, and removes nothing when the backup fails", async () => {
    const ran: Array<string> = [];
    const saved = await removeAll(
      STAGING,
      {
        ...noting(ran),
        backup: async () => {
          ran.push("backup");
          return { ok: true, detail: "saved" };
        },
      },
      { yes: true, keepData: false },
    );
    expect(saved.ok).toBe(true);
    expect(ran).toEqual(["backup", ...ENVIRONMENT_REMOVE_ORDER]);

    const none: Array<string> = [];
    const failed = await removeAll(
      STAGING,
      { ...noting(none), backup: async () => ({ ok: false, problem: "HTTP 500" }) },
      { yes: true, keepData: false },
    );
    expect(failed.ok).toBe(false);
    expect(failed.refused).toContain("--no-backup");
    expect(none).toEqual([]);
  });

  it("skips the backup when the data is kept", async () => {
    const ran: Array<string> = [];
    await removeAll(
      STAGING,
      {
        ...noting(ran),
        backup: async () => {
          ran.push("backup");
          return { ok: true, detail: "saved" };
        },
      },
      { yes: true, keepData: true },
    );
    expect(ran).toEqual([...ENVIRONMENT_REMOVE_ORDER]);
  });
});

function answeringApi(result: unknown, okay = true): CfApi {
  return {
    account: "acct",
    request: async () => ({
      ok: okay,
      status: okay ? 200 : 403,
      result,
      errors: "",
      totalPages: 1,
    }),
  };
}

describe("workers.dev subdomain and void secret list parsing", () => {
  it("asks Cloudflare for the account's workers.dev subdomain", async () => {
    expect(await findWorkersDevSubdomain(answeringApi({ subdomain: "acme" }))).toBe("acme");
    expect(await findWorkersDevSubdomain(answeringApi({ subdomain: "" }))).toBeNull();
    expect(await findWorkersDevSubdomain(answeringApi(null, false))).toBeNull();
  });

  it("reads the names out of Void's box", () => {
    expect(secretNamesIn("│ Secrets\n│  BETTER_AUTH_SECRET\n│  ADMIN_EMAILS\n└ 2 secrets")).toEqual(
      ["BETTER_AUTH_SECRET", "ADMIN_EMAILS"],
    );
  });
});
