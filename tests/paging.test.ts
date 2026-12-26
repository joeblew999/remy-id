// Keyset paging on Void's local D1 (server/lib/keyset.ts, src/contract/paging.ts): every paged list
// walked page by page through its procedure gives every row exactly once, in its order, including
// rows that share a time and under its filters; a bad cursor and a too-big limit are refused; counts
// stop at COUNT_CAP; the CLI's --all follows nextCursor to the end.
import { call, createRouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { invokeContractProcedure } from "../cli/contract-cli";
import { router } from "../server/app/router";
import { RegisterClientInputSchema } from "../server/contract/admin";
import { registerClient } from "../server/lib/admin/clients";
import { INVALID_CURSOR } from "../server/lib/shared/keyset";
import {
  COUNT_CAP,
  PAGE_MAX_LIMIT,
  countText,
  pageAt,
  pagerQueries,
} from "../server/lib/shared/paging";
import { asSignedCli } from "./_callers";
import { exec, rows, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const META = { ip: null, country: null, userAgent: null };
const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const cli = () => ({ context: asSignedCli(fx.env) });

interface Paged<Item> {
  items: Array<Item>;
  nextCursor: string | null;
}

/** Every page from the first, following nextCursor; also how many pages it took. */
async function walk<Item>(
  page: (cursor: string | undefined) => Promise<Paged<Item>>,
): Promise<{ items: Array<Item>; pages: number }> {
  const items: Array<Item> = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const got = await page(cursor);
    items.push(...got.items);
    cursor = got.nextCursor ?? undefined;
    pages += 1;
  } while (cursor && pages < 1000);
  return { items, pages };
}

function ids(items: ReadonlyArray<{ id: string }>): Array<string> {
  return items.map((item) => item.id);
}

async function column(query: string, ...values: Array<unknown>): Promise<Array<string>> {
  return (await rows<{ id: string }>(fx.db, query, ...values)).map((r) => r.id);
}

/** 125 users; every 4 share a creation time; every 3rd has a `pager-` address. */
async function seedUsers(): Promise<void> {
  await exec(
    fx.db,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 125)
     INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
     SELECT 'u' || i, 'Name ' || i,
       CASE WHEN i % 3 = 0 THEN 'pager-' || i || '@example.test' ELSE 'other-' || i || '@example.test' END,
       1, ? - (i / 4) * 1000, ? FROM n`,
    Date.now(),
    Date.now(),
  );
}

describe("users.list pages", () => {
  it("walks every user once: newest first (ties by id), a search in address order", async () => {
    await seedUsers();
    const all = await walk((cursor) =>
      call(router.users.list, { cursor, limit: 20 }, cli()).then((page) => {
        expect(page.matched).toBe(125);
        return page;
      }),
    );
    expect(all.pages).toBe(7);
    expect(new Set(ids(all.items)).size).toBe(125);
    expect(ids(all.items)).toEqual(
      await column("SELECT id FROM user ORDER BY createdAt DESC, id ASC"),
    );

    const searched = await walk((cursor) =>
      call(router.users.list, { cursor, limit: 10, search: "PAGER-" }, cli()),
    );
    expect(ids(searched.items)).toEqual(
      await column("SELECT id FROM user WHERE email LIKE 'pager-%' ORDER BY email ASC"),
    );
    expect(searched.items).toHaveLength(41);
    const first = await call(router.users.list, { limit: 10, search: "pager-" }, cli());
    expect(first.matched).toBe(41);
    // A cursor belongs to its order: the newest-first list refuses a search's.
    await expect(
      call(router.users.list, { cursor: first.nextCursor ?? "" }, cli()),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // An exact id is found too (ids are compared as typed): just that user.
    const byId = await call(router.users.list, { search: "u42" }, cli());
    expect(ids(byId.items)).toEqual(["u42"]);
    expect(byId).toMatchObject({ matched: 1, nextCursor: null });
  });
});

/**
 * 130 audit events; every 3 share a time; even ones are auth, every 5th failed; every 7th targets
 * `needle-app`; every 4th was done by `staff@example.test`.
 */
async function seedAudit(): Promise<void> {
  await exec(
    fx.db,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 130)
     INSERT INTO audit_log (id, action, actorEmail, target, createdAt, status)
     SELECT 'e' || i,
       CASE WHEN i % 2 = 0 THEN 'auth.sign_in' ELSE 'client.updated' END,
       CASE WHEN i % 4 = 0 THEN 'staff@example.test' ELSE 'a' || i || '@example.test' END,
       CASE WHEN i % 7 = 0 THEN 'needle-app' ELSE 'app-' || i END,
       ? - (i / 3) * 1000,
       CASE WHEN i % 5 = 0 THEN 'failed' ELSE 'success' END
     FROM n`,
    Date.now(),
  );
}

describe("audit.list pages", () => {
  it("walks every event once, newest first (ties by id), under each filter", async () => {
    await seedAudit();
    const order = "ORDER BY createdAt DESC, id DESC";
    const cases = [
      [{}, `SELECT id FROM audit_log ${order}`],
      [{ category: "auth" }, `SELECT id FROM audit_log WHERE action LIKE 'auth.%' ${order}`],
      [{ outcome: "failure" }, `SELECT id FROM audit_log WHERE status <> 'success' ${order}`],
      [
        { category: "admin", outcome: "success" },
        `SELECT id FROM audit_log WHERE action NOT LIKE 'auth.%' AND status = 'success' ${order}`,
      ],
      // The search: an exact target or actor (any case), or the start of an action.
      [{ search: "Needle-App" }, `SELECT id FROM audit_log WHERE target = 'needle-app' ${order}`],
      [
        { search: "staff@example.test", outcome: "success" },
        `SELECT id FROM audit_log WHERE actorEmail = 'staff@example.test' AND status = 'success' ${order}`,
      ],
      [{ search: "client." }, `SELECT id FROM audit_log WHERE action LIKE 'client.%' ${order}`],
      [{ search: "needle" }, `SELECT id FROM audit_log WHERE 0 ${order}`],
    ] as const;
    for (const [filters, query] of cases) {
      const expected = await column(query);
      const walked = await walk((cursor) =>
        call(router.audit.list, { ...filters, cursor, limit: 9 }, cli()),
      );
      expect(ids(walked.items), JSON.stringify(filters)).toEqual(expected);
      const first = await call(router.audit.list, { ...filters, limit: 9 }, cli());
      expect(first.matched, JSON.stringify(filters)).toBe(expected.length);
    }
  });
});

describe("audit.notices pages", () => {
  it("walks every notice once, newest first, with and without a status", async () => {
    const now = Date.now();
    const statuses = ["pending", "delivered", "failed", "superseded"];
    for (let i = 0; i < 37; i++) {
      await exec(
        fx.db,
        "INSERT INTO security_event_delivery (id, clientId, event, subject, token, status, createdAt, nextAttemptAt) VALUES (?, 'app', 'account-disabled', ?, 'jwt', ?, ?, ?)",
        `n${i}`,
        `sub${i}`,
        statuses[i % 4],
        now - Math.floor(i / 5) * 1000,
        now,
      );
    }
    const order = "ORDER BY createdAt DESC, rowid DESC";
    const all = await walk((cursor) => call(router.audit.notices, { cursor, limit: 6 }, cli()));
    expect(ids(all.items)).toEqual(await column(`SELECT id FROM security_event_delivery ${order}`));
    const failed = await walk((cursor) =>
      call(router.audit.notices, { status: "failed", cursor, limit: 4 }, cli()),
    );
    expect(ids(failed.items)).toEqual(
      await column(`SELECT id FROM security_event_delivery WHERE status = 'failed' ${order}`),
    );
    const first = await call(router.audit.notices, { limit: 6 }, cli());
    expect(first.summary).toEqual({ pending: 10, delivered: 9, failed: 9, superseded: 9 });
    expect(first.matched).toBe(37);
  });
});

describe("clients.list pages", () => {
  it("walks every client once in client id order, and finds one by id", async () => {
    const names = ["delta", "alpha", "echo", "charlie", "bravo", "golf", "foxtrot"];
    for (const clientId of names) {
      await registerClient(
        RegisterClientInputSchema.parse({
          clientId,
          name: clientId.toUpperCase(),
          redirectUris: [`https://${clientId}.example.test/cb`],
        }),
        ADMIN,
        META,
      );
    }
    await exec(fx.db, "UPDATE oauthClient SET disabled = 1 WHERE clientId IN ('echo', 'golf')");
    const all = await walk((cursor) => call(router.clients.list, { cursor, limit: 3 }, cli()));
    expect(all.items.map((c) => c.clientId)).toEqual([...names].sort());
    expect(all.pages).toBe(3);

    const first = await call(router.clients.list, { limit: 3 }, cli());
    expect(first.summary).toEqual({ registered: 7, disabled: 2 });
    const one = await call(router.clients.list, { clientId: "charlie" }, cli());
    expect(one.items.map((c) => c.clientId)).toEqual(["charlie"]);
    expect(one.nextCursor).toBeNull();
  });
});

describe("what paging refuses", () => {
  it("refuses a cursor that isn't one, or is another list's (BAD_REQUEST)", async () => {
    await seedUsers();
    await seedAudit();
    const auditCursor = (await call(router.audit.list, { limit: 1 }, cli())).nextCursor;
    const userCursor = (await call(router.users.list, { limit: 1 }, cli())).nextCursor;
    expect(auditCursor).toEqual(expect.any(String));
    expect(userCursor).toEqual(expect.any(String));
    const wrongTypes = btoa(JSON.stringify(["users", "not-a-time", 1])).replace(/=+$/, "");
    for (const cursor of ["not a cursor!", "e30", auditCursor ?? "", wrongTypes]) {
      await expect(call(router.users.list, { cursor }, cli()), cursor).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: INVALID_CURSOR,
      });
    }
    await expect(
      call(router.audit.list, { cursor: userCursor ?? "" }, cli()),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(call(router.users.list, { cursor: "a".repeat(513) }, cli())).rejects.toMatchObject(
      { code: "BAD_REQUEST" },
    );
  });

  it("refuses a limit above PAGE_MAX_LIMIT or below 1 on every paged list", async () => {
    const lists: Array<(input: { limit: number }) => Promise<Paged<unknown>>> = [
      (input) => call(router.users.list, input, cli()),
      (input) => call(router.audit.list, input, cli()),
      (input) => call(router.audit.notices, input, cli()),
      (input) => call(router.clients.list, input, cli()),
    ];
    for (const list of lists) {
      for (const limit of [0, PAGE_MAX_LIMIT + 1]) {
        await expect(list({ limit })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      }
      await expect(list({ limit: PAGE_MAX_LIMIT })).resolves.toMatchObject({ nextCursor: null });
    }
  });
});

describe("counts stop at COUNT_CAP", () => {
  it("counts up to 10,000 and shows 10,000+", async () => {
    await exec(
      fx.db,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO audit_log (id, action, createdAt, status)
       SELECT 'c' || i, 'auth.sign_in', ? - i, 'success' FROM n`,
      COUNT_CAP + 25,
      Date.now(),
    );
    const page = await call(router.audit.list, { limit: 1 }, cli());
    expect(page.matched).toBe(COUNT_CAP);
    expect(page.summary24h.total).toBe(COUNT_CAP);
    expect(page.summary24h.auth).toBe(COUNT_CAP);
    expect(countText(page.matched)).toBe("10,000+");
    expect(countText(COUNT_CAP - 1)).toBe("9999");

    // A search matching COUNT_CAP or more walks the createdAt index (server/lib/keyset.ts walksOrder)
    // and pages the same rows, in the same order, as one matching fewer.
    const newest = await column(
      "SELECT id FROM audit_log WHERE action LIKE 'auth.%' ORDER BY createdAt DESC, id DESC LIMIT 6",
    );
    const first = await call(router.audit.list, { search: "auth.", limit: 3 }, cli());
    expect(first.matched).toBe(COUNT_CAP);
    const second = await call(
      router.audit.list,
      { search: "auth.", limit: 3, cursor: first.nextCursor ?? "" },
      cli(),
    );
    expect(ids([...first.items, ...second.items])).toEqual(newest);

    // So does a filter: category and outcome through their indexes, or walking at the cap.
    const filters = { category: "auth", outcome: "success" } as const;
    const firstFiltered = await call(router.audit.list, { ...filters, limit: 3 }, cli());
    expect(firstFiltered.matched).toBe(COUNT_CAP);
    const secondFiltered = await call(
      router.audit.list,
      { ...filters, limit: 3, cursor: firstFiltered.nextCursor ?? "" },
      cli(),
    );
    expect(ids([...firstFiltered.items, ...secondFiltered.items])).toEqual(newest);
  });
});

describe("the page's place in its URL", () => {
  it("keeps the cursors before it so Back retraces Next", () => {
    const first = pageAt(undefined, undefined);
    expect(pagerQueries(first, null)).toEqual({ back: null, next: null });
    const toSecond = pagerQueries(first, "c2").next;
    expect(toSecond).toEqual({ cursor: "c2", back: undefined });
    const second = pageAt(toSecond?.cursor, toSecond?.back);
    const toThird = pagerQueries(second, "c3").next;
    expect(toThird).toEqual({ cursor: "c3", back: "c2" });
    const third = pageAt(toThird?.cursor, toThird?.back);
    expect(pagerQueries(third, null)).toEqual({
      back: { cursor: "c2", back: undefined },
      next: null,
    });
    expect(pagerQueries(second, "c3").back).toEqual({ cursor: undefined, back: undefined });
  });
});

describe("bun run admin users list --all", () => {
  it("follows nextCursor to the last page", async () => {
    await seedUsers();
    const rpc = createRouterClient(router, cli());
    const out = await invokeContractProcedure(
      async (_path, input) =>
        rpc.users.list({
          limit: typeof input.limit === "number" ? input.limit : 30,
          ...(typeof input.cursor === "string" ? { cursor: input.cursor } : null),
        }),
      "users.list",
      { limit: 30 },
      { all: true },
    );
    const printed: unknown = JSON.parse(out);
    expect(printed).toMatchObject({ nextCursor: null, matched: 125 });
    const items =
      typeof printed === "object" && printed !== null && "items" in printed ? printed.items : null;
    expect(Array.isArray(items) ? items.length : 0).toBe(125);
  });
});
