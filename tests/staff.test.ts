// Staff managed in /admin/users (plans/product.md stage 8): users.staff.list / add / remove on Void's
// local D1, through the router as /api/rpc calls it (the access middleware and the audit door
// included), and the one staff check (src/lib/staff.ts isStaff) every "is staff" decision asks.
import { call } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { router } from "../src/app/router";
import { STAFF_ADDED_MAX, staffBootstrapRefusal, userRole } from "../src/lib/admin-catalog";
import { STAFF_SELF_REMOVE_MESSAGE, STAFF_TEST_ADDRESS_MESSAGE } from "../src/lib/staff-admin";
import { isAddedStaff, isStaff, staffKey } from "../src/lib/staff";
import { asCliToken, asSession, asToken } from "./_callers";
import { exec, rows, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const NEW = "new.staff@example.com";
const OTHER = "other.staff@example.com";

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });

function env(extra: Record<string, string> = {}) {
  return { ...fx.env, ADMIN_EMAILS: ADMIN, BETTER_AUTH_SECRET: "test-only", ...extra };
}

const admin = () => asSession(ADMIN, env());

async function addUser(email: string, id = `user-${email}`) {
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
  return id;
}

function auditRows() {
  return rows<{ action: string; actorEmail: string | null; target: string | null; status: string }>(
    fx.db,
    "SELECT action, actorEmail, target, status FROM audit_log ORDER BY rowid",
  );
}

/** Whether `context` may read the users list (users:read, an admin scope). */
async function canListUsers(context: ReturnType<typeof asSession>): Promise<string> {
  return call(router.users.list, {}, { context }).then(
    () => "ok",
    (error: unknown) =>
      typeof error === "object" && error !== null && "code" in error ? String(error.code) : "error",
  );
}

describe("the one staff check", () => {
  it("is ADMIN_EMAILS, then the staff added in Admin; nobody without an address", async () => {
    expect(await isStaff(ADMIN, env())).toBe(true);
    expect(await isStaff(` ${ADMIN.toUpperCase()} `, env())).toBe(true);
    expect(await isStaff(NEW, env())).toBe(false);
    expect(await isStaff(null, env())).toBe(false);
    expect(await isStaff("", env())).toBe(false);
    await call(router.users.staff.add, { email: NEW }, { context: admin() });
    expect(await isStaff(NEW, env())).toBe(true);
    expect(await isStaff(NEW.toUpperCase(), env())).toBe(true);
    expect(await isAddedStaff(ADMIN)).toBe(false);
    expect(staffKey("  A@B.CO ")).toBe("a@b.co");
  });
});

describe("users.staff.add / remove", () => {
  it("adds and removes a person, each change audited once, and the scopes follow at once", async () => {
    await addUser(NEW);
    expect(await canListUsers(asSession(NEW, env()))).toBe("FORBIDDEN");
    expect(await canListUsers(asCliToken(NEW, env()))).toBe("FORBIDDEN");

    const added = await call(
      router.users.staff.add,
      { email: ` ${NEW} ` },
      {
        context: admin(),
      },
    );
    expect(added).toEqual({ email: NEW, outcome: "added", accessNote: null });
    expect(await canListUsers(asSession(NEW, env()))).toBe("ok");
    expect(await canListUsers(asCliToken(NEW, env()))).toBe("ok");
    // Adding again, or an ADMIN_EMAILS address, changes nothing.
    expect((await call(router.users.staff.add, { email: NEW }, { context: admin() })).outcome).toBe(
      "already",
    );
    expect(
      (await call(router.users.staff.add, { email: ADMIN }, { context: admin() })).outcome,
    ).toBe("already");

    const list = await call(router.users.staff.list, {}, { context: admin() });
    expect(list.items).toEqual([
      { email: NEW, addedBy: ADMIN, addedAt: expect.any(Number), hasAccount: true },
    ]);
    expect(list.bootstrap).toEqual([{ email: ADMIN, hasAccount: false }]);
    expect(list.added).toBe(1);
    expect(list.accessNote).toBeNull();
    // users.list marks added staff too (isAdmin stays the bootstrap list).
    const users = await call(router.users.list, {}, { context: admin() });
    const listed = users.items.find((u) => u.email === NEW);
    expect(listed).toMatchObject({ isAdmin: false, staff: true });
    expect(listed && userRole(listed)).toBe("staff");

    const removed = await call(router.users.staff.remove, { email: NEW }, { context: admin() });
    expect(removed).toEqual({ email: NEW, outcome: "removed", accessNote: null });
    expect(await canListUsers(asSession(NEW, env()))).toBe("FORBIDDEN");
    expect(await canListUsers(asCliToken(NEW, env()))).toBe("FORBIDDEN");
    expect(
      (await call(router.users.staff.remove, { email: NEW }, { context: admin() })).outcome,
    ).toBe("absent");

    expect(await auditRows()).toEqual([
      { action: "staff.added", actorEmail: ADMIN, target: NEW, status: "success" },
      { action: "staff.added", actorEmail: ADMIN, target: NEW, status: "success" },
      { action: "staff.added", actorEmail: ADMIN, target: ADMIN, status: "success" },
      { action: "staff.removed", actorEmail: ADMIN, target: NEW, status: "success" },
      { action: "staff.removed", actorEmail: ADMIN, target: NEW, status: "success" },
    ]);
  });

  it("lets added staff manage staff, but never remove ADMIN_EMAILS or themselves", async () => {
    await call(router.users.staff.add, { email: NEW }, { context: admin() });
    const asNew = asSession(NEW, env());
    expect((await call(router.users.staff.add, { email: OTHER }, { context: asNew })).outcome).toBe(
      "added",
    );
    await expect(
      call(router.users.staff.remove, { email: ADMIN }, { context: asNew }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: staffBootstrapRefusal(ADMIN) });
    await expect(
      call(router.users.staff.remove, { email: NEW }, { context: asNew }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: STAFF_SELF_REMOVE_MESSAGE });
    expect(
      (await call(router.users.staff.remove, { email: OTHER }, { context: asNew })).outcome,
    ).toBe("removed");
    // The refusals are audited as failed by the door, naming the address.
    const failed = (await auditRows()).filter((r) => r.status === "failed");
    expect(failed.map((r) => r.target)).toEqual([ADMIN, NEW]);
  });

  it("refuses a .test address, a disabled identity, and more than the most it holds", async () => {
    await expect(
      call(router.users.staff.add, { email: "someone@remy-id.test" }, { context: admin() }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: STAFF_TEST_ADDRESS_MESSAGE });

    const id = await addUser(NEW);
    await exec(
      fx.db,
      "INSERT INTO disabled_user (userId, disabledAt, disabledBy) VALUES (?, ?, ?)",
      id,
      Date.now(),
      ADMIN,
    );
    await expect(
      call(router.users.staff.add, { email: NEW }, { context: admin() }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    for (let i = 0; i < STAFF_ADDED_MAX; i++) {
      await exec(
        fx.db,
        "INSERT INTO staff_member (email, addedBy, addedAt) VALUES (?, ?, ?)",
        `p${String(i).padStart(3, "0")}@example.com`,
        ADMIN,
        i,
      );
    }
    await expect(
      call(router.users.staff.add, { email: OTHER }, { context: admin() }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await rows(fx.db, "SELECT email FROM staff_member WHERE email = ?", OTHER)).toEqual([]);
  });

  it("pages the list in address order", async () => {
    for (const email of ["c@example.com", "a@example.com", "b@example.com"]) {
      await call(router.users.staff.add, { email }, { context: admin() });
    }
    const first = await call(router.users.staff.list, { limit: 2 }, { context: admin() });
    expect(first.items.map((i) => i.email)).toEqual(["a@example.com", "b@example.com"]);
    expect(first.nextCursor).toBeTruthy();
    const second = await call(
      router.users.staff.list,
      { limit: 2, cursor: first.nextCursor ?? undefined },
      { context: admin() },
    );
    expect(second.items.map((i) => i.email)).toEqual(["c@example.com"]);
    expect(second.nextCursor).toBeNull();
    expect(second.added).toBe(3);
  });

  it("names the command for Cloudflare Access while Access is on", async () => {
    const withAccess = asSession(
      ADMIN,
      env({ ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud" }),
    );
    const added = await call(router.users.staff.add, { email: NEW }, { context: withAccess });
    expect(added.accessNote).toContain("bun run setup access");
    const list = await call(router.users.staff.list, {}, { context: withAccess });
    expect(list.accessNote).toContain("bun run setup access");
  });

  it("is never a token's decision: an MCP token may read the list, not change it", async () => {
    const token = asToken(ADMIN, ["users:read", "staff:write", "staff:remove"], env());
    expect((await call(router.users.staff.list, {}, { context: token })).bootstrap).toHaveLength(1);
    await expect(
      call(router.users.staff.add, { email: NEW }, { context: token }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      call(router.users.staff.remove, { email: NEW }, { context: token }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("removes staff_member when an added staff user is disabled or purged (no privilege resurrection)", async () => {
    const id = await addUser(NEW);
    await call(router.users.staff.add, { email: NEW }, { context: admin() });
    expect(await fx.run(() => isStaff(NEW, env()))).toBe(true);
    await call(router.users.disable, { userId: id, reason: "offboarded" }, { context: admin() });
    expect(await fx.run(() => isStaff(NEW, env()))).toBe(false);
    expect(await rows(fx.db, "SELECT email FROM staff_member WHERE email = ?", NEW)).toEqual([]);
  });
});
