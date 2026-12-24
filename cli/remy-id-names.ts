// The remy-id commands' names and one-line summaries, apart from the rest of the command table
// (cli/remy-id-commands.ts) because they read no instance: the binary prints them, with how to make
// an instance file, before it has found one (cli/remy-id.ts). No Bun-only APIs: tests load it.

export const COMMAND_NAMES = ["setup", "doctor", "admin", "smoke", "logs", "deploy"] as const;
export type CommandName = (typeof COMMAND_NAMES)[number];

export const COMMAND_SUMMARIES: Readonly<Record<CommandName, string>> = {
  setup: "Take a target from nothing to fully set up, or set up and remove one item",
  doctor: "Report what is set up on a target, and the next command to run",
  admin: "Manage apps, OAuth clients, users, the audit log and signing keys (as /admin does)",
  smoke: "Check a live target from outside, as an app and a person would",
  logs: "Read the target's logs (Cloudflare Workers Logs, the last 7 days)",
  deploy: "Build and deploy the Worker, after the gate (in a Remy ID checkout)",
};

/** `remy-id init`: it needs no instance (it writes one) and no target. */
export const INIT_SUMMARY =
  "Write a starter remy-id.instance.json here (your domain and environments)";
