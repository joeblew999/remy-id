// The walk's optional steps (cli/setup-walk.ts) and how flags answer them up front, so an unattended
// run never waits on a question: `--with google,apple,access,alerts` sets the named ones up and skips the
// rest (`all`, `none`), `--without apple` skips the named ones and still asks about the others. A
// step no flag answers is asked in a terminal; with no terminal the run stops at once and names the
// flag. No I/O here: tests load it.

export const OPTIONAL_STEPS = ["google", "apple", "access", "alerts"] as const;
export type OptionalStep = (typeof OPTIONAL_STEPS)[number];

/** Each optional step's question, as the walk asks it. */
export const OPTIONAL_QUESTION: Readonly<Record<OptionalStep, string>> = {
  google: "Set up Sign in with Google now?",
  apple: "Set up Sign in with Apple now?",
  access: "Put Cloudflare Access in front of Admin now?",
  alerts: "Send health alerts to a webhook too (beside the staff email) now?",
};

/** What the flags answered: true (set it up), false (skip it); absent steps are asked. */
export type WalkChoices = Readonly<Partial<Record<OptionalStep, boolean>>>;

function isOptionalStep(name: string): name is OptionalStep {
  return (OPTIONAL_STEPS as ReadonlyArray<string>).includes(name);
}

function names(flag: string, raw: string): Array<OptionalStep> | { error: string } {
  const words = raw
    .split(",")
    .map((word) => word.trim().toLowerCase())
    .filter(Boolean);
  if (words.includes("all")) {
    return [...OPTIONAL_STEPS];
  }
  if (words.includes("none")) {
    return [];
  }
  const unknown = words.filter((word) => !isOptionalStep(word));
  if (words.length === 0 || unknown.length > 0) {
    return {
      error: `${flag} takes ${OPTIONAL_STEPS.join(", ")}, all or none${unknown.length > 0 ? `, not ${unknown.join(", ")}` : ""}`,
    };
  }
  return words.filter(isOptionalStep);
}

/**
 * The answers `--with <steps>` and `--without <steps>` give. With `--with`, every step it doesn't
 * name is skipped (as `--with none` skips them all); `--without` only skips the steps it names.
 */
export function parseWalkChoices(
  withRaw: string | undefined,
  withoutRaw: string | undefined,
): WalkChoices | { error: string } {
  const chosen = withRaw === undefined ? null : names("--with", withRaw);
  const skipped = withoutRaw === undefined ? null : names("--without", withoutRaw);
  if (chosen && "error" in chosen) {
    return chosen;
  }
  if (skipped && "error" in skipped) {
    return skipped;
  }
  const both = (chosen ?? []).filter((step) => (skipped ?? []).includes(step));
  if (both.length > 0) {
    return { error: `${both.join(", ")} is in both --with and --without: pick one` };
  }
  const answers: Partial<Record<OptionalStep, boolean>> = {};
  for (const step of OPTIONAL_STEPS) {
    if (chosen?.includes(step)) {
      answers[step] = true;
    } else if (skipped?.includes(step) || chosen) {
      answers[step] = false;
    }
  }
  return answers;
}

/** The flags that answer one optional step up front. */
export function choiceFlags(step: OptionalStep): string {
  return `--with ${step} or --without ${step}`;
}
