// Plans always say what state they are in (AGENTS.md, plans/README.md): every plan has a status line,
// plans/README.md lists every plan with the same state, and a done plan has no unticked items left.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const PLANS_DIR = join(import.meta.dirname, "..", "plans");
const STATES = ["proposed", "agreed", "building", "parked", "done"] as const;
type PlanState = (typeof STATES)[number];

interface Plan {
  file: string;
  state: PlanState | null;
  text: string;
}

function isPlanState(value: string): value is PlanState {
  return (STATES as ReadonlyArray<string>).includes(value);
}

function readPlans(): Array<Plan> {
  return readdirSync(PLANS_DIR)
    .filter((file) => file.endsWith(".md") && file !== "README.md")
    .map((file) => {
      const text = readFileSync(join(PLANS_DIR, file), "utf8");
      const head = text.split("\n").slice(0, 12).join("\n");
      const match = /^Status: \*\*([a-z]+)\*\*/m.exec(head);
      const state = match?.[1] && isPlanState(match[1]) ? match[1] : null;
      return { file, state, text };
    });
}

/** `| [name](file.md) | state | … |` rows of plans/README.md, keyed by file. */
function readIndex(): Map<string, string> {
  const rows = new Map<string, string>();
  const readme = readFileSync(join(PLANS_DIR, "README.md"), "utf8");
  for (const line of readme.split("\n")) {
    const match = /^\|\s*\[[^\]]+\]\(([^)]+\.md)\)\s*\|\s*([a-z]+)\s*\|/.exec(line);
    if (match?.[1] && match[2]) {
      rows.set(match[1], match[2]);
    }
  }
  return rows;
}

const plans = readPlans();
const index = readIndex();

describe("plans say what state they are in", () => {
  it.each(plans.map((plan) => [plan.file, plan] as const))(
    "%s has a status line with a known state",
    (file, plan) => {
      expect(
        plan.state,
        `plans/${file}: add "Status: **<${STATES.join("|")}>** — <what's left>" under the title`,
      ).not.toBeNull();
    },
  );

  it.each(plans.map((plan) => [plan.file, plan] as const))(
    "%s is listed in plans/README.md with the same state",
    (file, plan) => {
      expect(
        index.get(file),
        `plans/README.md: add or fix the row "| [${file}](${file}) | ${plan.state ?? "?"} | … |"`,
      ).toBe(plan.state);
    },
  );

  it("plans/README.md lists no plan that doesn't exist", () => {
    const files = new Set(plans.map((plan) => plan.file));
    expect([...index.keys()].filter((file) => !files.has(file))).toEqual([]);
  });

  it.each(plans.filter((plan) => plan.state === "done").map((plan) => [plan.file, plan] as const))(
    "done plan %s has no unticked items",
    (file, plan) => {
      const open = plan.text.split("\n").filter((line) => /^\s*[-*] \[ \]/.test(line));
      expect(open, `plans/${file}: finish these or move them to an active plan`).toEqual([]);
    },
  );
});
