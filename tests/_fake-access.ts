// A fake Cloudflare Zero Trust account for tests: the Access endpoints cli/admin-access.ts calls
// (organization, login methods, reusable policies, service tokens, applications), over a plain
// object. `accessAnswer` plugs into a fake CfApi (tests/environment.test.ts); `accessFetch` serves
// it as Cloudflare's HTTP envelopes, `"errors": null` included, for the real client.
import { z } from "zod";
import type { CfMethod, CfResult } from "../cli/cloudflare-api";

export interface FakeAccessApp {
  id: string;
  name: string;
  aud: string;
  domain: string;
  destinations: Array<{ type: string; uri: string }>;
  policies: Array<{ id: string; precedence: number }>;
  session_duration: string;
  allowed_idps: Array<string>;
}
export interface FakeAccessPolicy {
  id: string;
  name: string;
  decision: string;
  include: Array<unknown>;
  require: Array<unknown>;
}
export interface FakeServiceToken {
  id: string;
  name: string;
  client_id: string;
  client_secret: string;
  expires_at: string;
}

/** What the fake account holds. `org` is the team, or why it can't be read. */
export interface AccessWorld {
  org: { auth_domain: string } | "off" | "forbidden";
  /** Refuse writes with 403 (a token with only Read permissions). */
  readOnly?: boolean;
  idps: Array<{ id: string; name: string; type: string }>;
  apps: Array<FakeAccessApp>;
  policies: Array<FakeAccessPolicy>;
  tokens: Array<FakeServiceToken>;
  next: number;
}

export function accessWorld(overrides: Partial<AccessWorld> = {}): AccessWorld {
  return {
    org: { auth_domain: "remy.cloudflareaccess.com" },
    idps: [],
    apps: [],
    policies: [],
    tokens: [],
    next: 1,
    ...overrides,
  };
}

function ok(result: unknown): CfResult {
  return { ok: true, status: 200, result, errors: "", totalPages: 1 };
}
function fail(status: number, errors: string): CfResult {
  return { ok: false, status, result: null, errors, totalPages: null };
}

const AppBody = z.object({
  name: z.string(),
  domain: z.string(),
  destinations: z.array(z.object({ type: z.string(), uri: z.string() })),
  policies: z.array(z.object({ id: z.string(), precedence: z.number() })),
  session_duration: z.string(),
  allowed_idps: z.array(z.string()),
});
const PolicyBody = z.object({
  name: z.string(),
  decision: z.string(),
  include: z.array(z.unknown()),
  require: z.array(z.unknown()).default([]),
});

/** The Access answer for one call, or null when the path isn't Access's. */
export function accessAnswer(
  world: AccessWorld,
  account: string,
  method: CfMethod,
  path: string,
  query: Record<string, string | number> = {},
  body?: unknown,
): CfResult | null {
  const base = `/accounts/${account}/access`;
  if (!path.startsWith(`${base}/`)) {
    return null;
  }
  if (world.org === "forbidden") {
    return fail(403, "Authentication error");
  }
  if (world.org === "off") {
    return fail(404, "access.api.error.not_found: organization not found");
  }
  if (method !== "GET" && world.readOnly) {
    return fail(403, "Authentication error");
  }
  const id = () => `${world.next++}`;
  const rest = path.slice(base.length);
  let m: RegExpExecArray | null;

  if (rest === "/organizations" && method === "GET") {
    return ok({ auth_domain: world.org.auth_domain, name: "Remy" });
  }
  if (rest === "/identity_providers") {
    if (method === "GET") {
      return ok(world.idps);
    }
    const idp = {
      id: `idp-${id()}`,
      ...z.object({ name: z.string(), type: z.string() }).parse(body),
    };
    world.idps.push(idp);
    return ok(idp);
  }
  if (rest === "/service_tokens") {
    if (method === "GET") {
      const name = String(query.name ?? "");
      // The list never carries the secret.
      return ok(
        world.tokens
          .filter((t) => !name || t.name === name)
          .map(({ client_secret: _secret, ...token }) => token),
      );
    }
    const n = id();
    const token = {
      id: `tok-${n}`,
      name: z.object({ name: z.string() }).parse(body).name,
      client_id: `client-${n}.access`,
      client_secret: `secret-${n}`,
      expires_at: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    };
    world.tokens.push(token);
    return ok(token);
  }
  if ((m = /^\/service_tokens\/([^/]+)(?:\/(rotate|refresh))?$/.exec(rest))) {
    const token = world.tokens.find((t) => t.id === m?.[1]);
    if (!token) {
      return fail(404, "not found");
    }
    if (m[2] === "rotate") {
      token.client_secret = `rotated-${id()}`;
      return ok(token);
    }
    if (m[2] === "refresh") {
      token.expires_at = new Date(Date.now() + 365 * 86_400_000).toISOString();
      const { client_secret: _secret, ...rest } = token;
      return ok(rest);
    }
    if (method === "DELETE") {
      world.tokens = world.tokens.filter((t) => t !== token);
      return ok({ id: token.id });
    }
  }
  if (rest === "/policies") {
    if (method === "GET") {
      return ok(world.policies);
    }
    const policy = { id: `pol-${id()}`, ...PolicyBody.parse(body) };
    world.policies.push(policy);
    return ok(policy);
  }
  if ((m = /^\/policies\/([^/]+)$/.exec(rest))) {
    const index = world.policies.findIndex((p) => p.id === m?.[1]);
    if (index < 0) {
      return fail(404, "not found");
    }
    if (method === "DELETE") {
      if (world.apps.some((app) => app.policies.some((p) => p.id === m?.[1]))) {
        return fail(400, "policy is in use by an application");
      }
      world.policies.splice(index, 1);
      return ok({ id: m[1] });
    }
    const policy = { id: m[1] ?? "", ...PolicyBody.parse(body) };
    world.policies[index] = policy;
    return ok(policy);
  }
  if (rest === "/apps") {
    if (method === "GET") {
      const name = String(query.name ?? "");
      return ok(world.apps.filter((a) => !name || a.name === name));
    }
    const n = id();
    const app = { id: `app-${n}`, aud: `aud-${n}`, ...AppBody.parse(body) };
    world.apps.push(app);
    return ok(app);
  }
  if ((m = /^\/apps\/([^/]+)$/.exec(rest))) {
    const index = world.apps.findIndex((a) => a.id === m?.[1]);
    const found = world.apps[index];
    if (!found) {
      return fail(404, "not found");
    }
    if (method === "DELETE") {
      world.apps.splice(index, 1);
      return ok({ id: found.id });
    }
    const app = { id: found.id, aud: found.aud, ...AppBody.parse(body) };
    world.apps[index] = app;
    return ok(app);
  }
  return fail(500, `no fake for ${method} ${path}`);
}

/** The world as Cloudflare's HTTP API, with `"errors": null` on good answers as some endpoints send. */
export function accessFetch(world: AccessWorld, account: string, calls: Array<string> = []) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const method = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).parse(init.method ?? "GET");
    const path = parsed.pathname.replace(/^\/client\/v4/, "");
    calls.push(`${method} ${path}`);
    const query = Object.fromEntries(parsed.searchParams);
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const answer =
      accessAnswer(world, account, method, path, query, body) ?? fail(404, "not found");
    return Response.json(
      {
        success: answer.ok,
        errors: answer.ok ? null : [{ code: 1000, message: answer.errors }],
        messages: null,
        result: answer.result,
        result_info: answer.ok && Array.isArray(answer.result) ? { total_pages: 1 } : null,
      },
      { status: answer.status },
    );
  };
}
