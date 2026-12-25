// Every procedure × every kind of caller (plans/scopes.md): the access rule each procedure declares
// on the contract (src/contract/access.ts), the scopes each caller holds (src/lib/access.ts) and the
// `authorize` middleware every router runs (src/app/rpc.ts), checked end to end with `call()`.
import { oc } from "@orpc/contract";
import { call, implement } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { router } from "../src/app/router";
import {
  REGISTRATION_ONLY_MESSAGE,
  REGISTRATION_PROCEDURE,
  authorize,
  grantAccess,
} from "../src/app/rpc";
import type { RpcContext } from "../src/app/rpc";
import { getAccessRule } from "../src/contract/access";
import type { AccessRule } from "../src/contract/access";
import { contractProcedures } from "../src/lib/mcp-tools";
import { ADMIN_SCOPES, BEARER_SCOPES, SCOPES } from "../src/lib/scopes";
import type { Scope } from "../src/lib/scopes";
import {
  asAnonymous,
  asCliToken,
  asLegacyHmac,
  asRegistration,
  asSession,
  asSignedCli,
  asToken,
} from "./_callers";
import { setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const MEMBER = "member@example.test";
const ENV = { ADMIN_EMAILS: ADMIN, BETTER_AUTH_SECRET: "test-only" };

// The staff check reads staff_member for anyone not in ADMIN_EMAILS: a local D1 (empty here, so
// MEMBER is not staff), every test inside a request scope.
setupTestEnv({ ADMIN_EMAILS: ADMIN });

/** plans/scopes.md's table, pinned: a rule that changes must change here too. */
const PLAN_RULES: Record<string, string> = {
  "account.me": "anonymous",
  "account.profile.update": "account:write",
  "account.setLocale": "account:write",
  "public.config": "anonymous",
  "public.docsTry": "anonymous",
  "account.apps": "account:read",
  "account.grants.list": "account:read",
  "account.grants.revoke": "account:write",
  "account.sessions.list": "account:read",
  "account.sessions.revoke": "account:write",
  "account.sessions.revokeOthers": "account:write",
  "account.delete": "account:write",
  "account.methods.list": "account:read",
  "account.methods.connect": "account:write",
  "account.methods.disconnect": "account:write",
  "account.email.use": "account:write",
  "account.email.change.start": "account:write",
  "account.email.change.confirm": "account:write",
  "account.passkeys.list": "account:read",
  "account.passkeys.rename": "account:write",
  "account.passkeys.remove": "account:write",
  "account.signIns.list": "account:read",
  "account.export": "account:read",
  "setup.status": "anonymous (full view: setup:read)",
  "setup.remove": "setup:remove",
  "setup.restore": "setup:write",
  "clients.list": "clients:read",
  "clients.register": "clients:write",
  "clients.update": "clients:write",
  "clients.delete": "clients:delete",
  "clients.credentials.list": "clients:read",
  "clients.credentials.issue": "clients:write",
  "clients.credentials.revoke": "clients:write",
  "users.list": "users:read",
  "users.revokeSessions": "users:revoke",
  "users.disable": "users:disable",
  "users.enable": "users:disable",
  "users.delete": "users:delete",
  "users.merge": "users:merge",
  "users.staff.list": "users:read",
  "users.staff.add": "staff:write",
  "users.staff.remove": "staff:remove",
  "audit.list": "audit:read",
  "audit.prune": "audit:prune",
  "audit.notices": "audit:read",
  "audit.health": "audit:read",
  "keys.list": "keys:read",
  "keys.retire": "keys:write",
  "keys.prune": "keys:prune",
  "keys.revoke": "keys:revoke",
  "apps.list": "apps:read",
  "apps.check": "apps:read",
  "apps.add": "apps:write",
  "apps.update": "apps:write",
  "apps.remove": "apps:remove",
};

function describeRule(rule: AccessRule | undefined): string {
  if (!rule) {
    return "none";
  }
  if (rule.kind === "scope") {
    return rule.scope;
  }
  return rule.fullView ? `anonymous (full view: ${rule.fullView})` : "anonymous";
}

/** Valid input for every procedure, so access (not validation) is what gets exercised. */
const SAMPLE_INPUT: Record<string, Readonly<Record<string, string | ReadonlyArray<string>>>> = {
  "account.me": {},
  "account.profile.update": { name: "Somchai" },
  "account.setLocale": { locale: "th" },
  "public.config": {},
  "public.docsTry": {},
  "account.apps": {},
  "account.grants.list": {},
  "account.grants.revoke": { clientId: "x" },
  "account.sessions.list": {},
  "account.sessions.revoke": { sessionId: "s" },
  "account.sessions.revokeOthers": {},
  "account.delete": { confirm: "someone@example.test" },
  "account.methods.list": {},
  "account.methods.connect": { provider: "google" },
  "account.methods.disconnect": { methodId: "m" },
  "account.email.use": { methodId: "m" },
  "account.email.change.start": { email: "new@example.com" },
  "account.email.change.confirm": { email: "new@example.com", code: "123456" },
  "account.passkeys.list": {},
  "account.passkeys.rename": { passkeyId: "p", name: "Laptop" },
  "account.passkeys.remove": { passkeyId: "p" },
  "account.signIns.list": {},
  "account.export": {},
  "setup.status": {},
  "setup.remove": { id: "mcp" },
  "setup.restore": { id: "email-otp" },
  "clients.list": {},
  "clients.register": { name: "x", redirectUris: ["https://x.example.test/cb"] },
  "clients.update": { clientId: "x" },
  "clients.delete": { clientId: "x" },
  "clients.credentials.list": {},
  "clients.credentials.issue": { clientId: "x" },
  "clients.credentials.revoke": { credentialId: "rc_x" },
  "users.list": {},
  "users.revokeSessions": { userId: "u" },
  "users.disable": { userId: "u" },
  "users.enable": { userId: "u" },
  "users.delete": { userId: "u" },
  "users.merge": { keepUserId: "u", mergeUserId: "v" },
  "users.staff.list": {},
  "users.staff.add": { email: "new-staff@example.test" },
  "users.staff.remove": { email: "new-staff@example.test" },
  "audit.list": {},
  "audit.prune": {},
  "audit.notices": {},
  "audit.health": {},
  "keys.list": {},
  "keys.retire": { keyId: "k" },
  "keys.prune": {},
  "keys.revoke": { keyId: "k" },
  "apps.list": {},
  "apps.check": { id: "remy-sport" },
  "apps.add": { id: "remy-sport", name: "Remy Sport" },
  "apps.update": { id: "remy-sport" },
  "apps.remove": { id: "remy-sport" },
};

type CallableProcedure = Parameters<typeof call>[0];

/** Router procedures by dotted path, walked from the assembled router. */
function routerProcedures(node: unknown, path: Array<string> = []): Map<string, CallableProcedure> {
  const out = new Map<string, CallableProcedure>();
  if (typeof node !== "object" || node === null) {
    return out;
  }
  if ("~orpc" in node) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- walked from the typed router
    out.set(path.join("."), node as CallableProcedure);
    return out;
  }
  const entries: Array<[string, unknown]> = Object.entries(node);
  for (const [key, child] of entries) {
    for (const [childPath, found] of routerProcedures(child, [...path, key])) {
      out.set(childPath, found);
    }
  }
  return out;
}

const ROUTER_PROCEDURES = routerProcedures(router);

function procedure(path: string): CallableProcedure {
  const found = ROUTER_PROCEDURES.get(path);
  if (!found) {
    throw new Error(`No router procedure at ${path}`);
  }
  return found;
}

type Outcome = "ok" | "UNAUTHORIZED" | "FORBIDDEN";

interface CallerCase {
  name: string;
  context: RpcContext;
  /** The scopes plans/scopes.md says this caller holds. */
  holds: ReadonlyArray<Scope>;
  /** What a caller without the scope gets, for an admin scope and an account scope. */
  deniedAdmin: Outcome;
  deniedSelf: Outcome;
}

const CALLERS: ReadonlyArray<CallerCase> = [
  {
    name: "anonymous",
    context: asAnonymous(ENV),
    holds: [],
    deniedAdmin: "UNAUTHORIZED",
    deniedSelf: "UNAUTHORIZED",
  },
  {
    name: "browser session, not staff",
    context: asSession(MEMBER, ENV),
    holds: ["account:read", "account:write"],
    deniedAdmin: "FORBIDDEN",
    deniedSelf: "FORBIDDEN",
  },
  {
    name: "browser session, staff",
    context: asSession(ADMIN, ENV),
    holds: ["account:read", "account:write", ...ADMIN_SCOPES],
    deniedAdmin: "FORBIDDEN",
    deniedSelf: "FORBIDDEN",
  },
  {
    name: "browser session, staff email in another case",
    context: asSession(ADMIN.toUpperCase(), ENV),
    holds: ["account:read", "account:write", ...ADMIN_SCOPES],
    deniedAdmin: "FORBIDDEN",
    deniedSelf: "FORBIDDEN",
  },
  {
    name: "signed CLI",
    context: asSignedCli(ENV),
    holds: ADMIN_SCOPES,
    deniedAdmin: "FORBIDDEN",
    deniedSelf: "UNAUTHORIZED",
  },
  {
    name: "legacy HMAC",
    context: asLegacyHmac(ENV),
    holds: ["clients:write"],
    deniedAdmin: "FORBIDDEN",
    deniedSelf: "UNAUTHORIZED",
  },
  {
    name: "MCP token, staff, every token scope",
    context: asToken(ADMIN, ["openid", ...BEARER_SCOPES], ENV),
    holds: BEARER_SCOPES,
    deniedAdmin: "FORBIDDEN",
    deniedSelf: "UNAUTHORIZED",
  },
  {
    name: "MCP token, staff, asks for scopes it may not carry",
    // Never-on-token scopes in the token's scope list grant nothing.
    context: asToken(ADMIN, ["openid", "clients:write", "keys:prune", "account:read"], ENV),
    holds: [],
    deniedAdmin: "FORBIDDEN",
    deniedSelf: "UNAUTHORIZED",
  },
  {
    name: "MCP token, user no longer staff",
    context: asToken(MEMBER, ["openid", ...BEARER_SCOPES], ENV),
    holds: [],
    deniedAdmin: "FORBIDDEN",
    deniedSelf: "UNAUTHORIZED",
  },
  {
    name: "command-line sign-in, staff",
    context: asCliToken(ADMIN, ENV),
    holds: ADMIN_SCOPES,
    deniedAdmin: "FORBIDDEN",
    deniedSelf: "UNAUTHORIZED",
  },
  {
    name: "command-line sign-in, not staff",
    context: asCliToken(MEMBER, ENV),
    holds: [],
    deniedAdmin: "FORBIDDEN",
    deniedSelf: "UNAUTHORIZED",
  },
];

/** What plans/scopes.md says `caller` gets from a procedure with `rule`. */
function expected(rule: AccessRule, caller: CallerCase): Outcome {
  if (rule.kind === "anonymous" || caller.holds.includes(rule.scope)) {
    return "ok";
  }
  return SCOPES[rule.scope].holder === "self" ? caller.deniedSelf : caller.deniedAdmin;
}

/**
 * "ok" when the caller gets past authorize, else the refusal's code. It asks the access check
 * itself (`grantAccess`, the one authorize runs), so no handler runs and nothing reaches D1.
 */
async function outcome(path: string, context: RpcContext): Promise<string> {
  const rule = RULES.get(path);
  if (!rule) {
    throw new Error(`No access rule at ${path}`);
  }
  try {
    await grantAccess(context, rule);
    return "ok";
  } catch (error: unknown) {
    if (typeof error !== "object" || error === null || !("code" in error)) {
      throw error;
    }
    return String(error.code);
  }
}

const PATHS = contractProcedures().map((p) => p.path);
const RULES = new Map(contractProcedures().map((p) => [p.path, getAccessRule(p.procedure)]));

describe("access rules", () => {
  it("are plans/scopes.md's table, for every procedure", () => {
    expect(Object.keys(PLAN_RULES).sort()).toEqual([...PATHS].sort());
    expect(Object.keys(SAMPLE_INPUT).sort()).toEqual([...PATHS].sort());
    for (const path of PATHS) {
      expect(describeRule(RULES.get(path)), path).toBe(PLAN_RULES[path]);
    }
  });

  it("let every kind of caller do exactly what its scopes allow", async () => {
    for (const caller of CALLERS) {
      for (const path of PATHS) {
        const rule = RULES.get(path);
        if (!rule) {
          throw new Error(`${path} has no rule`);
        }
        expect(await outcome(path, caller.context), `${caller.name} → ${path}`).toBe(
          expected(rule, caller),
        );
      }
    }
  });

  it("say what is missing to a token, and why to everyone else", async () => {
    await expect(
      call(
        procedure("clients.delete"),
        { clientId: "x" },
        {
          context: asToken(ADMIN, ["clients:read"], ENV),
        },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Missing scope: clients:delete" });
    await expect(
      call(procedure("clients.list"), {}, { context: asToken(MEMBER, ["clients:read"], ENV) }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Admin access required" });
    await expect(
      call(procedure("users.list"), {}, { context: asSession(MEMBER, ENV) }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Admin access required" });
    await expect(
      call(procedure("users.list"), {}, { context: asAnonymous(ENV) }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "Sign in required" });
    await expect(
      call(procedure("users.list"), {}, { context: asLegacyHmac(ENV) }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: "Missing scope: users:read" });
  });
});

describe("a registration credential", () => {
  it("reaches clients.register only: every other procedure is refused before the audit door", async () => {
    const context = asRegistration("x", ENV);
    for (const path of PATHS.filter((p) => p !== REGISTRATION_PROCEDURE)) {
      const rule = RULES.get(path);
      if (rule?.kind !== "scope") {
        continue; // Anyone's procedures: it is anyone there.
      }
      if (rule.scope !== "clients:write") {
        // Without the scope it is refused like the legacy HMAC: the scope is missing.
        expect(await outcome(path, context), path).not.toBe("ok");
        continue;
      }
      await expect(
        call(procedure(path), SAMPLE_INPUT[path], { context }),
        path,
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: REGISTRATION_ONLY_MESSAGE });
    }
  });
});

/** A request another site's page makes to the procedure (the browser adds its Origin). */
/** A POST to the procedure with only the headers given (no Origin unless asked). */
function bare(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost/api/rpc/${path.replaceAll(".", "/")}`, {
    method: "POST",
    headers,
  });
}

function foreign(path: string): Request {
  return new Request(`http://localhost/api/rpc/${path.replaceAll(".", "/")}`, {
    method: "POST",
    headers: { origin: "https://evil.example" },
  });
}

describe("CSRF", () => {
  it("refuses a browser session's writes from another site, never its reads", async () => {
    for (const path of PATHS) {
      const rule = RULES.get(path);
      const write = rule?.kind === "scope" && SCOPES[rule.scope].kind !== "read";
      const result = await outcome(path, asSession(ADMIN, ENV, { request: foreign(path) }));
      expect(result, path).toBe(write ? "FORBIDDEN" : "ok");
    }
  });

  it("refuses a session's writes that say nowhere where they came from (no Origin, no Referer)", async () => {
    for (const path of PATHS) {
      const rule = RULES.get(path);
      const write = rule?.kind === "scope" && SCOPES[rule.scope].kind !== "read";
      expect(await outcome(path, asSession(ADMIN, ENV, { request: bare(path) })), path).toBe(
        write ? "FORBIDDEN" : "ok",
      );
      const referred = bare(path, { referer: "http://localhost/account" });
      expect(await outcome(path, asSession(ADMIN, ENV, { request: referred })), path).toBe("ok");
      const own = bare(path, { origin: "http://localhost" });
      expect(await outcome(path, asSession(ADMIN, ENV, { request: own })), path).toBe("ok");
    }
  });

  it("does not apply to callers whose credential a browser can't send by itself", async () => {
    for (const path of ["setup.remove", "clients.delete", "keys.prune"]) {
      const signed = asSignedCli(ENV, foreign(path));
      expect(await outcome(path, signed), path).toBe("ok");
      // A command-line sign-in is a bearer token the CLI sends: no browser sends it by itself.
      expect(await outcome(path, asCliToken(ADMIN, ENV, "remy-id-cli", foreign(path))), path).toBe(
        "ok",
      );
      const token = { ...asToken(ADMIN, BEARER_SCOPES, ENV), request: foreign(path) };
      const tokenOutcome = await outcome(path, token);
      const rule = RULES.get(path);
      const scope = rule?.kind === "scope" ? rule.scope : null;
      const carried = BEARER_SCOPES.some((s) => s === scope);
      expect(tokenOutcome, path).toBe(carried ? "ok" : "FORBIDDEN");
    }
  });
});

describe("authorize", () => {
  it("refuses a procedure without an access rule (default deny)", async () => {
    const bare = { probe: oc.input(z.object({})).output(z.object({ ok: z.boolean() })) };
    const probe = implement(bare)
      .$context<RpcContext>()
      .use(authorize)
      .probe.handler(() => ({ ok: true }));
    await expect(call(probe, {}, { context: asSignedCli(ENV) })).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "This procedure has no access rule",
    });
  });

  it("runs exactly once, first, on every procedure of the assembled router", () => {
    expect(ROUTER_PROCEDURES.size).toBe(PATHS.length);
    for (const [path, found] of ROUTER_PROCEDURES) {
      const internals = found["~orpc"];
      const middlewares =
        "orderedMiddlewares" in internals && Array.isArray(internals.orderedMiddlewares)
          ? internals.orderedMiddlewares.map((entry: { middleware: unknown }) => entry.middleware)
          : [];
      expect(
        middlewares.filter((m) => m === authorize),
        path,
      ).toHaveLength(1);
      expect(middlewares[0], path).toBe(authorize);
    }
  });
});
