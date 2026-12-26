// `bun run fake:providers`: a fake Apple and a fake Google on 127.0.0.1 for a LOCAL Remy ID, so the
// token-exchange grant (native Sign in with Apple, plans/mobile-sign-in.md) runs end to end on a
// laptop with no Apple account. The fakes are the tests' own (tests/_fake-apple.ts,
// tests/_fake-google.ts).
//
//   bun run fake:providers                       # local Remy ID at http://localhost:5174
//   bun run fake:providers -- --url http://localhost:5173 --port 5176
//
// It registers itself in the LOCAL D1 (runtime_setting `dev.fake_providers`, through the dev
// server's Local Explorer): the URL and the fake Apple team's throwaway key. A local Remy ID
// then sends its Apple and Google calls here (src/lib/dev-providers.ts); a deployed one ignores the
// row, and setup.status warns if one is ever there. Ctrl+C removes the row.
//
// Control endpoints (what the phone's sheet would do):
//   POST /control/apple-code   {"bundleId", "nonceHash", "sub"?, "email"?}  → {"code"}
//   POST /control/google-token {"aud", "azp", "nonceHash", "email"?}         → {"idToken"}
// `bun run client:prove` and `bun run prove:exchange` start the same fakes in-process.
//
// Web sign-in too (src/lib/dev-social.ts): a local Remy ID sends "Continue with Google/Apple" and
// /account's "Connect" to /web/<provider>/authorize here, which signs in as the next web identity
// at once and redirects back with a code; the code exchange then runs against the fakes' token
// endpoints. Pick who signs in next (otherwise a default person per provider):
//   POST /control/web-identity {"provider": "google"|"apple", "sub", "email", "isPrivateEmail"?}
import { z } from "zod";
import { DEV_PROVIDERS_KEY } from "../../src/lib/auth/dev-providers-spec";
import type { DevProviders } from "../../src/lib/auth/dev-providers-spec";
import { FAKE_APPLE_ORIGIN, createFakeApple } from "../../tests/_fake-apple";
import type { FakeApple } from "../../tests/_fake-apple";
import { FAKE_GOOGLE_TOKEN_URL, createFakeGoogle } from "../../tests/_fake-google";
import type { FakeGoogle } from "../../tests/_fake-google";

const GOOGLE_ORIGIN = "https://www.googleapis.com";
/** The fake team's Services ID (web sign-in, src/lib/dev-social.ts). */
const FAKE_SERVICES_ID = "net.ubuntusoftware.remy-id.fake";

const WebIdentitySchema = z.object({
  provider: z.enum(["google", "apple"]),
  sub: z.string().min(1),
  email: z.string().min(3),
  isPrivateEmail: z.boolean().optional(),
});
type WebIdentity = z.infer<typeof WebIdentitySchema>;

/** Who signs in at the fake's web authorize page when nobody was picked. */
const DEFAULT_WEB_IDENTITY: Record<WebIdentity["provider"], WebIdentity> = {
  google: { provider: "google", sub: "108000000000000000001", email: "proof@gmail.test" },
  apple: {
    provider: "apple",
    sub: "001234.fakeproviders0web.0001",
    email: "proof-web@privaterelay.appleid.com",
    isPrivateEmail: true,
  },
};

export interface RunningFakes {
  url: string;
  apple: FakeApple;
  google: FakeGoogle;
  /** An Apple authorization code for `bundleId`, bound to `nonceHash`, as the sheet returns it. */
  appleCode: (input: {
    bundleId: string;
    nonceHash: string;
    sub?: string;
    email?: string;
  }) => string;
  stop: () => Promise<void>;
}

function isLocal(origin: string): boolean {
  const host = new URL(origin).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

const DbListSchema = z.object({
  result: z.array(z.object({ name: z.string(), uuid: z.string() })),
});
const OutcomeSchema = z.object({
  success: z.boolean().optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

/** Runs SQL on the local D1 through the dev server's Local Explorer (local only). */
async function localSql(origin: string, sql: string): Promise<void> {
  const explorer = `${origin}/cdn-cgi/local/explorer/api`;
  const list = DbListSchema.parse(await (await fetch(`${explorer}/d1/database`)).json());
  const db = list.result.find((entry) => entry.name === "DB");
  if (!db) {
    throw new Error("No local D1 binding named DB.");
  }
  const res = await fetch(`${explorer}/d1/database/${db.uuid}/raw`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql }),
  });
  const outcome = OutcomeSchema.parse(await res.json());
  if (!res.ok || outcome.success === false) {
    throw new Error(
      `Local D1: ${(outcome.errors ?? []).map((e) => e.message).join("; ") || res.status}`,
    );
  }
}

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

const AppleCodeSchema = z.object({
  bundleId: z.string(),
  nonceHash: z.string(),
  sub: z.string().optional(),
  email: z.string().optional(),
});
const GoogleTokenSchema = z.object({
  aud: z.string(),
  azp: z.string(),
  nonceHash: z.string(),
  email: z.string().optional(),
});

export async function startFakeProviders(opts: {
  origin: string;
  port?: number;
}): Promise<RunningFakes> {
  if (!isLocal(opts.origin)) {
    throw new Error(`Refusing ${opts.origin}: the fake providers are for a local Remy ID only.`);
  }
  const apple = await createFakeApple({
    servicesId: FAKE_SERVICES_ID,
    returnUrls: [`${opts.origin}/api/auth/callback/apple`],
  });
  const google = await createFakeGoogle();
  const nextWebIdentity: Partial<Record<WebIdentity["provider"], WebIdentity>> = {};
  /** The provider's sign-in page, answered at once: back to redirect_uri with a code. */
  const webAuthorize = (provider: WebIdentity["provider"], url: URL): Response => {
    const clientId = url.searchParams.get("client_id") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const state = url.searchParams.get("state") ?? "";
    if (!redirectUri.startsWith(`${opts.origin}/api/auth/callback/${provider}`)) {
      return Response.json(
        { error: "invalid_request", redirect_uri: redirectUri },
        { status: 400 },
      );
    }
    const who = nextWebIdentity[provider] ?? DEFAULT_WEB_IDENTITY[provider];
    delete nextWebIdentity[provider];
    const code =
      provider === "google"
        ? google.issueCode({ clientId, redirectUri, sub: who.sub, email: who.email })
        : apple.issueCode({
            clientId,
            redirectUri,
            sub: who.sub,
            email: who.email,
            isPrivateEmail: who.isPrivateEmail ?? false,
          });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", state);
    return Response.redirect(back.toString(), 302);
  };
  const appleCode: RunningFakes["appleCode"] = ({ bundleId, nonceHash, sub, email }) => {
    apple.now = Date.now();
    if (!apple.clients.has(bundleId)) {
      apple.registerClient({ clientId: bundleId, kind: "app" });
    }
    return apple.issueCode({
      clientId: bundleId,
      redirectUri: "",
      sub: sub ?? "001234.fakeproviders0local.0001",
      email: email ?? "proof@privaterelay.appleid.com",
      isPrivateEmail: true,
      nonce: nonceHash,
    });
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? 0,
    async fetch(req) {
      const url = new URL(req.url);
      apple.now = Date.now();
      google.now = Date.now();
      const body = req.method === "GET" ? undefined : await req.text();
      if (url.pathname.startsWith("/apple/")) {
        return apple.fetch(`${FAKE_APPLE_ORIGIN}${url.pathname.slice(6)}${url.search}`, {
          method: req.method,
          headers: req.headers,
          body,
        });
      }
      if (url.pathname.startsWith("/google/")) {
        return google.fetch(`${GOOGLE_ORIGIN}${url.pathname.slice(7)}${url.search}`);
      }
      if (url.pathname === "/google-oauth/token" && req.method === "POST") {
        return google.fetch(FAKE_GOOGLE_TOKEN_URL, { method: "POST", body });
      }
      if (url.pathname === "/web/google/authorize" || url.pathname === "/web/apple/authorize") {
        return webAuthorize(url.pathname === "/web/google/authorize" ? "google" : "apple", url);
      }
      if (url.pathname === "/control/web-identity" && req.method === "POST") {
        const input = WebIdentitySchema.safeParse(JSON.parse(body ?? "null"));
        if (!input.success) {
          return Response.json({ error: input.error.message }, { status: 400 });
        }
        nextWebIdentity[input.data.provider] = input.data;
        return Response.json({ ok: true });
      }
      if (url.pathname === "/control/apple-code" && req.method === "POST") {
        const input = AppleCodeSchema.safeParse(JSON.parse(body ?? "null"));
        return input.success
          ? Response.json({ code: appleCode(input.data) })
          : Response.json({ error: input.error.message }, { status: 400 });
      }
      if (url.pathname === "/control/google-token" && req.method === "POST") {
        const input = GoogleTokenSchema.safeParse(JSON.parse(body ?? "null"));
        return input.success
          ? Response.json({
              idToken: await google.idToken({
                aud: input.data.aud,
                azp: input.data.azp,
                email: input.data.email,
                nonce: input.data.nonceHash,
              }),
            })
          : Response.json({ error: input.error.message }, { status: 400 });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const row: DevProviders = { url, apple: apple.settings() };
  await localSql(
    opts.origin,
    `INSERT OR REPLACE INTO runtime_setting (key, value, updatedAt, updatedBy) VALUES (${quote(DEV_PROVIDERS_KEY)}, ${quote(JSON.stringify(row))}, ${Date.now()}, 'fake-providers')`,
  );
  return {
    url,
    apple,
    google,
    appleCode,
    async stop() {
      await localSql(
        opts.origin,
        `DELETE FROM runtime_setting WHERE key = ${quote(DEV_PROVIDERS_KEY)}`,
      ).catch(() => undefined);
      await server.stop(true);
    },
  };
}

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

if (import.meta.main) {
  const origin = (arg("url") ?? "http://localhost:5174").replace(/\/$/, "");
  const fakes = await startFakeProviders({ origin, port: Number(arg("port") ?? 5176) });
  process.stdout.write(
    `ok   fake Apple and Google at ${fakes.url}, registered with ${origin} (local D1)\n` +
      `     Apple code: curl -s -X POST ${fakes.url}/control/apple-code -d '{"bundleId":"…","nonceHash":"…"}'\n` +
      "     Web sign-in: Google/Apple buttons and /account's Connect sign in at once as the next web identity:\n" +
      `       curl -s -X POST ${fakes.url}/control/web-identity -d '{"provider":"google","sub":"…","email":"…"}'\n` +
      "     Ctrl+C stops them and removes the registration.\n",
  );
  const stop = () => {
    void fakes.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
