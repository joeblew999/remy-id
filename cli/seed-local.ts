// Seeds the LOCAL dev D1 database with realistic users, sessions, OAuth clients, consents and
// audit events so the admin GUI can be judged with real-looking density (not empty states).
// Talks only to the Cloudflare Vite plugin's Local Explorer API on localhost — never production.
//
//   bun run db:seed                      # dev server on http://localhost:5173
//   bun run db:seed -- --url http://localhost:5174
//   bun run db:seed -- --clear           # remove seeded rows only
//
// Every seeded row id starts with "seed_" (clients: clientId "seed-…"), so re-running replaces them
// and --clear removes them without touching real local accounts.
import { say, stop } from "./_lib";

const args = process.argv.slice(2);
const urlArg = args.indexOf("--url");
const base = (urlArg >= 0 ? args[urlArg + 1] : process.env.DEV_URL) ?? "http://localhost:5173";
const clearOnly = args.includes("--clear");

const host = new URL(base).hostname;
if (!["localhost", "127.0.0.1", "[::1]"].includes(host) && !host.endsWith(".localhost")) {
  stop(`Refusing to seed ${base}: only a local dev server is allowed.`);
}

const explorer = `${base}/cdn-cgi/local/explorer/api`;

/** Local Explorer: `{ result: [{ name, uuid }] }` → uuid of the DB binding. */
function parseDbUuid(body: unknown): string | null {
  const result = typeof body === "object" && body !== null && "result" in body ? body.result : null;
  if (!Array.isArray(result)) {
    return null;
  }
  const items: Array<unknown> = result;
  for (const db of items) {
    if (typeof db === "object" && db !== null && "name" in db && db.name === "DB" && "uuid" in db) {
      return typeof db.uuid === "string" ? db.uuid : null;
    }
  }
  return null;
}

/** Local Explorer: `{ success, errors: [{ message }] }`. */
function parseOutcome(body: unknown): { failed: boolean; messages: Array<string> } {
  if (typeof body !== "object" || body === null) {
    return { failed: true, messages: [] };
  }
  const failed = "success" in body && body.success === false;
  const errors: Array<unknown> = "errors" in body && Array.isArray(body.errors) ? body.errors : [];
  const messages = errors.map((e) =>
    typeof e === "object" && e !== null && "message" in e ? String(e.message) : "unknown error",
  );
  return { failed, messages };
}

async function dbId(): Promise<string> {
  const res = await fetch(`${explorer}/d1/database`).catch(() => null);
  if (!res?.ok) {
    stop(`Could not reach the Local Explorer at ${explorer}. Is \`bun run dev\` running there?`);
  }
  const uuid = parseDbUuid(await res.json());
  if (!uuid) {
    stop("No local D1 binding named DB found.");
  }
  return uuid;
}

async function exec(id: string, sql: string) {
  const res = await fetch(`${explorer}/d1/database/${id}/raw`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql }),
  });
  const outcome = parseOutcome(await res.json());
  if (!res.ok || outcome.failed) {
    const errors = outcome.messages;
    stop(`SQL failed: ${errors.join("; ") || res.status}\n${sql.slice(0, 400)}`);
  }
}

function lit(v: string | number | boolean | null): string {
  if (v === null) {
    return "NULL";
  }
  if (typeof v === "number") {
    return String(Math.round(v));
  }
  if (typeof v === "boolean") {
    return v ? "1" : "0";
  }
  return `'${v.replaceAll("'", "''")}'`;
}

function insert(table: string, row: Record<string, string | number | boolean | null>): string {
  const cols = Object.keys(row)
    .map((c) => `\`${c}\``)
    .join(", ");
  const vals = Object.values(row).map(lit).join(", ");
  return `INSERT INTO \`${table}\` (${cols}) VALUES (${vals});`;
}

// Deterministic PRNG so every run produces the same dataset.
let seed = 42;
function rand(): number {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
}
function pick<T>(items: ReadonlyArray<T>): T {
  return items[Math.floor(rand() * items.length)];
}

const now = Date.now();
const DAY = 86_400_000;

const FIRST = [
  "Ana",
  "Ben",
  "Chloé",
  "Dev",
  "Emeka",
  "Fatima",
  "Gus",
  "Hana",
  "Ivan",
  "Jules",
  "Kemi",
  "Liam",
  "Mei",
  "Noor",
  "Omar",
  "Priya",
  "Quinn",
  "Rosa",
  "Sven",
  "Tariq",
  "Uma",
  "Viktor",
  "Wen",
  "Yusuf",
];
const LAST = [
  "Okafor",
  "Lindqvist",
  "Moreau",
  "Patel",
  "Nguyen",
  "Haddad",
  "Silva",
  "Tanaka",
  "Kowalski",
  "Mensah",
  "Rossi",
  "Fischer",
];
const UAS = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0",
  "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
];
const IPS = ["203.0.113.14", "198.51.100.27", "192.0.2.61", "203.0.113.88", "198.51.100.140"];
const COUNTRIES = ["GB", "DE", "US", "NG", "JP", "IN", null];

const users = FIRST.map((first, i) => {
  const last = LAST[i % LAST.length];
  const created = now - Math.floor(rand() * 120 * DAY);
  return {
    id: `seed_user_${String(i).padStart(2, "0")}`,
    name: i % 5 === 3 ? "" : `${first} ${last}`,
    email: `${first
      .normalize("NFD")
      .replaceAll(/[^a-zA-Z]/g, "")
      .toLowerCase()}.${last.toLowerCase()}@example.test`,
    emailVerified: i % 7 !== 6,
    image: null,
    createdAt: created,
    updatedAt: created + Math.floor(rand() * 10 * DAY),
  };
});

const clients = [
  {
    clientId: "seed-remy-social",
    name: "Remy Social",
    type: "web",
    staffOnly: false,
    origin: "https://social.example.test",
  },
  {
    clientId: "seed-remy-workforce",
    name: "Remy Workforce",
    type: "web",
    staffOnly: true,
    origin: "https://workforce.example.test",
  },
  {
    clientId: "seed-remy-docs",
    name: "Remy Docs",
    type: "web",
    staffOnly: false,
    origin: "https://docs.example.test",
  },
  {
    clientId: "seed-remy-ios",
    name: "Remy iOS",
    type: "native",
    staffOnly: false,
    origin: "net.ubuntusoftware.remy",
  },
  {
    clientId: "seed-wingpost-sync",
    name: "Wingpost sync",
    type: "service",
    staffOnly: false,
    origin: "",
  },
  {
    clientId: "seed-hermoso-export",
    name: "Hermoso export",
    type: "service",
    staffOnly: false,
    origin: "",
  },
] as const;

const statements: Array<string> = [
  "DELETE FROM audit_log WHERE id LIKE 'seed_%';",
  "DELETE FROM oauthConsent WHERE id LIKE 'seed_%';",
  "DELETE FROM client_policy WHERE clientId LIKE 'seed-%';",
  "DELETE FROM oauthClient WHERE clientId LIKE 'seed-%';",
  "DELETE FROM session WHERE id LIKE 'seed_%';",
  "DELETE FROM user WHERE id LIKE 'seed_%';",
];

if (!clearOnly) {
  for (const u of users) {
    statements.push(insert("user", u));
  }

  let s = 0;
  for (const u of users) {
    const count = Math.floor(rand() * 3); // 0–2 active sessions
    for (let k = 0; k < count; k++) {
      const created = now - Math.floor(rand() * 6 * DAY);
      statements.push(
        insert("session", {
          id: `seed_session_${s++}`,
          expiresAt: created + 7 * DAY,
          token: `seed_token_${s}_${Math.floor(rand() * 1e9)}`,
          createdAt: created,
          updatedAt: created,
          ipAddress: pick(IPS),
          userAgent: pick(UAS),
          userId: u.id,
        }),
      );
    }
  }

  clients.forEach((c, i) => {
    const created = now - (40 - i * 6) * DAY;
    const service = c.type === "service";
    const native = c.type === "native";
    const redirect = service
      ? []
      : native
        ? [`${c.origin}:/oauth/callback`]
        : [`${c.origin}/api/auth/callback/remy-id`];
    statements.push(
      insert("oauthClient", {
        id: `seed_client_${i}`,
        clientId: c.clientId,
        clientSecret: native ? null : `seed-hashed-secret-${i}`,
        disabled: false,
        skipConsent: c.staffOnly,
        scopes: JSON.stringify(service ? [] : ["openid", "profile", "email", "offline_access"]),
        clientCredentialsScopes: JSON.stringify(service ? ["audit:read", "users:read"] : []),
        createdAt: created,
        updatedAt: created + 2 * DAY,
        name: c.name,
        redirectUris: JSON.stringify(redirect),
        postLogoutRedirectUris: JSON.stringify(service || native ? [] : [`${c.origin}/`]),
        tokenEndpointAuthMethod: native
          ? "none"
          : service
            ? "client_secret_basic"
            : "client_secret_post",
        applicationType: c.type,
        grantTypes: JSON.stringify(
          service ? ["client_credentials"] : ["authorization_code", "refresh_token"],
        ),
        responseTypes: JSON.stringify(service ? [] : ["code"]),
        requirePKCE: !service,
      }),
    );
    if (c.staffOnly) {
      statements.push(
        insert("client_policy", { clientId: c.clientId, staffOnly: 1, updatedAt: created }),
      );
    }
  });

  let g = 0;
  for (const u of users.slice(0, 16)) {
    for (const c of clients.filter((cl) => cl.type !== "service" && !cl.staffOnly)) {
      if (rand() < 0.5) {
        const created = now - Math.floor(rand() * 60 * DAY);
        statements.push(
          insert("oauthConsent", {
            id: `seed_consent_${g++}`,
            clientId: c.clientId,
            userId: u.id,
            scopes: JSON.stringify(["openid", "profile", "email"]),
            createdAt: created,
            updatedAt: created,
          }),
        );
      }
    }
  }

  const authEvents: Array<[string, string, string]> = [
    ["auth.otp_sent", "email-otp", "Sent 6-digit sign-in code"],
    ["auth.sign_in", "email-otp", "Signed in with 6-digit email code"],
    ["auth.sign_in", "email-otp", "Signed in with 6-digit email code"],
    ["auth.sign_in_failed", "email-otp", "Wrong or expired 6-digit code"],
    ["auth.turnstile_failed", "email-otp", "Turnstile verification failed"],
    ["auth.access_denied", "seed-remy-workforce", "Not in ADMIN_EMAILS for staff-only client"],
  ];
  const adminEvents: Array<[string, string, string]> = [
    ["client.created", "seed-remy-docs", "Registered web client"],
    ["client.updated", "seed-remy-social", "Updated redirect URIs"],
    ["client.secret_rotated", "seed-wingpost-sync", "Rotated client secret"],
    ["user.sessions_revoked", "ben.lindqvist@example.test", "Revoked 2 sessions"],
    ["grant.revoked", "seed-remy-docs", "Revoked app grant"],
    ["keys.retired", "jwks", "Retired signing key (25h grace)"],
  ];
  for (let e = 0; e < 180; e++) {
    const admin = rand() < 0.15;
    const [action, target, detail] = admin ? pick(adminEvents) : pick(authEvents);
    // Skew toward recent: half the events land in the last 24h.
    const age = e % 2 === 0 ? Math.floor(rand() * DAY) : Math.floor(rand() * 30 * DAY);
    statements.push(
      insert("audit_log", {
        id: `seed_audit_${String(e).padStart(3, "0")}`,
        action,
        actorEmail: admin ? "admin@remy-id.test" : pick(users).email,
        target,
        detail,
        createdAt: now - age,
        ip: pick(IPS),
        country: pick(COUNTRIES),
        userAgent: pick(UAS),
      }),
    );
  }
}

const id = await dbId();
for (let i = 0; i < statements.length; i += 40) {
  await exec(id, statements.slice(i, i + 40).join("\n"));
}

say(
  clearOnly
    ? "✓ Removed seeded rows from the local database."
    : `✓ Seeded ${users.length} users, ${clients.length} OAuth clients, consents, sessions and 180 audit events into the local database (${base}).`,
);
