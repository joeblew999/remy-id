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

| Plan                                                 | State    | What's left / waits on                                                                                                                               |
| ---------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| [scopes.md](scopes.md)                               | parked   | Scopes on the oRPC contract, one access check, account procedures, REST face, MCP by scope. Step 12 (delete legacy REST) from 2027-01-06.            |
| [apps-on-remy-id.md](apps-on-remy-id.md)             | building | Shared client, `idp_hint`, "add app" and token exchange built; left: each app's real ids, phone runs. Social next, then Remotion.                    |
| [remy-sport-on-remy-id.md](remy-sport-on-remy-id.md) | building | Remy ID side: gaps 1–6, N1 deployed; N2, N3 built (deploy pending). Audit: not ready — Remy Sport moves only when every gate is ticked and you say.  |
| [mobile-sign-in.md](mobile-sign-in.md)               | building | Phones: sheet everywhere + native Apple on iPhone; token exchange, "add app", Apple revoke retry built (fakes); left: day 7, phone runs, Remy Sport. |

## Done

| Plan                                           | State | What it delivered                                                                                                                       |
| ---------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [alignment.md](alignment.md)                   | done  | CLI ↔ Web ↔ MCP over the oRPC contract; decisions D1–D12 (2026-12-23), cited by the code.                                               |
| [identity-lifecycle.md](identity-lifecycle.md) | done  | Disable/enable/delete identities and tell the apps (RFC 8417 notices, retries); deployed 2026-12-23.                                    |
| [languages.md](languages.md)                   | done  | 27 languages on every page people see, and the `locale` claim; deployed 2026-12-23.                                                     |
| [native-apps.md](native-apps.md)               | done  | Native (public PKCE) sign-in, proven with Tauri; native clients ask for consent; the `http://localhost` web-redirect rule (2026-12-23). |

The first rollout (scaffold, Better Auth, D1 migration, screens, deploy, first client) is finished; the order in
which the other Remy apps connect is in [apps-on-remy-id.md](apps-on-remy-id.md).
