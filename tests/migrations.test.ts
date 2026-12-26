// Migrations stay cheap on a big database (AGENTS.md "Changing the database"). The owner expects 1M
// users. On D1 a migration runs before the new code goes live, in one transaction, and a rollback
// never reverses it. drizzle-kit changes a column's type, default or NOT NULL by rebuilding the table
// (`__new_x`, `INSERT INTO … SELECT`, `DROP TABLE`, `ALTER TABLE … RENAME TO`), and Void sets aside
// every table below it while it does (node_modules/void/docs/reference/cli/database.md, "Table
// rebuilds on D1"). At 1M rows that copies millions of rows, and it can time out or block writes.
//
// So a migration after the grandfathered ones below may not:
// - rebuild or copy a table: `CREATE TABLE __new_…`, `CREATE TABLE … AS SELECT`,
//   `INSERT … SELECT … FROM`, `ALTER TABLE __new_… RENAME TO`;
// - drop a table or a column, or rename a table or a column (code still running uses the old shape);
// - run `UPDATE` or `DELETE` without a `WHERE` (every row in one statement).
//
// A migration that has to anyway (a table that stays small, the late drop of expand/contract) carries
// `-- remy-id:allow-rebuild <reason>` on its own line, plus Void's own `-- void:allow-destructive`,
// which Void requires for drops, renames and writes without a WHERE. The late drop or a rename (the
// contract step: what an older release still reads goes) also names the lowest release it may
// upgrade from, `-- remy-id:upgrade-from <version>`: the release bundle carries it, and `remy-id
// self-host` refuses to skip past it (cli/bundle.ts planUpdate).
// REMY_ID_MIGRATIONS_DIR points the guard at another folder, to try it on a sample.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const UPGRADE_FROM_MARKER = "-- remy-id:upgrade-from";

function migrationUpgradeFrom(sql: string): string | null {
  for (const line of sql.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith(UPGRADE_FROM_MARKER)) {
      const rest = trimmed.slice(UPGRADE_FROM_MARKER.length).trim();
      return /^\d+\.\d+\.\d+/.test(rest) ? rest : null;
    }
  }
  return null;
}

function highestFloor(migrations: ReadonlyArray<{ upgradeFrom: string | null }>): string | null {
  const floors = migrations.flatMap((m) => (m.upgradeFrom ? [m.upgradeFrom] : []));
  if (floors.length === 0) {
    return null;
  }
  return (
    [...floors].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1) ?? null
  );
}

const MIGRATIONS_DIR =
  process.env.REMY_ID_MIGRATIONS_DIR ??
  join(import.meta.dirname, "..", "server", "db", "migrations");

/** Written before the guard (2026-12-24). They are applied in production and never change. */
const GRANDFATHERED: ReadonlyArray<string> = [
  "20261222100742_friendly_karen_page.sql",
  "20261222122837_glossy_stark_industries.sql",
  "20261223022956_minor_the_watchers.sql",
  "20261223060126_gray_bastion.sql",
  "20261223085838_solid_franklin_richards.sql",
  "20261223101830_sour_slipstream.sql",
  "20261223102236_bright_leper_queen.sql",
  "20261223110438_fixed_krista_starr.sql",
  "20261223112941_demonic_vin_gonzales.sql",
  "20261223131116_wealthy_lightspeed.sql",
  "20261224061038_huge_salo.sql",
  "20261224061227_tiny_shaman.sql",
  "20261224072128_real_king_cobra.sql",
  "20261224073531_daily_gertrude_yorkes.sql",
];

/**
 * Contract steps written before releases named an upgrade floor (2026-12-24): no published release
 * still reads what they dropped, so they need none. Applied migrations never change.
 */
const BEFORE_UPGRADE_FLOORS: ReadonlySet<string> = new Set(["20261224084102_quick_agent_zero.sql"]);

const ALLOW = /^-- remy-id:allow-rebuild(?:\s+(.*))?$/;
const VOID_ALLOW = "-- void:allow-destructive";

const HOW_TO_FIX = [
  "These migrations copy, drop or rewrite a whole table. At 1M rows that can time out or block writes on D1.",
  'Use expand/contract instead (AGENTS.md "Changing the database"): add a nullable column or a new table,',
  "backfill it in batches from a job, switch reads to it, and drop the old one in a later migration.",
  "If the table stays small, or this is that later drop, review it and add",
  `"-- remy-id:allow-rebuild <reason>" on its own line (and "${VOID_ALLOW}", which Void needs`,
  "for drops, renames and writes without a WHERE).",
].join("\n");

/** "schema drop": an index, view or trigger. No rows go, but Void still wants its marker. */
type Kind = "rebuild" | "drop" | "rename" | "whole-table write" | "schema drop";

interface Finding {
  kind: Kind;
  why: string;
  statement: string;
  /** Void refuses the migration without `-- void:allow-destructive`. */
  voidDestructive: boolean;
}

const TRIGGER = /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i;
const ID = String.raw`("[^"]*"|[A-Za-z_][\w$]*)`;
const CREATE_TABLE = new RegExp(
  String.raw`^CREATE (?:TEMP(?:ORARY)? )?TABLE (?:IF NOT EXISTS )?${ID}( AS SELECT\b)?`,
  "i",
);
const ALTER_TABLE = new RegExp(String.raw`^ALTER TABLE ${ID} (.*)$`, "i");
const RENAME_TABLE = new RegExp(String.raw`^RENAME TO ${ID}`, "i");
const RENAME_COLUMN = new RegExp(String.raw`^RENAME (?:COLUMN )?${ID} TO ${ID}`, "i");
const DROP_COLUMN = new RegExp(String.raw`^DROP (?:COLUMN )?${ID}`, "i");
const DROP_TABLE = new RegExp(String.raw`^DROP TABLE (?:IF EXISTS )?${ID}`, "i");
const FIRST_ID = new RegExp(String.raw`^\s*(?:OR \w+ )?(?:INTO )?${ID}`, "i");
const DML = new Set(["INSERT", "REPLACE", "UPDATE", "DELETE", "SELECT"]);

/**
 * Comments removed, strings emptied, quoted identifiers written `"name"`, split at top-level `;` and
 * with whitespace collapsed. A trigger's `BEGIN … END` body stays in its statement.
 */
function statementsOf(sql: string): Array<string> {
  let code = "";
  for (let at = 0; at < sql.length;) {
    const char = sql.charAt(at);
    const next = sql.charAt(at + 1);
    if (char === "-" && next === "-") {
      const end = sql.indexOf("\n", at);
      at = end === -1 ? sql.length : end;
      code += " ";
    } else if (char === "/" && next === "*") {
      const end = sql.indexOf("*/", at + 2);
      at = end === -1 ? sql.length : end + 2;
      code += " ";
    } else if (char === "'") {
      let end = at + 1;
      while (end < sql.length && (sql.charAt(end) !== "'" || sql.charAt(end + 1) === "'")) {
        end += sql.charAt(end) === "'" ? 2 : 1;
      }
      code += "''";
      at = end + 1;
    } else if (char === "`" || char === '"' || char === "[") {
      const close = char === "[" ? "]" : char;
      const found = sql.indexOf(close, at + 1);
      const end = found === -1 ? sql.length : found;
      code += `"${sql.slice(at + 1, end).replaceAll(/[\s;()"]/g, "_")}"`;
      at = end + 1;
    } else {
      code += char;
      at += 1;
    }
  }
  const statements: Array<string> = [];
  for (let start = 0; start < code.length;) {
    const bodyEnd = TRIGGER.test(code.slice(start)) ? triggerBodyEnd(code, start) : -1;
    let end = code.indexOf(";", bodyEnd === -1 ? start : bodyEnd);
    if (end === -1) {
      end = code.length;
    }
    const statement = code.slice(start, end).replaceAll(/\s+/g, " ").trim();
    if (statement) {
      statements.push(statement);
    }
    start = end + 1;
  }
  return statements;
}

/** Where the `END` closing a trigger body ends, or -1. `CASE … END` may nest inside. */
function triggerBodyEnd(code: string, start: number): number {
  const words = /[A-Za-z_][\w$]*|;/g;
  words.lastIndex = start;
  let inBody = false;
  let cases = 0;
  for (let match = words.exec(code); match; match = words.exec(code)) {
    const word = match[0].toUpperCase();
    if (!inBody) {
      if (word === ";") {
        return -1;
      }
      inBody = word === "BEGIN";
    } else if (word === "CASE") {
      cases += 1;
    } else if (word === "END") {
      if (cases === 0) {
        return words.lastIndex;
      }
      cases -= 1;
    }
  }
  return -1;
}

/** The statement's words outside parentheses and quoted identifiers, upper-cased, with offsets. */
function topLevelWords(statement: string): Array<{ word: string; at: number }> {
  const words: Array<{ word: string; at: number }> = [];
  let depth = 0;
  for (let at = 0; at < statement.length; at += 1) {
    const char = statement.charAt(at);
    if (char === '"') {
      const end = statement.indexOf('"', at + 1);
      at = end === -1 ? statement.length : end;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && /[A-Za-z_]/.test(char) && !/[\w$]/.test(statement.charAt(at - 1))) {
      const word = /^[A-Za-z_][\w$]*/.exec(statement.slice(at))?.[0] ?? char;
      words.push({ word: word.toUpperCase(), at });
      at += word.length - 1;
    }
  }
  return words;
}

function bare(identifier: string | undefined): string {
  return (identifier ?? "?").replaceAll('"', "");
}

function classify(statement: string): Array<Omit<Finding, "statement">> {
  const words = topLevelWords(statement);
  const has = (word: string) => words.some((entry) => entry.word === word);
  const tableAfter = (word: string) => {
    const entry = words.find((candidate) => candidate.word === word);
    return entry ? bare(FIRST_ID.exec(statement.slice(entry.at + word.length))?.[1]) : "?";
  };
  const first = words[0]?.word ?? "";
  const verb = first === "WITH" ? (words.find((entry) => DML.has(entry.word))?.word ?? "") : first;

  if (verb === "CREATE") {
    const match = CREATE_TABLE.exec(statement);
    const table = bare(match?.[1]);
    if (match && table.toLowerCase().startsWith("__new_")) {
      return [
        {
          kind: "rebuild",
          why: `creates ${table}: drizzle rebuilds ${table.slice(6)} by copying every row into it`,
          voidDestructive: false,
        },
      ];
    }
    if (match?.[2]) {
      return [
        {
          kind: "rebuild",
          why: `copies every row of ${tableAfter("FROM")} into a new table ${table}`,
          voidDestructive: false,
        },
      ];
    }
    return [];
  }
  if ((verb === "INSERT" || verb === "REPLACE") && has("SELECT") && has("FROM")) {
    return [
      {
        kind: "rebuild",
        why: `copies the rows of ${tableAfter("FROM")} into ${tableAfter(verb)} (INSERT … SELECT)`,
        voidDestructive: /^(?:REPLACE|INSERT OR REPLACE)\b/i.test(statement),
      },
    ];
  }
  if (verb === "ALTER") {
    const match = ALTER_TABLE.exec(statement);
    const table = bare(match?.[1]);
    const rest = match?.[2] ?? "";
    const renameTable = RENAME_TABLE.exec(rest);
    if (renameTable) {
      return table.toLowerCase().startsWith("__new_")
        ? [
            {
              kind: "rebuild",
              why: `renames ${table} to ${bare(renameTable[1])}: the last step of a table rebuild`,
              voidDestructive: true,
            },
          ]
        : [
            {
              kind: "rename",
              why: `renames table ${table} to ${bare(renameTable[1])} in place: code still running uses the old name`,
              voidDestructive: true,
            },
          ];
    }
    const renameColumn = RENAME_COLUMN.exec(rest);
    if (renameColumn) {
      return [
        {
          kind: "rename",
          why: `renames column ${table}.${bare(renameColumn[1])} to ${bare(renameColumn[2])} in place: code still running uses the old name`,
          voidDestructive: true,
        },
      ];
    }
    const dropColumn = DROP_COLUMN.exec(rest);
    if (dropColumn) {
      return [
        {
          kind: "drop",
          why: `drops column ${table}.${bare(dropColumn[1])}: SQLite rewrites every row, and code still running reads it`,
          voidDestructive: true,
        },
      ];
    }
    return [];
  }
  if (verb === "DROP") {
    const schemaDrop = /^DROP (INDEX|VIEW|TRIGGER)\b/i.exec(statement);
    if (schemaDrop) {
      return [
        {
          kind: "schema drop",
          why: `drops a ${(schemaDrop[1] ?? "").toLowerCase()}: Void counts it destructive`,
          voidDestructive: true,
        },
      ];
    }
    const match = DROP_TABLE.exec(statement);
    return match
      ? [
          {
            kind: "drop",
            why: `drops table ${bare(match[1])}: deletes every row, and on D1 the rows that reference it`,
            voidDestructive: true,
          },
        ]
      : [];
  }
  if (verb === "UPDATE" && has("SET") && !has("WHERE")) {
    return [
      {
        kind: "whole-table write",
        why: `updates every row of ${tableAfter("UPDATE")} in one statement (no WHERE)`,
        voidDestructive: true,
      },
    ];
  }
  if (verb === "DELETE" && !has("WHERE")) {
    return [
      {
        kind: "whole-table write",
        why: `deletes every row of ${tableAfter("FROM")} in one statement (no WHERE)`,
        voidDestructive: true,
      },
    ];
  }
  return [];
}

/** What in this SQL copies, drops or rewrites a whole table. Trigger bodies run later, so they don't count. */
function findingsOf(sql: string): Array<Finding> {
  return statementsOf(sql)
    .filter((statement) => !TRIGGER.test(statement))
    .flatMap((statement) =>
      classify(statement).map((finding) => ({
        ...finding,
        statement: statement.length > 140 ? `${statement.slice(0, 137)}...` : statement,
      })),
    );
}

/** Why this migration fails the guard; empty when it passes. */
function problemsOf(file: string, sql: string): Array<string> {
  const findings = findingsOf(sql);
  if (findings.length === 0) {
    return [];
  }
  const lines = sql.split(/\r?\n/).map((line) => line.trim());
  // Dropping an index, view or trigger copies and deletes no rows: only Void's marker is needed.
  if (findings.every((finding) => finding.kind === "schema drop")) {
    return lines.includes(VOID_ALLOW)
      ? []
      : [
          `${file}: Void refuses a dropped index, view or trigger until "${VOID_ALLOW}" is on its own line`,
        ];
  }
  const marker = lines.map((line) => ALLOW.exec(line)).find((match) => match !== null);
  if (!marker) {
    return findings.map((finding) => `${file}: ${finding.why}\n      ${finding.statement}`);
  }
  const reason = (marker[1] ?? "").trim();
  if (reason === "" || reason === "<reason>") {
    return [`${file}: "-- remy-id:allow-rebuild" needs the reason after it, on the same line`];
  }
  if (findings.some((finding) => finding.voidDestructive) && !lines.includes(VOID_ALLOW)) {
    return [
      `${file}: Void refuses its drops, renames or writes without a WHERE until "${VOID_ALLOW}" is on its own line`,
    ];
  }
  // A contract step (a drop or rename that isn't a rebuild keeping the table's name) names the
  // lowest release that no longer reads what it takes away.
  const contract =
    findings.some((finding) => finding.kind === "drop" || finding.kind === "rename") &&
    !findings.some((finding) => finding.kind === "rebuild");
  if (contract && !BEFORE_UPGRADE_FLOORS.has(file) && !migrationUpgradeFrom(sql)) {
    return [
      `${file}: a contract step names the lowest release it may upgrade from: "${UPGRADE_FROM_MARKER} <version>" on its own line (the first release that no longer reads what it drops)`,
    ];
  }
  return [];
}

const files = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort();

function kinds(sql: string): Array<Kind> {
  return findingsOf(sql).map((finding) => finding.kind);
}

describe("migrations stay cheap on a big database", () => {
  it("the grandfathered migrations are all still there", () => {
    expect(
      GRANDFATHERED.filter((name) => !files.includes(name)),
      "applied migrations are never renamed or deleted",
    ).toEqual([]);
  });

  it("no newer migration copies, drops or rewrites a whole table", () => {
    const problems = files
      .filter((name) => !GRANDFATHERED.includes(name))
      .flatMap((name) => problemsOf(name, readFileSync(join(MIGRATIONS_DIR, name), "utf8")));
    expect(problems, HOW_TO_FIX).toEqual([]);
  });
});

describe("the migration guard", () => {
  it("catches drizzle's table rebuild", () => {
    const sql = [
      "PRAGMA foreign_keys=OFF;--> statement-breakpoint",
      "CREATE TABLE `__new_user` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`locale` text DEFAULT 'en' NOT NULL\n);",
      "--> statement-breakpoint",
      'INSERT INTO `__new_user`("id", "locale") SELECT "id", "locale" FROM `user`;--> statement-breakpoint',
      "DROP TABLE `user`;--> statement-breakpoint",
      "ALTER TABLE `__new_user` RENAME TO `user`;--> statement-breakpoint",
      "PRAGMA foreign_keys=ON;",
    ].join("\n");
    expect(kinds(sql)).toEqual(["rebuild", "rebuild", "drop", "rebuild"]);
    expect(problemsOf("x.sql", sql)).toHaveLength(4);
  });

  it("catches the rows Void sets aside while it rebuilds a parent", () => {
    const sql = [
      'CREATE TABLE "__void_aside" AS SELECT "id", "userId" FROM "session";',
      'DELETE FROM "session";',
      'INSERT INTO "session"("id", "userId") SELECT * FROM "__void_aside";',
      'DROP TABLE "__void_aside";',
    ].join("\n");
    expect(kinds(sql)).toEqual(["rebuild", "whole-table write", "rebuild", "drop"]);
  });

  it("catches dropped tables and columns, and renamed tables and columns", () => {
    expect(kinds("DROP TABLE IF EXISTS `apple_notice`;")).toEqual(["drop"]);
    expect(kinds("ALTER TABLE `user` DROP COLUMN `locale`;")).toEqual(["drop"]);
    expect(kinds("ALTER TABLE user DROP locale;")).toEqual(["drop"]);
    expect(kinds("ALTER TABLE `user` RENAME COLUMN `locale` TO `language`;")).toEqual(["rename"]);
    expect(kinds("ALTER TABLE `audit_log` RENAME TO `audit`;")).toEqual(["rename"]);
  });

  it("catches UPDATE and DELETE without a WHERE, even with one inside a subquery", () => {
    expect(kinds("UPDATE `audit_log` SET `status` = 'failed';")).toEqual(["whole-table write"]);
    expect(kinds("DELETE FROM `session`;")).toEqual(["whole-table write"]);
    expect(
      kinds("UPDATE user SET locale = (SELECT value FROM runtime_setting WHERE key = 'locale');"),
    ).toEqual(["whole-table write"]);
    expect(
      kinds("WITH old AS (SELECT id FROM session WHERE expiresAt < 1) DELETE FROM session;"),
    ).toEqual(["whole-table write"]);
    expect(kinds('UPDATE `rules` SET "where" = 1;')).toEqual(["whole-table write"]);
  });

  it("passes new tables, nullable columns, indexes and bounded writes", () => {
    const sql = [
      "CREATE TABLE `apple_notice` (`jti` text PRIMARY KEY NOT NULL);--> statement-breakpoint",
      "ALTER TABLE `user` ADD `locale` text;--> statement-breakpoint",
      "CREATE INDEX `user_createdAt_idx` ON `user` (`createdAt`);--> statement-breakpoint",
      "UPDATE `audit_log` SET `status` = 'failed' WHERE instr(`action`, 'failed') > 0;--> statement-breakpoint",
      "DELETE FROM `verification` WHERE `expiresAt` < 1;--> statement-breakpoint",
      "INSERT INTO runtime_setting (key, value, updatedAt) VALUES ('a', 'b', 0);--> statement-breakpoint",
      "INSERT INTO t (a) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM t);--> statement-breakpoint",
      "INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = excluded.a;",
    ].join("\n");
    expect(findingsOf(sql)).toEqual([]);
  });

  it("wants only Void's marker to drop an index, view or trigger, as Void does", () => {
    const drop = "DROP INDEX `audit_log_actorEmail_idx`;";
    expect(kinds(drop)).toEqual(["schema drop"]);
    expect(problemsOf("x.sql", drop)).toEqual([
      `x.sql: Void refuses a dropped index, view or trigger until "${VOID_ALLOW}" is on its own line`,
    ]);
    expect(problemsOf("x.sql", `${VOID_ALLOW}\n${drop}`)).toEqual([]);
  });

  it("ignores comments, strings, quoted names and trigger bodies", () => {
    const sql = [
      "-- DROP TABLE user; UPDATE user SET name = 'x';",
      "/* DELETE FROM session; */",
      "INSERT INTO notes (body) VALUES ('DROP TABLE user; DELETE FROM session');",
      'UPDATE "where" SET "delete" = 1 WHERE id = 2;',
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET c = CASE WHEN 1 THEN 2 END; DELETE FROM d; END;",
    ].join("\n");
    expect(findingsOf(sql)).toEqual([]);
  });

  it("accepts the opt-out only with a reason, and with Void's pragma where Void wants it", () => {
    const drop = "ALTER TABLE `user` DROP COLUMN `legacy`;";
    expect(problemsOf("x.sql", `-- remy-id:allow-rebuild\n${drop}`)).toEqual([
      'x.sql: "-- remy-id:allow-rebuild" needs the reason after it, on the same line',
    ]);
    expect(problemsOf("x.sql", `-- remy-id:allow-rebuild <reason>\n${drop}`)).toHaveLength(1);
    expect(
      problemsOf("x.sql", `-- remy-id:allow-rebuild reads moved to locale in 20270101\n${drop}`),
    ).toEqual([
      `x.sql: Void refuses its drops, renames or writes without a WHERE until "${VOID_ALLOW}" is on its own line`,
    ]);
    expect(
      problemsOf(
        "x.sql",
        `${VOID_ALLOW}\n-- remy-id:allow-rebuild reads moved to locale in 20270101\n${drop}`,
      ),
    ).toEqual([
      `x.sql: a contract step names the lowest release it may upgrade from: "${UPGRADE_FROM_MARKER} <version>" on its own line (the first release that no longer reads what it drops)`,
    ]);
    expect(
      problemsOf(
        "x.sql",
        `${VOID_ALLOW}\n-- remy-id:allow-rebuild reads moved to locale in 20270101\n${UPGRADE_FROM_MARKER} 0.3.0\n${drop}`,
      ),
    ).toEqual([]);
    const copy = "CREATE TABLE `copy` AS SELECT * FROM `client_policy`;";
    expect(
      problemsOf("x.sql", `-- remy-id:allow-rebuild client_policy has one row per app\n${copy}`),
    ).toEqual([]);
  });
});

function migration(name: string, sql: string) {
  return { name, sql, upgradeFrom: migrationUpgradeFrom(sql) };
}

describe("the upgrade floor a release bundle carries (cli/bundle.ts)", () => {
  it("is the highest upgrade-from of its migrations, none when no step contracts", () => {
    expect(migrationUpgradeFrom(`${UPGRADE_FROM_MARKER} 0.4.1\nALTER TABLE a DROP b;`)).toBe(
      "0.4.1",
    );
    expect(migrationUpgradeFrom(`${UPGRADE_FROM_MARKER} soon\nALTER TABLE a DROP b;`)).toBeNull();
    expect(
      highestFloor([
        migration("1_a.sql", "CREATE TABLE a (b text);"),
        migration("2_b.sql", `${UPGRADE_FROM_MARKER} 0.10.0\nALTER TABLE a DROP b;`),
        migration("3_c.sql", `${UPGRADE_FROM_MARKER} 0.9.2\nALTER TABLE a DROP c;`),
      ]),
    ).toBe("0.10.0");
    expect(highestFloor(files.map((name) => migration(name, "")))).toBeNull();
  });
});
