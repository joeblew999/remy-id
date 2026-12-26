// The 5 operator commands on `remy-id` (and `package.json`), apart from the rest of the command
// table (cli/lib/remy-id-commands.ts) because they read no instance: the binary prints them
// before it has found an instance file (cli/remy-id.ts). No Bun-only APIs: tests load it.

export const COMMAND_NAMES = ["setup", "status", "admin", "deploy", "logs"] as const;
export type CommandName = (typeof COMMAND_NAMES)[number];

export const COMMAND_SUMMARIES: Readonly<Record<CommandName, string>> = {
  setup: "Install, configure, or tear down a Remy ID target (from nothing or one item)",
  status: "Check a live target: health, OIDC/JWKS, default-deny security, headers, and Turnstile",
  admin: "Manage apps, OAuth clients, users, audit log, and signing keys",
  deploy: "Deploy the Worker (staging or production) with gate and live status check",
  logs: "Read Cloudflare Workers Logs for a target (last 7 days)",
};

/** `remy-id init`: writes a starter remy-id.instance.json when run explicitly. */
export const INIT_SUMMARY =
  "Write a starter remy-id.instance.json here (your domain and environments)";
