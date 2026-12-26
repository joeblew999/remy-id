// Rate limits on /api/auth/* (server/lib/auth-rate-limits.ts, src/middleware/00.auth-rate-limit.ts):
// which count each request adds to, under which key, and that void.config.ts declares every limiter.
// The built Worker refusing the fourth code to one address is in tests/http.test.ts.
import { describe, expect, it } from "vite-plus/test";
import config from "../void.config";
import {
  AUTH_LIMITERS,
  authLimitChecks,
  refusedFor,
  requestIp,
  tooManyRequests,
} from "../server/lib/auth/auth-rate-limits";
import type { AuthLimiterEnv, RateLimiterBinding } from "../server/lib/auth/auth-rate-limits";

const ORIGIN = "https://remy-id.test";
const IP = "198.51.100.7";

function post(path: string, body: string, headers: Record<string, string>): Request {
  return new Request(`${ORIGIN}/api/auth${path}`, {
    method: "POST",
    headers: { "cf-connecting-ip": IP, "content-length": String(body.length), ...headers },
    body,
  });
}

function form(path: string, fields: Record<string, string>, headers = {}): Request {
  return post(path, new URLSearchParams(fields).toString(), {
    "content-type": "application/x-www-form-urlencoded",
    ...headers,
  });
}

function json(path: string, value: unknown): Request {
  return post(path, JSON.stringify(value), { "content-type": "application/json" });
}

function b64url(value: string): string {
  return btoa(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A limiter that allows `limit` calls per key, as Cloudflare's does within one period. */
function fakeLimiter(limit: number): RateLimiterBinding & { calls: Array<string> } {
  const counts = new Map<string, number>();
  const calls: Array<string> = [];
  return {
    calls,
    limit: async ({ key }) => {
      calls.push(key);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= limit };
    },
  };
}

describe("which counts a request adds to", () => {
  it("token, introspection and revocation count per client id, wherever it is sent", async () => {
    const basic = `Basic ${btoa("remy-sport:secret")}`;
    expect(
      await authLimitChecks(
        form("/oauth2/token", { grant_type: "refresh_token" }, { authorization: basic }),
      ),
    ).toEqual([{ role: "client", key: "token:client:remy-sport" }]);
    expect(
      await authLimitChecks(form("/oauth2/introspect", { client_id: "wingpost", token: "t" })),
    ).toEqual([{ role: "client", key: "introspect:client:wingpost" }]);
    expect(
      await authLimitChecks(json("/oauth2/revoke", { client_id: "hermoso", token: "t" })),
    ).toEqual([{ role: "client", key: "revoke:client:hermoso" }]);
    // private_key_jwt: the assertion's subject is the client.
    const assertion = `${b64url("{}")}.${b64url(JSON.stringify({ sub: "remy-docs" }))}.sig`;
    expect(await authLimitChecks(form("/oauth2/token", { client_assertion: assertion }))).toEqual([
      { role: "client", key: "token:client:remy-docs" },
    ]);
    // A Basic client id is form-encoded first (RFC 6749 §2.3.1).
    expect(
      await authLimitChecks(
        form("/oauth2/token", {}, { authorization: `Basic ${btoa("app%3Aone:s")}` }),
      ),
    ).toEqual([{ role: "client", key: "token:client:app:one" }]);
  });

  it("without a client id, a token request counts under its IP, never as a client", async () => {
    expect(await authLimitChecks(form("/oauth2/token", { grant_type: "x" }))).toEqual([
      { role: "client", key: `token:ip:${IP}` },
    ]);
  });

  it("sending a code counts per address (any IP) and per IP; checking one per address", async () => {
    expect(
      await authLimitChecks(
        json("/email-otp/send-verification-otp", {
          email: " Person@Example.com ",
          type: "sign-in",
        }),
      ),
    ).toEqual([
      { role: "codeSendEmail", key: "email:person@example.com" },
      { role: "codeSendIp", key: `ip:${IP}` },
      { role: "ip", key: `ip:${IP}` },
    ]);
    expect(
      await authLimitChecks(json("/sign-in/email-otp", { email: "person@example.com", otp: "1" })),
    ).toEqual([
      { role: "codeCheckEmail", key: "email:person@example.com" },
      { role: "ip", key: `ip:${IP}` },
    ]);
  });

  it("userinfo counts per access token (hashed), registration per IP, Apple's notices not at all", async () => {
    const [check] = await authLimitChecks(
      new Request(`${ORIGIN}/api/auth/oauth2/userinfo`, {
        headers: { authorization: "Bearer secret-token", "cf-connecting-ip": IP },
      }),
    );
    expect(check?.role).toBe("bearer");
    expect(check?.key).toMatch(/^token:[0-9a-f]{64}$/);
    expect(check?.key).not.toContain("secret-token");
    expect(await authLimitChecks(json("/oauth2/register", {}))).toEqual([
      { role: "register", key: `ip:${IP}` },
    ]);
    expect(await authLimitChecks(json("/apple/notifications", { payload: "x" }))).toEqual([]);
  });

  it("everything else from a browser counts only against the loose per-IP bound", async () => {
    expect(
      await authLimitChecks(
        new Request(`${ORIGIN}/api/auth/get-session`, { headers: { "cf-connecting-ip": IP } }),
      ),
    ).toEqual([{ role: "ip", key: `ip:${IP}` }]);
    expect(requestIp(new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }))).toBe(
      "203.0.113.9",
    );
  });
});

/** The counts of a sign-in code sent to `email` from `ip`. */
function sendChecks(email: string, ip: string) {
  return authLimitChecks(
    post("/email-otp/send-verification-otp", JSON.stringify({ email, type: "sign-in" }), {
      "content-type": "application/json",
      "cf-connecting-ip": ip,
    }),
  );
}

describe("refusing", () => {
  it("refuses once any count is over its limit, with that limiter's period", async () => {
    const codeSendEmail = fakeLimiter(3);
    const env: AuthLimiterEnv = {
      AUTH_CODE_SEND_EMAIL_LIMITER: codeSendEmail,
      AUTH_CODE_SEND_IP_LIMITER: fakeLimiter(60),
      AUTH_IP_LIMITER: fakeLimiter(1000),
    };
    const outcomes: Array<number | null> = [];
    for (const ip of ["198.51.100.1", "198.51.100.2", "198.51.100.3", "198.51.100.4"]) {
      outcomes.push(await refusedFor(env, await sendChecks("victim@example.com", ip)));
    }
    // A fourth code to one address within a minute is refused, whatever IP asks.
    expect(outcomes).toEqual([null, null, null, 60]);
    expect(await refusedFor(env, await sendChecks("other@example.com", "198.51.100.4"))).toBeNull();
  });

  it("lets a request through when the env has no limiter (a test env)", async () => {
    expect(await refusedFor({}, [{ role: "ip", key: "ip:x" }])).toBeNull();
  });

  it("answers with Better Auth's own 429", async () => {
    const response = tooManyRequests(60);
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
    expect(response.headers.get("X-Retry-After")).toBe("60");
    expect(await response.json()).toEqual({
      message: "Too many requests. Please try again later.",
    });
  });
});

describe("void.config.ts", () => {
  it("declares exactly the limiters src/lib/auth-rate-limits.ts uses", () => {
    expect(config.cloudflare?.ratelimits).toEqual(Object.values(AUTH_LIMITERS));
  });
});
