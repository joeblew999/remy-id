// MCP tokens carry scopes (plans/scopes.md step 9): the token rules (src/lib/bearer.ts), what
// `bun run setup mcp` registers (connectorScopes), the `stale` client state, the scopes /api/mcp
// advertises, a scope change ending the client's tokens, and the /api/mcp door itself
// (src/app/mcp-door.ts): tools/list follows the caller's scopes, hints come from the scope kind,
// and no account/public procedure is ever a tool.
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { serveMcp } from "../src/app/mcp-door";
import type { Credential } from "../src/lib/access";
import type { D1DatabaseLike } from "../cli/d1";
import { bearerFacts, mcpBearerDecision, mcpScopesSupported } from "../src/lib/bearer";
import type { BearerFacts } from "../src/lib/bearer";
import { registerClient } from "../src/lib/clients";
import { MCP_TOOLS } from "../src/lib/mcp-tools";
import {
  BEARER_SCOPES,
  DEFAULT_CONNECTOR_SCOPES,
  OIDC_SCOPES,
  annotationsFor,
  connectorScopes,
  scopeInfo,
} from "../src/lib/scopes";
import { mcpClientState, mcpRegisteredScopes } from "../src/lib/setup-mcp";
import {
  REMY_ID_MCP_CLIENT_ID,
  REMY_ID_MCP_REDIRECT_URIS,
  remyIdSite,
} from "../src/lib/setup-spec";
import { DEFAULT_TARGET } from "../src/lib/deploy-targets";

const REMY_ID_MCP_URL = remyIdSite(DEFAULT_TARGET).mcpUrl;
import { exec, row, setupTestEnv } from "./_env";

vi.mock("void/auth", () => ({ getSession: () => null }));

const STAFF = "staff@example.test";
const MEMBER = "member@example.test";
const META = { ip: null, country: null, userAgent: null };
const ANONYMOUS: Credential = { kind: "anonymous" };

const fx = setupTestEnv({ ADMIN_EMAILS: STAFF });

function facts(overrides: Partial<BearerFacts> = {}): BearerFacts {
  return {
    clientId: REMY_ID_MCP_CLIENT_ID,
    userId: "user-staff",
    email: STAFF,
    scopes: [...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES],
    audiences: [REMY_ID_MCP_URL],
    ...overrides,
  };
}

async function registerMcp(db: D1DatabaseLike, scopes: ReadonlyArray<string>) {
  return registerClient(
    {
      clientId: REMY_ID_MCP_CLIENT_ID,
      name: "Remy ID MCP",
      // A public client, as `bun run setup mcp` registers it (plans/product.md stage 8).
      applicationType: "native",
      redirectUris: [...REMY_ID_MCP_REDIRECT_URIS],
      scopes: [...scopes],
      staffOnly: true,
      skipConsent: false,
      rotate: false,
    },
    null,
    META,
  );
}

describe("bearer facts and the /api/mcp token rules", () => {
  it("reads an active RFC 7662 payload; anything else is no token", () => {
    const payload = {
      active: true,
      client_id: REMY_ID_MCP_CLIENT_ID,
      sub: "u1",
      scope: "openid setup:read",
      aud: REMY_ID_MCP_URL,
    };
    expect(bearerFacts(payload, ` ${STAFF} `)).toEqual({
      clientId: REMY_ID_MCP_CLIENT_ID,
      userId: "u1",
      email: STAFF,
      scopes: ["openid", "setup:read"],
      audiences: [REMY_ID_MCP_URL],
    });
    expect(bearerFacts({ ...payload, aud: undefined }, STAFF)?.audiences).toEqual([]);
    expect(bearerFacts({ ...payload, active: false }, STAFF)).toBeNull();
    expect(bearerFacts(payload, null)).toBeNull();
    expect(bearerFacts({ active: true, client_id: "x" }, STAFF)).toBeNull();
  });

  it("takes only remy-id-mcp tokens for this resource, acting with registered Remy ID scopes", () => {
    const registered = [...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES];
    const ok = mcpBearerDecision(facts(), registered, REMY_ID_MCP_URL);
    expect(ok.ok && ok.scopes).toEqual([...DEFAULT_CONNECTOR_SCOPES]);
    expect(ok.ok && ok.credential).toMatchObject({ kind: "user-token", email: STAFF });

    expect(
      mcpBearerDecision(facts({ clientId: "wingpost" }), registered, REMY_ID_MCP_URL),
    ).toMatchObject({
      ok: false,
    });
    expect(
      mcpBearerDecision(
        facts({ audiences: ["https://elsewhere.example/api"] }),
        registered,
        REMY_ID_MCP_URL,
      ),
    ).toMatchObject({ ok: false });
    // An opaque token asked for without `resource` has no audience.
    expect(mcpBearerDecision(facts({ audiences: [] }), registered, REMY_ID_MCP_URL).ok).toBe(true);
    expect(
      mcpBearerDecision(facts({ scopes: [...OIDC_SCOPES] }), registered, REMY_ID_MCP_URL),
    ).toEqual({
      ok: false,
      description: "This token carries no Remy ID scopes: connect again to grant them.",
    });
    // Self and never-on-token scopes are not taken from a token, whatever it says.
    const sneaky = mcpBearerDecision(
      facts({ scopes: ["account:write", "clients:write", "users:revoke", "setup:read"] }),
      [...registered, "account:write", "clients:write", "users:revoke"],
      REMY_ID_MCP_URL,
    );
    expect(sneaky.ok && sneaky.scopes).toEqual(["setup:read"]);
  });

  it("drops a scope the client is no longer registered for at once (setup mcp -- --revoke)", () => {
    const withoutRemove = [...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES].filter(
      (scope) => scope !== "setup:remove",
    );
    const decision = mcpBearerDecision(facts(), withoutRemove, REMY_ID_MCP_URL);
    expect(decision.ok && decision.scopes).not.toContain("setup:remove");
    expect(decision.ok && decision.credential.scopes).not.toContain("setup:remove");
    expect(
      mcpBearerDecision(
        facts({ scopes: ["openid", "setup:remove"] }),
        withoutRemove,
        REMY_ID_MCP_URL,
      ).ok,
    ).toBe(false);
  });

  it("advertises the OIDC scopes plus the Remy ID scopes the client is registered for", () => {
    expect(mcpScopesSupported([])).toEqual([...OIDC_SCOPES]);
    expect(mcpScopesSupported(["openid", "setup:read", "clients:write", "account:read"])).toEqual([
      ...OIDC_SCOPES,
      "setup:read",
    ]);
  });
});

describe("what bun run setup mcp registers", () => {
  const none = { grant: [], revoke: [] };

  it("starts a new (or pre-scopes) client from the defaults, setup:remove included", () => {
    for (const current of [[], [...OIDC_SCOPES]]) {
      const result = connectorScopes(current, none);
      expect(result).toEqual({
        ok: true,
        scopes: [...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES],
        remy: [...DEFAULT_CONNECTOR_SCOPES],
      });
    }
    expect(DEFAULT_CONNECTOR_SCOPES).toContain("setup:remove");
    expect(DEFAULT_CONNECTOR_SCOPES).not.toContain("clients:delete");
  });

  it("keeps what the client has; --grant adds and --revoke removes token scopes only", () => {
    const granted = connectorScopes([...OIDC_SCOPES, "setup:read"], {
      grant: ["clients:delete"],
      revoke: [],
    });
    expect(granted.ok && granted.remy).toEqual(["setup:read", "clients:delete"]);
    const revoked = connectorScopes([...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES], {
      grant: [],
      revoke: ["setup:remove"],
    });
    expect(revoked.ok && revoked.remy).toEqual(
      DEFAULT_CONNECTOR_SCOPES.filter((scope) => scope !== "setup:remove"),
    );
    for (const scope of ["clients:write", "account:read", "nope"]) {
      expect(connectorScopes([], { grant: [scope], revoke: [] }).ok).toBe(false);
    }
    // The order follows BEARER_SCOPES, whatever order the flags came in.
    const all = connectorScopes([], { grant: [...BEARER_SCOPES].reverse(), revoke: [] });
    expect(all.ok && all.remy).toEqual([...BEARER_SCOPES]);
  });
});

/** remy-id-mcp's tokens in `table`. */
async function count(table: "oauthAccessToken" | "oauthRefreshToken"): Promise<number> {
  const found = await row<{ n: number }>(
    fx.db,
    `SELECT COUNT(*) AS n FROM ${table} WHERE clientId = ?`,
    REMY_ID_MCP_CLIENT_ID,
  );
  return Number(found?.n ?? 0);
}

/** One more access and refresh token for remy-id-mcp (and its staff person). */
async function seedTokens() {
  const now = Date.now();
  await exec(
    fx.db,
    "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT DO NOTHING",
    "user-staff",
    "Staff",
    STAFF,
    now,
    now,
  );
  const n = await count("oauthAccessToken");
  await exec(
    fx.db,
    "INSERT INTO oauthRefreshToken (id, token, clientId, userId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)",
    `r${n}`,
    `rt${n}`,
    REMY_ID_MCP_CLIENT_ID,
    "user-staff",
    now + 60_000,
    now,
    "[]",
  );
  await exec(
    fx.db,
    "INSERT INTO oauthAccessToken (id, token, clientId, userId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)",
    `a${n}`,
    `at${n}`,
    REMY_ID_MCP_CLIENT_ID,
    "user-staff",
    now + 60_000,
    now,
    "[]",
  );
}

describe("the MCP client in the database", () => {
  it("is stale while registered for no Remy ID scope, ok once setup grants them", async () => {
    expect(await mcpClientState()).toBe("missing");
    expect(await mcpRegisteredScopes()).toEqual([...OIDC_SCOPES]);
    await registerMcp(fx.db, OIDC_SCOPES);
    expect(await mcpClientState()).toBe("stale");
    await registerMcp(fx.db, [...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES]);
    expect(await mcpClientState()).toBe("ok");
    expect(await mcpRegisteredScopes()).toEqual([...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES]);
  });

  it("asks for a new setup while it still needs a secret (an older setup's web client)", async () => {
    await registerClient(
      {
        clientId: REMY_ID_MCP_CLIENT_ID,
        name: "Remy ID MCP",
        applicationType: "web",
        redirectUris: [...REMY_ID_MCP_REDIRECT_URIS],
        scopes: [...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES],
        staffOnly: true,
        skipConsent: false,
        rotate: false,
      },
      null,
      META,
    );
    expect(await mcpClientState()).toBe("confidential");
  });

  it("ends the client's tokens when its scopes change, and only then (R6)", async () => {
    await registerMcp(fx.db, [...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES]);
    await seedTokens();
    await registerMcp(fx.db, [...DEFAULT_CONNECTOR_SCOPES, ...OIDC_SCOPES]);
    expect([await count("oauthAccessToken"), await count("oauthRefreshToken")]).toEqual([1, 1]);
    await registerMcp(fx.db, [...OIDC_SCOPES, "setup:read"]);
    expect([await count("oauthAccessToken"), await count("oauthRefreshToken")]).toEqual([0, 0]);
    const audit = await row<{ detail: string }>(
      fx.db,
      "SELECT detail FROM audit_log WHERE target = ? ORDER BY rowid DESC LIMIT 1",
      REMY_ID_MCP_CLIENT_ID,
    );
    expect(String(audit?.detail)).toContain("scopes changed, 2 token(s) ended");
  });
});

describe("the /api/mcp door", () => {
  let session: Credential;

  beforeEach(async () => {
    session = ANONYMOUS;
    await fx.run(() => registerMcp(fx.db, [...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES]));
  });

  async function post(method: string, params: object, token?: BearerFacts | null) {
    const req = new Request("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token !== undefined ? { authorization: "Bearer test-token" } : null),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return serveMcp(req, fx.env, { verify: async () => token ?? null, session: () => session });
  }

  interface ListedTool {
    name: string;
    annotations?: object;
  }

  async function toolNames(token?: BearerFacts | null): Promise<Array<string>> {
    const res = await post("tools/list", {}, token);
    expect(res.status).toBe(200);
    const body: { result?: { tools?: Array<ListedTool> } } = await res.json();
    return (body.result?.tools ?? []).map((tool) => tool.name);
  }

  it("401s with where to sign in and which scopes to ask for", async () => {
    const res = await post("tools/list", {});
    expect(res.status).toBe(401);
    const header = res.headers.get("www-authenticate") ?? "";
    expect(header).toContain("resource_metadata=");
    expect(header).toContain(`scope="${[...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES].join(" ")}"`);
    expect(header).not.toContain("invalid_token");
  });

  it("401s invalid_token for a bad token, another app's, or one without Remy ID scopes", async () => {
    for (const token of [
      null,
      facts({ clientId: "wingpost" }),
      facts({ scopes: [...OIDC_SCOPES] }),
      facts({ audiences: ["https://elsewhere.example"] }),
    ]) {
      const res = await post("tools/list", {}, token);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
      expect(res.headers.get("www-authenticate")).toContain("scope=");
    }
  });

  it("403s a token whose person is not staff", async () => {
    const res = await post("tools/list", {}, facts({ email: MEMBER }));
    expect(res.status).toBe(403);
  });

  it("lists exactly the tools the token's scopes unlock, with hints from the scope kind", async () => {
    const res = await post("tools/list", {}, facts());
    const body: { result?: { tools?: Array<ListedTool> } } = await res.json();
    const tools = body.result?.tools ?? [];
    const expected = MCP_TOOLS.filter((tool) => DEFAULT_CONNECTOR_SCOPES.includes(tool.scope));
    expect(tools.map((tool) => tool.name).sort()).toEqual(expected.map((tool) => tool.name).sort());
    for (const tool of tools) {
      const access = MCP_TOOLS.find((candidate) => candidate.name === tool.name);
      expect(tool.annotations).toMatchObject(
        annotationsFor(scopeInfo(access?.scope ?? "setup:read").kind),
      );
    }
    expect(await toolNames(facts({ scopes: ["openid", "setup:read"] }))).toEqual(["setup_status"]);
  });

  it("offers clients_delete only once the client is registered for it and the token carries it", async () => {
    const withDelete = facts({
      scopes: [...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES, "clients:delete"],
    });
    expect(await toolNames(withDelete)).not.toContain("clients_delete");
    await registerMcp(fx.db, [...OIDC_SCOPES, ...DEFAULT_CONNECTOR_SCOPES, "clients:delete"]);
    expect(await toolNames(withDelete)).toContain("clients_delete");
    expect(await toolNames(facts())).not.toContain("clients_delete");
  });

  it("refuses a call to a tool the token's scopes don't unlock", async () => {
    const res = await post(
      "tools/call",
      { name: "setup_remove", arguments: { item: "turnstile" } },
      facts({ scopes: ["openid", "setup:read"] }),
    );
    const body: { error?: { message?: string } } = await res.json();
    expect(body.error?.message).toContain("not found");
  });

  it("gives a staff session every tool, and never an account or public procedure", async () => {
    session = {
      kind: "session",
      user: { id: "user-staff", email: STAFF, name: null, emailVerified: true },
      sessionId: "s1",
    };
    const names = await toolNames();
    expect(names.sort()).toEqual(MCP_TOOLS.map((tool) => tool.name).sort());
    expect(names.some((name) => /^(account|public)/.test(name))).toBe(false);
    expect(MCP_TOOLS.every((tool) => !/^(account|public)\./.test(tool.path))).toBe(true);
  });
});
