// The audit door (plans/void-follow-ups.md item 2, after Void's executeAuditedMutation): every
// write and destructive procedure writes a `pending` audit row before its handler runs, then closes
// it `success` or `failed` with the oRPC code, the same for /api/rpc (Web, CLI), /api/mcp and the
// REST face (server/app/rpc.ts). A refused caller writes nothing; a row that can't be written stops the
// change. The target comes from the procedure's own declaration (server/contract/access.ts `audits`).
import { call } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { serveRest } from "../server/app/rest-face";
import { router } from "../server/app/router";
import { isAuditedRule } from "../server/app/rpc";
import { getAccessRule, getAuditTarget } from "../server/contract/access";
import { ADMIN_SIG_HEADER, ADMIN_TS_HEADER } from "../server/lib/admin/admin-signature";
import { contractProcedures } from "../server/lib/admin/mcp-tools";
import { toBase64Url } from "./_bytes";
import { asAnonymous, asSession, asSignedCli, asToken } from "./_callers";
import { exec, row, rows, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const MEMBER = "member@example.test";
const SECRET = "audit-door-test-secret";
const WEB = { redirectUris: ["https://door.example.test/cb"] };

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });

interface AuditRow {
  action: string;
  actorEmail: string | null;
  target: string | null;
  detail: string | null;
  status: string;
  code: string | null;
  procedure: string | null;
}

function auditRows(): Promise<Array<AuditRow>> {
  return rows<AuditRow>(
    fx.db,
    "SELECT action, actorEmail, target, detail, status, code, procedure FROM audit_log ORDER BY rowid",
  );
}

async function clientExists(clientId: string): Promise<boolean> {
  return (
    (await row(fx.db, "SELECT clientId FROM oauthClient WHERE clientId = ?", clientId)) !== null
  );
}

/** Runs `fn` with SQL objects that exist only for this test (a reset may keep schema objects). */
async function withSql(
  create: ReadonlyArray<string>,
  drop: ReadonlyArray<string>,
  fn: () => Promise<void>,
): Promise<void> {
  for (const statement of create) {
    await exec(fx.db, statement);
  }
  try {
    await fn();
  } finally {
    for (const statement of drop) {
      await exec(fx.db, statement);
    }
  }
}

describe("every write procedure declares its audit target (unity)", () => {
  const procedures = contractProcedures();

  it("each write and destructive procedure names one, and no read procedure does", () => {
    for (const { path, procedure } of procedures) {
      const audited = isAuditedRule(getAccessRule(procedure));
      const target = getAuditTarget(procedure);
      expect(target !== undefined, `${path}: ${audited ? "missing" : "unexpected"} audits()`).toBe(
        audited,
      );
    }
    expect(procedures.filter((p) => isAuditedRule(getAccessRule(p.procedure))).length).toBe(34);
  });

  it("names a field the procedure's input has, or something fixed, or the caller", () => {
    for (const { path, procedure } of procedures) {
      const target = getAuditTarget(procedure);
      if (!target || !("input" in target)) {
        continue;
      }
      const schemas: ReadonlyArray<unknown> = procedure["~orpc"].inputSchemas ?? [];
      const fields = schemas.flatMap((schema) =>
        typeof schema === "object" &&
        schema !== null &&
        "shape" in schema &&
        typeof schema.shape === "object" &&
        schema.shape !== null
          ? Object.keys(schema.shape)
          : [],
      );
      expect(fields, path).toContain(target.input);
    }
  });
});

describe("the audit door", () => {
  it("writes the pending row before the change, then closes it as success (one row)", async () => {
    // A trail of what happened, in order: the audit row's insert and update, and the change.
    await withSql(
      [
        "CREATE TABLE door_trail (n INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT)",
        "CREATE TRIGGER door_insert AFTER INSERT ON audit_log BEGIN INSERT INTO door_trail (what) VALUES ('audit ' || NEW.status); END",
        "CREATE TRIGGER door_update AFTER UPDATE ON audit_log BEGIN INSERT INTO door_trail (what) VALUES ('audit ' || OLD.status || ' -> ' || NEW.status); END",
        "CREATE TRIGGER door_change AFTER INSERT ON oauthClient BEGIN INSERT INTO door_trail (what) VALUES ('client created'); END",
      ],
      [
        "DROP TRIGGER door_insert",
        "DROP TRIGGER door_update",
        "DROP TRIGGER door_change",
        "DROP TABLE door_trail",
      ],
      async () => {
        await call(
          router.clients.register,
          { clientId: "door-app", name: "Door App", ...WEB },
          { context: asSignedCli(fx.env) },
        );
        expect(
          (await rows<{ what: string }>(fx.db, "SELECT what FROM door_trail ORDER BY n")).map(
            (r) => r.what,
          ),
        ).toEqual(["audit pending", "client created", "audit pending -> success"]);
      },
    );
    expect(await auditRows()).toEqual([
      {
        action: "client.created",
        actorEmail: ADMIN,
        target: "door-app",
        detail: "Registered web client Door App",
        status: "success",
        code: null,
        procedure: "clients.register",
      },
    ]);
  });

  it("takes the target from the output when the input leaves the declared field out", async () => {
    const { clientId } = await call(
      router.clients.register,
      { name: "Made Up", ...WEB },
      { context: asSignedCli(fx.env) },
    );
    expect(await auditRows()).toMatchObject([{ target: clientId, status: "success" }]);
  });

  it("names the caller for account procedures with nothing else to name", async () => {
    const context = asSession(MEMBER, fx.env, {
      userId: "u-member",
      request: new Request("http://localhost/api/rpc/account/setLocale", {
        method: "POST",
        headers: { origin: "http://localhost" },
      }),
    });
    await exec(
      fx.db,
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u-member', 'M', ?, 1, 0, 0)",
      MEMBER,
    );
    await call(router.account.setLocale, { locale: "th" }, { context });
    expect(await auditRows()).toEqual([
      {
        action: "account.setLocale",
        actorEmail: MEMBER,
        target: "u-member",
        detail: null,
        status: "success",
        code: null,
        procedure: "account.setLocale",
      },
    ]);
  });

  it("closes a domain error as failed with its oRPC code and the words the caller saw", async () => {
    const context = asSignedCli(fx.env);
    await expect(
      call(router.clients.update, { clientId: "nope", name: "X" }, { context }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      call(
        router.clients.register,
        { clientId: "bad", name: "Bad", redirectUris: ["ftp://x"] },
        {
          context,
        },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await auditRows()).toEqual([
      {
        action: "clients.update",
        actorEmail: ADMIN,
        target: "nope",
        detail: "Client not found: nope",
        status: "failed",
        code: "NOT_FOUND",
        procedure: "clients.update",
      },
      expect.objectContaining({
        action: "clients.register",
        target: "bad",
        status: "failed",
        code: "BAD_REQUEST",
      }),
    ]);
    expect(await clientExists("bad")).toBe(false);
  });

  it("writes nothing for a refused caller: authorize runs first", async () => {
    const input = { clientId: "door-app", name: "Door App", ...WEB };
    const refused = [
      asAnonymous(fx.env),
      asSession(MEMBER, fx.env),
      // A staff session's write from another site (CSRF).
      asSession(ADMIN, fx.env, {
        request: new Request("http://localhost/api/rpc/clients/register", {
          method: "POST",
          headers: { origin: "https://evil.example" },
        }),
      }),
      // An MCP token: clients:write never rides on a token.
      asToken(ADMIN, ["clients:read", "clients:delete"], fx.env),
    ];
    for (const context of refused) {
      await expect(call(router.clients.register, input, { context })).rejects.toBeDefined();
    }
    expect(await auditRows()).toEqual([]);
    expect(await clientExists("door-app")).toBe(false);
  });

  it("refuses the change when its pending row can't be written (fail closed)", async () => {
    await withSql(
      [
        "CREATE TRIGGER door_down BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log down'); END",
      ],
      ["DROP TRIGGER door_down"],
      async () => {
        await expect(
          call(
            router.clients.register,
            { clientId: "door-app", name: "Door App", ...WEB },
            { context: asSignedCli(fx.env) },
          ),
        ).rejects.toMatchObject({
          code: "INTERNAL_SERVER_ERROR",
          message: "The audit log could not record this change, so it was not made.",
        });
      },
    );
    expect(await clientExists("door-app")).toBe(false);
    expect(await auditRows()).toEqual([]);
  });

  it("keeps a change whose row can't be closed, and leaves the row pending (the sign to look)", async () => {
    await withSql(
      [
        "CREATE TRIGGER door_stuck BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log stuck'); END",
      ],
      ["DROP TRIGGER door_stuck"],
      async () => {
        const result = await call(
          router.clients.register,
          { clientId: "door-app", name: "Door App", ...WEB },
          { context: asSignedCli(fx.env) },
        );
        expect(result.outcome).toBe("created");
      },
    );
    expect(await clientExists("door-app")).toBe(true);
    expect(await auditRows()).toMatchObject([
      { action: "clients.register", target: "door-app", status: "pending", detail: null },
    ]);
  });

  it("puts nested domain events on the one row: the outer event names it", async () => {
    await exec(
      fx.db,
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u-bo', 'Bo', 'bo@example.test', 1, 0, 0)",
    );
    await call(
      router.users.disable,
      { userId: "u-bo" },
      { context: { ...asSignedCli(fx.env), auth: undefined } },
    );
    const [only, ...rest] = await auditRows();
    expect(rest).toEqual([]);
    expect(only).toMatchObject({
      action: "user.disabled",
      target: "u-bo",
      status: "success",
      procedure: "users.disable",
    });
    // The sessions it revoked on the way are in the words, not a row of their own.
    expect(only.detail).toContain("Revoked 0 sessions");
    expect(only.detail).toContain("Disabled bo@example.test everywhere");
  });

  it("never reads more of the input than the declared field", async () => {
    await call(
      router.clients.register,
      { clientId: "door-app", name: "Secretive name", ...WEB, eventsUri: "https://door.test/e" },
      { context: asSignedCli(fx.env) },
    );
    const [audited] = await auditRows();
    expect(audited.target).toBe("door-app");
    expect(JSON.stringify(audited)).not.toContain("https://door.example.test/cb");
  });
});

/** A POST /api/clients signed with the legacy `${ts}.${body}` HMAC. */
async function signed(body: unknown, secret = SECRET): Promise<Request> {
  const raw = JSON.stringify(body);
  const ts = String(Date.now());
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${raw}`));
  return new Request("http://localhost/api/clients", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [ADMIN_TS_HEADER]: ts,
      [ADMIN_SIG_HEADER]: toBase64Url(new Uint8Array(sig)),
    },
    body: raw,
  });
}

function rest(request: Request): Promise<Response> {
  return fx.run(() =>
    serveRest("/api/clients", request, { ...fx.env, BETTER_AUTH_SECRET: SECRET }),
  );
}

describe("the audit door through the REST face (POST /api/clients, legacy HMAC)", () => {
  it("records success, a domain failure, and nothing for a refused signature", async () => {
    const created = await rest(await signed({ clientId: "rest-app", name: "Rest App", ...WEB }));
    expect(created.status).toBe(201);
    const failed = await rest(
      await signed({ clientId: "rest-bad", name: "Bad", redirectUris: ["ftp://x"] }),
    );
    expect(failed.status).toBe(400);
    const refused = await rest(
      await signed({ clientId: "rest-x", name: "X", ...WEB }, "not-the-secret"),
    );
    expect(refused.status).toBe(401);

    expect(await auditRows()).toEqual([
      {
        action: "client.created",
        actorEmail: "cli/hmac",
        target: "rest-app",
        detail: "Registered web client Rest App",
        status: "success",
        code: null,
        procedure: "clients.register",
      },
      expect.objectContaining({
        action: "clients.register",
        actorEmail: "cli/hmac",
        target: "rest-bad",
        status: "failed",
        code: "BAD_REQUEST",
        procedure: "clients.register",
      }),
    ]);
  });
});
