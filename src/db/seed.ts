// Sample data for the LOCAL dev database: users, sessions, OAuth clients, consents and audit events,
// so the admin GUI can be judged with real-looking density (not empty states).
//
//   bun run db:seed        # = void db seed: resets the local database, re-applies every migration,
//                          #   then runs this file. Restart `bun run dev` afterwards.
//
// `void db seed` only ever writes the local database (it has no --remote). Every seeded id starts
// with "seed_" (clients: clientId "seed-…"), and the dataset is the same on every run.
import { oauthClientTable, oauthConsentTable, sessionTable, userTable } from "@auth-schema";
import { auditLog, clientPolicy } from "@schema";
import { defineSeed } from "void/seed";

// Deterministic PRNG so every run produces the same dataset.
let seed = 42;
function rand(): number {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
}
function pick<T>(items: ReadonlyArray<T>): T {
  return items[Math.floor(rand() * items.length)];
}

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

const CLIENTS = [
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

const AUTH_EVENTS: ReadonlyArray<readonly [string, string, string]> = [
  ["auth.otp_sent", "email-otp", "Sent 6-digit sign-in code"],
  ["auth.sign_in", "email-otp", "Signed in with 6-digit email code"],
  ["auth.sign_in", "email-otp", "Signed in with 6-digit email code"],
  ["auth.sign_in_failed", "email-otp", "Wrong or expired 6-digit code"],
  ["auth.turnstile_failed", "email-otp", "Turnstile verification failed"],
  ["auth.access_denied", "seed-remy-workforce", "Not in ADMIN_EMAILS for staff-only client"],
];
const ADMIN_EVENTS: ReadonlyArray<readonly [string, string, string]> = [
  ["client.created", "seed-remy-docs", "Registered web client"],
  ["client.updated", "seed-remy-social", "Updated redirect URIs"],
  ["client.secret_rotated", "seed-wingpost-sync", "Rotated client secret"],
  ["user.sessions_revoked", "ben.lindqvist@example.test", "Revoked 2 sessions"],
  ["grant.revoked", "seed-remy-docs", "Revoked app grant"],
  ["keys.retired", "jwks", "Retired signing key (25h grace)"],
];

/** Audit rows per INSERT, well under SQLite's bound-parameter limit. */
const BATCH = 50;

/** The Remy ID tables this seed writes (Better Auth's come from `@auth-schema`). */
const tables = { auditLog, clientPolicy };

export default defineSeed<typeof tables>(async ({ db }) => {
  const now = Date.now();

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
      createdAt: new Date(created),
      updatedAt: new Date(created + Math.floor(rand() * 10 * DAY)),
    };
  });
  await db.insert(userTable).values(users);

  const sessions: Array<typeof sessionTable.$inferInsert> = [];
  let s = 0;
  for (const u of users) {
    const count = Math.floor(rand() * 3); // 0–2 active sessions
    for (let k = 0; k < count; k++) {
      const created = now - Math.floor(rand() * 6 * DAY);
      const id = `seed_session_${s++}`;
      sessions.push({
        id,
        expiresAt: new Date(created + 7 * DAY),
        token: `seed_token_${s}_${Math.floor(rand() * 1e9)}`,
        createdAt: new Date(created),
        updatedAt: new Date(created),
        ipAddress: pick(IPS),
        userAgent: pick(UAS),
        userId: u.id,
      });
    }
  }
  if (sessions.length > 0) {
    await db.insert(sessionTable).values(sessions);
  }

  const clients = CLIENTS.map((c, i) => {
    const created = now - (40 - i * 6) * DAY;
    const service = c.type === "service";
    const native = c.type === "native";
    const redirect = service
      ? []
      : native
        ? [`${c.origin}:/oauth/callback`]
        : [`${c.origin}/api/auth/callback/remy-id`];
    return {
      id: `seed_client_${i}`,
      clientId: c.clientId,
      clientSecret: native ? null : `seed-hashed-secret-${i}`,
      disabled: false,
      skipConsent: c.staffOnly,
      scopes: service ? [] : ["openid", "profile", "email", "offline_access"],
      clientCredentialsScopes: service ? ["audit:read", "users:read"] : [],
      createdAt: new Date(created),
      updatedAt: new Date(created + 2 * DAY),
      name: c.name,
      redirectUris: redirect,
      postLogoutRedirectUris: service || native ? [] : [`${c.origin}/`],
      tokenEndpointAuthMethod: native
        ? "none"
        : service
          ? "client_secret_basic"
          : "client_secret_post",
      applicationType: c.type,
      grantTypes: service ? ["client_credentials"] : ["authorization_code", "refresh_token"],
      responseTypes: service ? [] : ["code"],
      requirePKCE: !service,
    } satisfies typeof oauthClientTable.$inferInsert;
  });
  await db.insert(oauthClientTable).values(clients);
  const policies = CLIENTS.flatMap((c, i) =>
    c.staffOnly
      ? [{ clientId: c.clientId, staffOnly: 1, updatedAt: now - (40 - i * 6) * DAY }]
      : [],
  );
  await db.insert(clientPolicy).values(policies);

  const consents: Array<typeof oauthConsentTable.$inferInsert> = [];
  let g = 0;
  for (const u of users.slice(0, 16)) {
    for (const c of CLIENTS.filter((cl) => cl.type !== "service" && !cl.staffOnly)) {
      if (rand() < 0.5) {
        const created = now - Math.floor(rand() * 60 * DAY);
        consents.push({
          id: `seed_consent_${g++}`,
          clientId: c.clientId,
          userId: u.id,
          scopes: ["openid", "profile", "email"],
          createdAt: new Date(created),
          updatedAt: new Date(created),
        });
      }
    }
  }
  if (consents.length > 0) {
    await db.insert(oauthConsentTable).values(consents);
  }

  const audit: Array<typeof auditLog.$inferInsert> = [];
  for (let e = 0; e < 180; e++) {
    const admin = rand() < 0.15;
    const [action, target, detail] = admin ? pick(ADMIN_EVENTS) : pick(AUTH_EVENTS);
    // Skew toward recent: half the events land in the last 24h.
    const age = e % 2 === 0 ? Math.floor(rand() * DAY) : Math.floor(rand() * 30 * DAY);
    audit.push({
      id: `seed_audit_${String(e).padStart(3, "0")}`,
      action,
      actorEmail: admin ? "admin@remy-id.test" : pick(users).email,
      target,
      detail,
      createdAt: now - age,
      ip: pick(IPS),
      country: pick(COUNTRIES),
      userAgent: pick(UAS),
    });
  }
  for (let i = 0; i < audit.length; i += BATCH) {
    await db.insert(auditLog).values(audit.slice(i, i + BATCH));
  }
});
