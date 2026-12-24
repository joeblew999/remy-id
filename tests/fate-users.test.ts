// The fate GUI prototype (plans/fate-gui.md) over the oRPC router: the fate server's reads and
// writes go through the same procedures, scopes and audit as /api/rpc, the CLI and MCP, and fate
// masks every answer to the fields the client selected.
import { createFateFetchHandler, createLiveEventBus } from "@nkzw/fate/server";
import { describe, expect, it } from "vite-plus/test";
import type { RpcContext } from "../src/app/rpc";
import { fateContextFor } from "../src/fate/context";
import { createRemyFateServer } from "../src/fate/server";
import { asAnonymous, asSession } from "./_callers";
import { exec, row, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });

interface FateResult {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}

/** The operations these tests send (fate's `FateOperation`, narrowed to this page). */
interface Operation {
  id: string;
  kind: "list" | "mutation";
  name: string;
  type?: string;
  args?: { search: string };
  input?: { userId: string };
  select: Array<string>;
}

/** fate's wire protocol (version 4), answered by a fate server whose context is `caller`. */
function fateAs(caller: RpcContext) {
  const server = createRemyFateServer({
    context: async () => fateContextFor(caller),
    live: createLiveEventBus(),
  });
  const handle = createFateFetchHandler(server);
  return async (operations: Array<Operation>): Promise<Array<FateResult>> => {
    const response = await handle(
      new Request("http://localhost/fate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 4, operations }),
      }),
    );
    const body: { results: Array<FateResult> } = await response.json();
    return body.results;
  };
}

async function seedUser(id: string, email: string, sessions: number): Promise<void> {
  const now = Date.now();
  await exec(
    fx.db,
    "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
    id,
    email,
    email,
    now,
    now,
  );
  for (let i = 0; i < sessions; i++) {
    await exec(
      fx.db,
      "INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)",
      `${id}-session-${i}`,
      now + 3_600_000,
      `${id}-token-${i}`,
      now,
      now,
      id,
    );
  }
}

const LIST: Operation = {
  id: "list",
  kind: "list",
  name: "adminUsers",
  args: { search: "" },
  select: ["id", "email", "activeSessions"],
};

describe("fate users prototype", () => {
  it("lists users through users.list, masked to the selected fields", async () => {
    await seedUser("u-ada", "ada@example.test", 2);
    const [result] = await fateAs(asSession(ADMIN, fx.env))([LIST]);
    expect(result.ok).toBe(true);
    expect(result.data).toEqual({
      items: [
        {
          cursor: "u-ada",
          node: { id: "u-ada", email: "ada@example.test", activeSessions: 2 },
        },
      ],
      pagination: { hasNext: false, hasPrevious: false },
    });
  });

  it("refuses what the router refuses: anonymous and non-staff callers", async () => {
    const [anonymous] = await fateAs(asAnonymous(fx.env))([LIST]);
    expect(anonymous.error?.code).toBe("UNAUTHORIZED");
    const [member] = await fateAs(asSession("member@example.test", fx.env))([LIST]);
    expect(member.error?.code).toBe("FORBIDDEN");
  });

  it("revokes sessions through users.revokeSessions and answers with the refreshed row", async () => {
    await seedUser("u-bo", "bo@example.test", 2);
    const [result] = await fateAs(asSession(ADMIN, fx.env))([
      {
        id: "revoke",
        kind: "mutation",
        name: "users.revokeSessions",
        type: "SessionRevocation",
        input: { userId: "u-bo" },
        select: ["id", "sessions", "user.id", "user.activeSessions"],
      },
    ]);
    expect(result.data).toEqual({
      id: "u-bo",
      sessions: 2,
      user: { id: "u-bo", activeSessions: 0 },
    });
    expect(await row(fx.db, "SELECT COUNT(*) AS n FROM session WHERE userId = ?", "u-bo")).toEqual({
      n: 0,
    });
    expect(
      await row(
        fx.db,
        "SELECT action, target FROM audit_log WHERE action = 'user.sessions_revoked'",
      ),
    ).toEqual({ action: "user.sessions_revoked", target: "bo@example.test" });
  });

  it("refuses a non-staff write without touching the sessions", async () => {
    await seedUser("u-cy", "cy@example.test", 1);
    const [result] = await fateAs(asSession("member@example.test", fx.env))([
      {
        id: "revoke",
        kind: "mutation",
        name: "users.revokeSessions",
        type: "SessionRevocation",
        input: { userId: "u-cy" },
        select: ["id", "sessions"],
      },
    ]);
    expect(result.error?.code).toBe("FORBIDDEN");
    expect(await row(fx.db, "SELECT COUNT(*) AS n FROM session WHERE userId = ?", "u-cy")).toEqual({
      n: 1,
    });
  });
});
