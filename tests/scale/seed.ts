// Fills the scale database (tests/scale/d1.ts) with a Remy ID at the owner's expected size: about
// 1M users, 1.5M sign-in links, 2M sessions, 1.2M consents, 1M access and 1M refresh tokens, 5M
// audit rows, plus verification and rate-limit rows. The schema is copied from Void's own test env
// (createTestEnv(): every migration in src/db/migrations plus Better Auth's tables), so it is the
// schema the Worker has. Rows are generated inside SQLite (recursive CTEs), in chunks that each stay
// well under D1's 30-second statement limit. Value sizes follow what Remy ID really stores: provider
// tokens and ID tokens on account rows, a browser's user agent on sessions and audit rows.
import { createTestEnv } from "void/testing";
import { TEST_SECRET } from "../_env";

const DAY = 86_400_000;

export interface SeedOptions {
  users: number;
  /** Prints progress. */
  log: (line: string) => void;
}

/** The scale every other count follows from (multiples of `users`). */
export function plannedRows(users: number) {
  return {
    user: users,
    account: Math.round(users * 1.5),
    session: users * 2,
    oauthConsent: Math.round(users * 1.2),
    user_client_link: Math.round(users * 1.2),
    oauthRefreshToken: users,
    oauthAccessToken: users,
    audit_log: users * 5,
    verification: Math.max(1000, Math.round(users / 10)),
    rateLimit: Math.max(1000, Math.round(users / 20)),
    disabled_user: Math.max(1, Math.round(users / 1000)),
  };
}

export const SCALE_CLIENTS = [
  "remy-sport",
  "remy-workforce",
  "wingpost",
  "hermoso",
  "remy-docs",
] as const;

/** The admin addresses the seed adds (ADMIN_EMAILS for `measure`). */
export const SCALE_ADMINS = ["admin1@remy.test", "admin2@remy.test", "admin3@remy.test"];

/** Person n's email (1-based), the same in seed and measure. */
export function personEmail(n: number): string {
  const domains = [
    "gmail.com",
    "yahoo.com",
    "outlook.com",
    "icloud.com",
    "privaterelay.appleid.com",
    "hotmail.com",
    "example.co.th",
  ];
  return `person${n}@${domains[n % domains.length]}`;
}

/** The same expression in SQL, over a column `n`. */
const EMAIL_SQL = `'person' || n || '@' || (CASE n % 7 WHEN 0 THEN 'gmail.com' WHEN 1 THEN 'yahoo.com' WHEN 2 THEN 'outlook.com' WHEN 3 THEN 'icloud.com' WHEN 4 THEN 'privaterelay.appleid.com' WHEN 5 THEN 'hotmail.com' ELSE 'example.co.th' END)`;

const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";

async function run(db: D1Database, sql: string, ...params: Array<unknown>): Promise<void> {
  await db
    .prepare(sql)
    .bind(...params)
    .run();
}

/** `insert` (a statement reading `n` from the CTE `c`) for n = 1..total, `chunk` rows at a time. */
async function fill(
  db: D1Database,
  table: string,
  total: number,
  insert: string,
  opts: SeedOptions,
  chunk = 250_000,
): Promise<void> {
  const started = Date.now();
  for (let from = 1; from <= total; from += chunk) {
    const to = Math.min(total, from + chunk - 1);
    await run(
      db,
      // D1 binds JS numbers as REAL: without the casts, 'person' || n would give "person5.0".
      `WITH RECURSIVE c(n) AS (SELECT CAST(?1 AS INTEGER) UNION ALL SELECT n + 1 FROM c WHERE n < CAST(?2 AS INTEGER)) ${insert}`,
      from,
      to,
    );
  }
  opts.log(`  ${table}: ${total.toLocaleString("en")} rows in ${Date.now() - started} ms`);
}

/** Tables and indexes as Void's test env creates them, split so indexes can come after the rows. */
async function voidSchema(): Promise<{ tables: Array<string>; indexes: Array<string> }> {
  const t = await createTestEnv({ vars: { BETTER_AUTH_SECRET: TEST_SECRET } });
  try {
    const db = t.env.DB;
    if (typeof db !== "object" || db === null || !("prepare" in db)) {
      throw new Error("scale: the test env has no DB binding");
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked above
    const d1 = db as D1Database;
    const { results } = await d1
      .prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid",
      )
      .all<{ type: string; name: string; sql: string }>();
    return {
      tables: results.filter((r) => r.type === "table").map((r) => r.sql),
      indexes: results.filter((r) => r.type === "index").map((r) => r.sql),
    };
  } finally {
    await t.dispose();
  }
}

/** Foreign keys need their parent's unique index before any child row; the rest come after. */
function parentIndex(sql: string): boolean {
  return /ON `?(oauthClient|oauthResource)`? /.test(sql);
}

/** Seeds an empty scale database. Refuses one that already has users. */
export async function seed(db: D1Database, opts: SeedOptions): Promise<void> {
  const existing = await db
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'user'")
    .first<{ n: number }>();
  if ((existing?.n ?? 0) > 0) {
    throw new Error("scale: this directory already holds a seeded database (scale:clean first)");
  }
  const N = opts.users;
  const rows = plannedRows(N);
  const now = Date.now();
  opts.log(`Schema from Void's test env (migrations + Better Auth tables)…`);
  const schema = await voidSchema();
  for (const sql of schema.tables) {
    await db.exec(sql.replaceAll(/\s*\n\s*/g, " "));
  }
  for (const sql of schema.indexes.filter(parentIndex)) {
    await db.exec(sql.replaceAll(/\s*\n\s*/g, " "));
  }
  await run(db, "CREATE TABLE scale_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  await run(
    db,
    "INSERT INTO scale_meta (key, value) VALUES ('users', ?1), ('seededAt', ?2)",
    String(N),
    String(now),
  );

  opts.log(`Rows (now = ${new Date(now).toISOString()}):`);
  // People: created over the last two years, newest last (rowid n = person n).
  await fill(
    db,
    "user",
    N,
    `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, locale)
     SELECT lower(hex(randomblob(16))), 'Person ' || n, ${EMAIL_SQL}, 1,
       CASE WHEN n % 10 < 6 THEN 'https://lh3.googleusercontent.com/a/' || lower(hex(randomblob(30))) END,
       ${now} - (${N} - n) * ${Math.floor((730 * DAY) / N)}, ${now} - (${N} - n) * ${Math.floor((730 * DAY) / N)},
       CASE n % 3 WHEN 0 THEN 'en' WHEN 1 THEN 'th' END
     FROM c`,
    opts,
  );
  for (const [i, email] of SCALE_ADMINS.entries()) {
    await run(
      db,
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?1, ?2, ?3, 1, ?4, ?4)",
      `scale-admin-${i + 1}`,
      `Admin ${i + 1}`,
      email,
      now,
    );
  }

  await run(
    db,
    `INSERT INTO oauthClient (id, clientId, clientSecret, disabled, skipConsent, enableEndSession, scopes,
       clientCredentialsScopes, createdAt, updatedAt, name, redirectUris, postLogoutRedirectUris,
       tokenEndpointAuthMethod, applicationType, grantTypes, responseTypes, requirePKCE, dpopBoundAccessTokens)
     SELECT value, value, lower(hex(randomblob(32))), 0, 1, 1, '["openid","profile","email","offline_access"]',
       '[]', ${now}, ${now}, value, json_array('https://' || value || '.example/callback'), '[]',
       'client_secret_post', 'web', '["authorization_code","refresh_token"]', '["code"]', 1, 0
     FROM json_each(?1)`,
    JSON.stringify(SCALE_CLIENTS),
  );
  const clientSql = (k: string) =>
    `(CASE ${k} % ${SCALE_CLIENTS.length} ${SCALE_CLIENTS.map((c, i) => `WHEN ${i} THEN '${c}'`).join(" ")} END)`;
  const userOf = (k: string) => `(SELECT id FROM user WHERE rowid = ((${k} - 1) % ${N}) + 1)`;

  // Sign-in links: everyone one (60% Google, 40% Apple), half of them a second. Provider tokens and
  // the ID token as Better Auth keeps them.
  await fill(
    db,
    "account",
    rows.account,
    `INSERT INTO account (id, accountId, providerId, userId, accessToken, refreshToken, idToken,
       accessTokenExpiresAt, scope, createdAt, updatedAt)
     SELECT lower(hex(randomblob(16))),
       CASE WHEN p = 'google' THEN printf('1%020d', n) ELSE printf('%06d.', n % 1000000) || lower(hex(randomblob(16))) || printf('.%04d', n % 10000) END,
       p, ${userOf("n")}, lower(hex(randomblob(90))), lower(hex(randomblob(50))), lower(hex(randomblob(450))),
       ${now} + 3600000, 'openid email profile', ${now} - n * 1000, ${now} - n * 1000
     FROM (SELECT n, CASE WHEN ((((n - 1) % ${N}) + 1) % 10 < 6) = (n <= ${N}) THEN 'google' ELSE 'apple' END AS p FROM c)`,
    opts,
  );

  // Sessions: two per person on average; 60% expired and never looked up again (Better Auth only
  // deletes an expired session when its cookie comes back).
  await fill(
    db,
    "session",
    rows.session,
    `INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, ipAddress, userAgent, userId,
       city, region, country, network)
     SELECT lower(hex(randomblob(16))), e, lower(hex(randomblob(16))), e - ${7 * DAY}, e - ${DAY},
       '203.0.113.' || (n % 255), '${UA}', ${userOf("n")}, 'Bangkok', 'Bangkok', 'TH', 'AIS Fibre'
     FROM (SELECT n, CASE WHEN n % 10 < 6 THEN ${now} - (n % ${60 * 24}) * 3600000 ELSE ${now} + (n % ${7 * 24}) * 3600000 END AS e FROM c)`,
    opts,
  );

  // Consents and the apps each person used: everyone Remy Sport, a fifth one more app.
  const consentClient = `(CASE WHEN n <= ${N} THEN '${SCALE_CLIENTS[0]}' ELSE ${clientSql("n")} END)`;
  await fill(
    db,
    "oauthConsent",
    rows.oauthConsent,
    `INSERT INTO oauthConsent (id, clientId, userId, scopes, createdAt, updatedAt)
     SELECT lower(hex(randomblob(16))), ${consentClient}, ${userOf("n")},
       json_quote('["openid","profile","email","offline_access"]'), ${now} - n * 1000, ${now} - n * 1000
     FROM c WHERE n <= ${N} OR n % ${SCALE_CLIENTS.length} <> 0`,
    opts,
  );
  await fill(
    db,
    "user_client_link",
    rows.user_client_link,
    `INSERT OR IGNORE INTO user_client_link (userId, clientId, firstSeenAt, lastSeenAt)
     SELECT ${userOf("n")}, ${consentClient}, ${now} - n * 1000, ${now} - n * 100 FROM c`,
    opts,
  );

  // App tokens (stored hashed by the provider: 43-character base64url). Access tokens last an hour,
  // so nearly all are expired; refresh tokens a month.
  await fill(
    db,
    "oauthRefreshToken",
    rows.oauthRefreshToken,
    `INSERT INTO oauthRefreshToken (id, token, clientId, userId, expiresAt, createdAt, scopes)
     SELECT lower(hex(randomblob(16))), lower(hex(randomblob(22))), ${clientSql("n")}, ${userOf("n")},
       ${now} + (n % 60 - 30) * ${DAY}, ${now} - (30 - n % 60) * ${DAY}, json_quote('["openid","profile","email","offline_access"]')
     FROM c`,
    opts,
  );
  await fill(
    db,
    "oauthAccessToken",
    rows.oauthAccessToken,
    `INSERT INTO oauthAccessToken (id, token, clientId, userId, expiresAt, createdAt, scopes)
     SELECT lower(hex(randomblob(16))), lower(hex(randomblob(22))), ${clientSql("n")}, ${userOf("n")},
       ${now} - (n % 1000) * 3600000 + 3600000, ${now} - (n % 1000) * 3600000, json_quote('["openid","profile","email"]')
     FROM c`,
    opts,
  );

  // Email codes and OAuth state/codes: Better Auth deletes expired ones only now and then.
  await fill(
    db,
    "verification",
    rows.verification,
    `INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt)
     SELECT lower(hex(randomblob(16))),
       CASE WHEN n % 2 = 0 THEN 'sign-in-otp-' || ${EMAIL_SQL} ELSE lower(hex(randomblob(16))) END,
       CASE WHEN n % 2 = 0 THEN lower(hex(randomblob(32))) || ':0' ELSE json_object('userId', ${userOf("n")}, 'clientId', 'remy-sport', 'redirectUri', 'https://remy-sport.example/callback', 'scope', 'openid profile email offline_access', 'codeChallenge', lower(hex(randomblob(32)))) END,
       ${now} - (n % 100 - 5) * 600000, ${now} - (n % 100) * 600000, ${now} - (n % 100) * 600000
     FROM c`,
    opts,
  );

  // Better Auth's rate-limit rows (one per IP and path, never deleted).
  await fill(
    db,
    "rateLimit",
    rows.rateLimit,
    `INSERT INTO rateLimit (id, key, count, lastRequest)
     SELECT lower(hex(randomblob(16))), '198.51.' || (n / 255) || '.' || (n % 255) || '/' || (CASE n % 3 WHEN 0 THEN 'sign-in/email-otp' WHEN 1 THEN 'email-otp/send-verification-otp' ELSE 'get-session' END),
       1 + n % 5, ${now} - n * 1000
     FROM c`,
    opts,
  );

  await fill(
    db,
    "disabled_user",
    rows.disabled_user,
    `INSERT INTO disabled_user (userId, disabledAt, disabledBy, reason)
     SELECT (SELECT id FROM user WHERE rowid = n * 997 % ${N} + 1), ${now} - n * 1000, '${SCALE_ADMINS[0]}', 'scale seed' FROM c`,
    opts,
  );

  // The audit log over 400 days, newest first: sign-in codes, sign-ins, failures, staff changes.
  const actions = [
    ["auth.otp_sent", "Sent 6-digit sign-in code", "success"],
    ["auth.sign_in", "Signed in with 6-digit email code", "success"],
    ["auth.sign_in", "Signed in with google", "success"],
    ["auth.otp_sent", "Sent 6-digit sign-in code", "success"],
    ["auth.sign_in", "Signed in with apple", "success"],
    ["auth.sign_in_failed", "Invalid or expired OTP code", "failed"],
    ["auth.otp_sent", "Sent 6-digit sign-in code", "success"],
    ["auth.sign_in", "Signed in with 6-digit email code", "success"],
    ["auth.turnstile_failed", "Blocked OTP request with invalid Turnstile token", "failed"],
    ["clients.update", "Updated client remy-sport", "success"],
  ] as const;
  const pick = (i: 0 | 1 | 2) =>
    `(CASE n % ${actions.length} ${actions.map((a, j) => `WHEN ${j} THEN '${a[i]}'`).join(" ")} END)`;
  await fill(
    db,
    "audit_log",
    rows.audit_log,
    `INSERT INTO audit_log (id, action, actorEmail, target, detail, ip, country, userAgent, createdAt, status)
     SELECT lower(hex(randomblob(18))), ${pick(0)}, 'person' || (n % ${N} + 1) || '@gmail.com',
       CASE WHEN n % ${actions.length} = 9 THEN 'remy-sport' ELSE 'email-otp' END, ${pick(1)},
       '203.0.113.' || (n % 255), 'TH', '${UA}', ${now} - n * ${Math.floor((400 * DAY) / rows.audit_log)}, ${pick(2)}
     FROM c`,
    opts,
    500_000,
  );

  opts.log("Indexes (built after the rows, as the migrations define them)…");
  const started = Date.now();
  const rest = schema.indexes.filter((sql) => !parentIndex(sql));
  for (const sql of rest) {
    await db.exec(sql.replaceAll(/\s*\n\s*/g, " "));
  }
  opts.log(`  ${rest.length} indexes in ${Date.now() - started} ms`);
}
