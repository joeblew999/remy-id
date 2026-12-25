# Plans

How plans work (rule in AGENTS.md; `tests/plans.test.ts` fails when this index and the plans disagree):

- Every plan starts with `Status: **<state>** — <what's left, or what it waits on>`. States: **proposed** (not
  agreed yet), **agreed** (the owner said yes; not started), **building**, **parked** (waits on a named thing or
  date), **done**.
- This index lists every plan with the same state. A change that moves a plan's state updates both.
- **Closing a plan:** set it to done in the change that finishes it. Every open item is either done or moved to a
  named active plan — never left dangling. Its status line says what it delivered. Done plans stay where they are,
  because the code cites their decisions.
- A plan replaced by another is deleted (git keeps it); the new plan says what it replaces.

## Active

| Plan                                                 | State    | What's left / waits on                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [apps-on-remy-id.md](apps-on-remy-id.md)             | building | Shared client, `idp_hint`, "add app" and token exchange built; left: each app's real ids, phone runs. Social next, then Remotion.                                                                                                                                                               |
| [remy-sport-on-remy-id.md](remy-sport-on-remy-id.md) | building | Remy ID side: gaps 1–6, N1 deployed; N2 (dormant), N3 deployed. Audit: not ready — Remy Sport moves only when every gate is ticked and you say.                                                                                                                                                 |
| [mobile-sign-in.md](mobile-sign-in.md)               | building | Phones: sheet + native Apple on iPhone; token exchange, "add app", Apple revoke retry, account linking built (fakes); left: day 7, phone runs, Sport                                                                                                                                            |
| [void-follow-ups.md](void-follow-ups.md)             | agreed   | What's left after the move to Void's way: enforce the CSP, three filed Void issues to watch, the audit door's follow-ups, scopes.md's leftovers.                                                                                                                                                |
| [observability.md](observability.md)                 | building | Log lines at the doors (`src/lib/log.ts`), invocation logs off, traces at 1%, `bun run logs`. Left: deploy, the owner's read-only token, a week's ingestion check.                                                                                                                              |
| [metrics-and-keys.md](metrics-and-keys.md)           | building | Analytics Engine metrics, the health job that emails staff, key rotation and `keys.revoke` built. Left: deploy, the admin-page UI, a read-only Analytics token.                                                                                                                                 |
| [fate-gui.md](fate-gui.md)                           | parked   | fate for the GUI: decided against for now (loaders instead); prototype kept on the `fate-prototype` branch. Look again when pages share records or staff want live lists.                                                                                                                       |
| [environments.md](environments.md)                   | done     | Target runner, names by convention, ids by name, the walk and remove-all; proven for real on staging: nothing left, rebuilt from nothing, smoke passed.                                                                                                                                         |
| [admin-access.md](admin-access.md)                   | building | Cloudflare Access in front of Admin and the staff procedures, built on fakes; left: the owner's Zero Trust step, then the live proof on staging, then production.                                                                                                                               |
| [secrets.md](secrets.md)                             | building | Sigillo on our own Cloudflare in place of NodeWarden; Remy ID runs on it, staging proven from nothing; left: Access in front, the cut-over, the other repos.                                                                                                                                    |
| [product.md](product.md)                             | building | Remy ID as a product strangers can install, run, update and remove: settings not constants, any secrets store (env by default), a `remy-id` binary, `remy-id self-host` from a release, releases, docs; next in order: wave 1 (lead), wave 2 (four agents), wave 3; waits on 4 owner decisions. |
| [typed-data.md](typed-data.md)                       | done     | The data layer the way Void wants it: `void/db`, derived outputs, `createTestEnv()`/`createTestApp()`, read replicas and bookmarks; deployed 2026-12-24.                                                                                                                                        |

## Done

| Plan                                           | State | What it delivered                                                                                                                       |
| ---------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [alignment.md](alignment.md)                   | done  | CLI ↔ Web ↔ MCP over the oRPC contract; decisions D1–D12 (2026-12-23), cited by the code.                                               |
| [identity-lifecycle.md](identity-lifecycle.md) | done  | Disable/enable/delete identities and tell the apps (RFC 8417 notices, retries); deployed 2026-12-23.                                    |
| [languages.md](languages.md)                   | done  | 27 languages on every page people see, and the `locale` claim; deployed 2026-12-23.                                                     |
| [native-apps.md](native-apps.md)               | done  | Native (public PKCE) sign-in, proven with Tauri; native clients ask for consent; the `http://localhost` web-redirect rule (2026-12-23). |
| [scopes.md](scopes.md)                         | done  | Scopes on the oRPC contract, one access check, account procedures, MCP by scope; legacy REST cut to `POST /api/clients` (2026-12-24).   |

The first rollout (scaffold, Better Auth, D1 migration, screens, deploy, first client) is finished; the order in
which the other Remy apps connect is in [apps-on-remy-id.md](apps-on-remy-id.md).
