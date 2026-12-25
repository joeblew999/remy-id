// The docs for strangers (plans/product.md stage 6): the /docs pages (src/pages/docs/*.md, served by
// @void/md), public/llms.txt and the agent skill (skills/remy-id/SKILL.md).
//
// - Every docs page renders through the built Worker, and the home page and llms.txt link only to
//   pages that exist (Void's createTestApp(); `bun run test` builds first).
// - The facts they state follow the code: what discovery advertises, the notice events, and the
//   lifetimes and rules a library meets at sign-in (the REAL src/auth.ts over Void's local D1,
//   tests/auth-harness.ts). A change to any of these fails here until the docs say it too.
// - Their words: no internal machinery and no pointers into this repository. The docs are English
//   for now (written for developers and operators, not for people signing in, so not in
//   Paraglide; tests/wording.test.ts covers the public screens).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createTestApp } from "void/testing";
import type { TestApp } from "void/testing";
import { z } from "zod";
import { docsTextFiles } from "../cli/docs-text";
import { CODE_MINUTES, REFRESH_REUSE_SECONDS } from "../src/auth";
import { APP_ACCESS_TOKEN_SECONDS } from "../src/lib/app-resource";
import { registerClient } from "../src/lib/clients";
import {
  DiscoveryDocumentSchema,
  INTROSPECTION_AUTH_METHODS,
  JWT_AUTH_ALG_FIELDS,
  TOKEN_ENDPOINT_AUTH_METHODS,
} from "../src/lib/discovery-spec";
import { JWKS_GRACE_DAYS, KEY_PREPUBLISH_HOURS, KEY_ROTATION_DAYS } from "../src/lib/key-spec";
import { AUDIT_RETENTION_DAYS } from "../src/lib/retention";
import { OIDC_SCOPES } from "../src/lib/scopes";
import {
  DELIVERY_RETRY_HOURS,
  SECURITY_EVENT_TYPES,
  SET_JWT_TYP,
  SET_MEDIA_TYPE,
  securityEventUri,
} from "../src/lib/security-event-types";
import { IDP_HINTS } from "../src/lib/sign-in-hints";
import { Browser, Mailbox, authWorld, insertClient, pkce, redeem } from "./auth-harness";
import { rows, setupTestEnv } from "./_env";

const ROOT = join(import.meta.dirname, "..");
const DOCS_DIR = join(ROOT, "src/pages/docs");

/** Every docs page: its file name and the path it is served at. */
const PAGES = readdirSync(DOCS_DIR)
  .filter((name) => name.endsWith(".md"))
  .map((name) => {
    const slug = name.slice(0, -".md".length);
    return { name, path: slug === "index" ? "/docs" : `/docs/${slug}` };
  });

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

function doc(name: string): string {
  return read(`src/pages/docs/${name}`);
}

const ALL_DOCS = PAGES.map((page) => doc(page.name)).join("\n");

const fx = setupTestEnv({ ADMIN_EMAILS: "staff@remy-id.test" });
const mail = new Mailbox();
afterAll(() => mail.dispose());

/** A page's frontmatter `title`. */
function titleOf(source: string): string {
  return /^title: (.+)$/m.exec(source)?.[1]?.trim() ?? "";
}

/** The site paths a markdown or text file links to (`](/…)`), without their #fragment. */
function linkedPaths(source: string): Array<string> {
  return [...source.matchAll(/\]\((\/[^)\s#]*)(?:#[^)\s]*)?\)/g)].map((match) => match[1] ?? "");
}

describe("docs: the pages", () => {
  it("are the pages the docs index and llms.txt list, each with a title and an order", () => {
    expect(PAGES.map((page) => page.path).sort()).toEqual(
      [
        "/docs",
        "/docs/add-sign-in",
        "/docs/native-apps",
        "/docs/notices",
        "/docs/run-your-own",
        "/docs/security",
        "/docs/staff-guide",
        "/docs/try",
      ].sort(),
    );
    for (const page of PAGES) {
      const source = doc(page.name);
      expect(titleOf(source), page.name).not.toBe("");
      expect(source, page.name).toMatch(/^order: \d+$/m);
    }
  });

  it("link only to docs pages that exist", () => {
    const known = new Set(PAGES.map((page) => page.path));
    const broken = PAGES.flatMap((page) =>
      linkedPaths(doc(page.name))
        .filter((path) => path.startsWith("/docs") && !known.has(path))
        .map((path) => `${page.name} → ${path}`),
    );
    expect(broken).toEqual([]);
  });

  it("name no internal machinery and point nowhere into this repository", () => {
    // Developer terms (OpenID Connect, JWT, the Cloudflare products an operator must have on the
    // run-your-own page) are fine; the names of Remy ID's own tools and files are not.
    const internal = /\b(?:Worker|NodeWarden|fnox|oRPC|Void|Sigillo|JWKS|ADMIN_EMAILS)\b/;
    const repoPath = /(?:^|[\s(`])(?:plans|src|cli|tests)\/|AGENTS\.md|\.void\b/;
    const found = PAGES.flatMap((page) =>
      doc(page.name)
        .split("\n")
        .map((line, index) => ({ line, at: `${page.name}:${index + 1}` }))
        .filter(({ line }) => internal.test(line) || repoPath.test(line))
        .map(({ line, at }) => `${at} ${line.trim()}`),
    );
    expect(found).toEqual([]);
  });

  it("follow the Wording rules a machine can check: no exclamation marks outside code", () => {
    const prose = ALL_DOCS.replaceAll(/```[\s\S]*?```/g, "").replaceAll(/`[^`]*`/g, "");
    expect(prose.match(/\w!(?:\s|$)/g) ?? []).toEqual([]);
  });
});

describe("docs: the facts they state", () => {
  it("say the issuer is the address plus /api/auth, prominently", () => {
    expect(doc("add-sign-in.md")).toContain(
      "> [!IMPORTANT]\n> Your issuer is the Remy ID's address followed by `/api/auth`, exactly",
    );
    expect(doc("index.md")).toContain("`https://id.example.com/api/auth`, exactly");
  });

  it("list every notice event with its full URI, and the retry window", () => {
    const notices = doc("notices.md");
    for (const type of SECURITY_EVENT_TYPES) {
      expect(notices, type).toContain(`\`${type}\``);
      expect(notices, type).toContain(securityEventUri(type));
      expect(notices, type).toContain(`case "${type}":`);
    }
    expect(notices).toContain(SET_MEDIA_TYPE);
    expect(notices).toContain(`typ: "${SET_JWT_TYP}"`);
    expect(notices).toContain(`for ${DELIVERY_RETRY_HOURS} hours`);
  });

  it("state the lifetimes and timings the code uses", () => {
    const signIn = doc("add-sign-in.md");
    const security = doc("security.md");
    expect(signIn).toMatch(new RegExp(`\\|\\s*${APP_ACCESS_TOKEN_SECONDS / 60} minutes\\s*\\|`));
    expect(signIn).toContain(`within ${REFRESH_REUSE_SECONDS} seconds`);
    expect(security).toContain(`work for ${CODE_MINUTES} minutes and allow 3 tries`);
    expect(security).toContain(`**${KEY_PREPUBLISH_HOURS} hours**`);
    expect(security).toContain(`every **${KEY_ROTATION_DAYS} days**`);
    expect(security).toContain(`for **${JWKS_GRACE_DAYS} days**`);
    expect(security).toContain(`kept for ${AUDIT_RETENTION_DAYS} days`);
    expect(doc("staff-guide.md")).toContain(`older than ${AUDIT_RETENTION_DAYS} days`);
  });

  it("name every sign-in hint and OIDC scope", () => {
    const signIn = doc("add-sign-in.md");
    for (const hint of IDP_HINTS) {
      expect(signIn, hint).toContain(`\`idp_hint=${hint}\``);
    }
    for (const scope of OIDC_SCOPES) {
      expect(signIn, scope).toContain(`| \`${scope}\``);
    }
  });
});

describe("docs: the sign-in they describe", () => {
  const TokensSchema = z.object({
    access_token: z.string(),
    refresh_token: z.string(),
    id_token: z.string(),
    expires_in: z.number(),
  });

  it("gives what the token table says: a 1-hour access token, a 10-hour ID token without email or name, a 30-day refresh token", async () => {
    const w = await authWorld(fx, "staff@remy-id.test");
    const app = await insertClient(w.db, "docs-app");
    const browser = new Browser(w, mail);
    expect((await browser.signIn("reader@remy-id.test")).status).toBe(200);
    const p = pkce();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: app.clientId,
      redirect_uri: app.redirectUri,
      scope: OIDC_SCOPES.join(" "),
      state: "docs",
      code_challenge: p.challenge,
      code_challenge_method: "S256",
    });
    const authorized = await browser.send(`/oauth2/authorize?${query.toString()}`);
    const code = new URL(authorized.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const issued = await redeem(w, app, code, p);
    expect(issued.status).toBe(200);
    const tokens = TokensSchema.parse(await issued.json());
    expect(tokens.expires_in).toBe(60 * 60);
    const idToken = decodeJwt(tokens.id_token);
    expect(Number(idToken.exp) - Number(idToken.iat)).toBe(10 * 60 * 60);
    expect(idToken).not.toHaveProperty("email");
    expect(idToken).not.toHaveProperty("name");
    // docs-app is not first party, so it never learns who is on staff (tests/staff-claim.test.ts).
    expect(idToken).not.toHaveProperty("staff");
    const [refresh] = z
      .array(z.object({ createdAt: z.number(), expiresAt: z.number() }))
      .parse(await rows(w.db, "SELECT createdAt, expiresAt FROM oauthRefreshToken"));
    expect(refresh && refresh.expiresAt - refresh.createdAt).toBe(30 * 24 * 60 * 60 * 1000);

    // "Using a code a second time also revokes the tokens it gave."
    expect((await redeem(w, app, code, p)).status).toBe(400);
    expect(await rows(w.db, "SELECT id FROM oauthRefreshToken")).toEqual([]);
  });

  it("refuses the client secret in the body for a web client registered as Remy ID registers them", async () => {
    const w = await authWorld(fx, "staff@remy-id.test");
    const registered = await registerClient(
      {
        name: "Docs web app",
        applicationType: "web",
        redirectUris: ["https://docs-app.example/callback"],
        rotate: false,
      },
      "staff@remy-id.test",
      { ip: null, country: null, userAgent: null },
      { local: true },
    );
    const res = await w.handle(
      new Request(`${w.base}/api/auth/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: "unused",
          redirect_uri: "https://docs-app.example/callback",
          client_id: registered.clientId,
          client_secret: registered.clientSecret ?? "",
          code_verifier: pkce().verifier,
        }),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "invalid_client",
      error_description: "client registered for client_secret_basic cannot use client_secret_post",
    });
  });
});

describe("docs: llms.txt and the agent skill", () => {
  const llms = read("public/llms.txt");
  const skill = read("skills/remy-id/SKILL.md");

  it("llms.txt follows the llms.txt shape and links to every docs page's markdown and llms-full.txt", () => {
    expect(llms.startsWith("# Remy ID\n\n> ")).toBe(true);
    expect(new Set(linkedPaths(llms))).toEqual(
      new Set([...PAGES.map((page) => `${page.path}.md`), "/llms-full.txt"]),
    );
    expect(llms).toContain("`<origin>/api/auth`, exactly");
  });

  it("llms.txt names every notice event", () => {
    for (const type of SECURITY_EVENT_TYPES) {
      expect(llms, type).toContain(type);
    }
  });

  it("the skill has a name and description, and the facts an agent must not get wrong", () => {
    expect(skill).toMatch(/^---\nname: remy-id\ndescription: .+\n---\n/);
    expect(skill).toContain("`<origin>/api/auth`, exactly");
    expect(skill).toContain("client_secret_basic");
    expect(skill).toContain('typ: "at+jwt"');
    for (const type of SECURITY_EVENT_TYPES) {
      expect(skill, type).toContain(type);
    }
  });
});

describe("docs: as text (/docs/<page>.md and llms-full.txt, made at build time)", () => {
  const files = docsTextFiles(DOCS_DIR);
  const byName = new Map(files.map((file) => [file.fileName, file.source]));

  it("are one markdown file per page, at its address plus .md, and llms-full.txt", () => {
    expect([...byName.keys()].sort()).toEqual(
      [...PAGES.map((page) => `${page.path.slice(1)}.md`), "llms-full.txt"].sort(),
    );
  });

  it("carry each page's words without what only the site uses: frontmatter, scripts, island tags", () => {
    for (const page of PAGES) {
      const text = byName.get(`${page.path.slice(1)}.md`) ?? "";
      expect(text.startsWith(`# ${titleOf(doc(page.name))}\n`), page.name).toBe(true);
      expect(text, page.name).not.toMatch(/^---\ntitle:/m);
      expect(text, page.name).not.toContain("<script");
      expect(text, page.name).not.toMatch(/^<[A-Z]\w*\s*\/>/m);
    }
    // The try page's island is gone from its text; its explanation stays.
    expect(byName.get("docs/try.md")).not.toContain("DocsTry");
    expect(byName.get("docs/try.md")).toContain("## What happens");
  });

  it("put every page in llms-full.txt, in the docs list's order", () => {
    const full = byName.get("llms-full.txt") ?? "";
    expect(full.startsWith("# Remy ID documentation, in full\n")).toBe(true);
    const order = (path: string) =>
      Number(/^order: (\d+)$/m.exec(doc(PAGES.find((p) => p.path === path)?.name ?? ""))?.[1]);
    const paths = [...full.matchAll(/^Page: (\S+)$/gm)].map((match) => match[1] ?? "");
    expect(new Set(paths)).toEqual(new Set(PAGES.map((page) => page.path)));
    expect(paths.map(order)).toEqual(paths.map(order).sort((a, b) => a - b));
    for (const page of PAGES) {
      expect(full, page.path).toContain(byName.get(`${page.path.slice(1)}.md`)?.trim() ?? "?");
    }
  });
});

describe("docs: over HTTP", () => {
  let app: TestApp;
  /** Where the Worker thinks it runs (tests/http.test.ts explains why not `app.url`). */
  const ORIGIN = "https://remy-id.test";

  beforeAll(async () => {
    app = await createTestApp({
      vars: { BETTER_AUTH_SECRET: "remy-id-docs-test-secret-0123456789abcdefghijklmn" },
    });
  });

  afterAll(async () => {
    await app?.dispose();
  });

  async function get(path: string): Promise<Response> {
    return app.fetch(`${ORIGIN}${path}`, { redirect: "manual" });
  }

  for (const page of PAGES) {
    it(`${page.path} renders with its title and the docs list`, async () => {
      const res = await get(page.path);
      expect(res.status, page.path).toBe(200);
      const html = await res.text();
      expect(html).toContain(`<title>${titleOf(doc(page.name))} · Remy ID</title>`);
      expect(html).toContain('class="void-md');
      for (const other of PAGES) {
        expect(html, `${page.path} lists ${other.path}`).toContain(`href="${other.path}"`);
      }
    });
  }

  it("the home page links to the docs", async () => {
    const res = await get("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('href="/docs"');
  });

  it("serves llms.txt, and every page it links to answers", async () => {
    const res = await get("/llms.txt");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toMatch(/^text\/plain/);
    const body = await res.text();
    for (const path of linkedPaths(body)) {
      expect((await get(path)).status, path).toBe(200);
    }
  });

  it("serves each page's markdown and llms-full.txt as built, as text", async () => {
    for (const file of docsTextFiles(DOCS_DIR)) {
      const res = await get(`/${file.fileName}`);
      expect(res.status, file.fileName).toBe(200);
      expect(res.headers.get("content-type") ?? "", file.fileName).toMatch(/^text\//);
      expect(await res.text(), file.fileName).toBe(file.source);
    }
  });

  it("/docs/try loads its sign-in island", async () => {
    const res = await get("/docs/try");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<h1");
    // Void's island marker for the component, and the script that hydrates it on load.
    expect(html).toMatch(/island="[^"]*\/DocsTry"/);
    expect(html).toMatch(/<script type="module" src="\/assets\/islands-client-[\w-]+\.js"/);
  });

  it("matches what discovery advertises: the issuer, EdDSA only, S256 only, the scopes and claims", async () => {
    const res = await get("/.well-known/openid-configuration");
    expect(res.status).toBe(200);
    const discovery = z
      .object({
        issuer: z.string(),
        scopes_supported: z.array(z.string()),
        claims_supported: z.array(z.string()),
        id_token_signing_alg_values_supported: z.array(z.string()),
        code_challenge_methods_supported: z.array(z.string()),
        grant_types_supported: z.array(z.string()),
        response_types_supported: z.array(z.string()),
        end_session_endpoint: z.string(),
      })
      .parse(await res.json());
    const signIn = doc("add-sign-in.md");
    expect(discovery.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(discovery.id_token_signing_alg_values_supported).toEqual(["EdDSA"]);
    expect(discovery.code_challenge_methods_supported).toEqual(["S256"]);
    expect(discovery.response_types_supported).toEqual(["code"]);
    expect(discovery.end_session_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/end-session`);
    expect(discovery.grant_types_supported).toContain(
      "urn:ietf:params:oauth:grant-type:token-exchange",
    );
    for (const scope of discovery.scopes_supported) {
      expect(signIn, scope).toContain(`\`${scope}\``);
    }
    // nbf is a standard JWT claim Remy ID's tokens don't set; every other advertised claim is described.
    for (const claim of discovery.claims_supported.filter((name) => name !== "nbf")) {
      expect(signIn, claim).toContain(`\`${claim}\``);
    }
  });

  it("advertises only what an app can be registered for, the same at every discovery address", async () => {
    const paths = [
      "/.well-known/openid-configuration",
      "/api/auth/.well-known/openid-configuration",
      "/.well-known/oauth-authorization-server",
      "/api/auth/.well-known/oauth-authorization-server",
    ];
    const docs = new Map<string, z.infer<typeof DiscoveryDocumentSchema>>();
    for (const path of paths) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      docs.set(path, DiscoveryDocumentSchema.parse(await res.json()));
    }
    const signIn = doc("add-sign-in.md");
    for (const [path, found] of docs) {
      expect(found.token_endpoint_auth_methods_supported, path).toEqual([
        ...TOKEN_ENDPOINT_AUTH_METHODS,
      ]);
      expect(found.introspection_endpoint_auth_methods_supported, path).toEqual([
        ...INTROSPECTION_AUTH_METHODS,
      ]);
      expect(found.revocation_endpoint_auth_methods_supported, path).toEqual([
        ...TOKEN_ENDPOINT_AUTH_METHODS,
      ]);
      for (const field of JWT_AUTH_ALG_FIELDS) {
        expect(found, `${path} ${field}`).not.toHaveProperty(field);
      }
      expect(JSON.stringify(found), path).not.toContain("private_key_jwt");
      expect(JSON.stringify(found), path).not.toContain("client_secret_post");
      if ("backchannel_logout_supported" in found) {
        expect(found.backchannel_logout_supported, path).toBe(false);
        expect(found.backchannel_logout_session_supported, path).toBe(false);
      }
    }
    // The two OpenID Connect addresses serve one document, and so do the two RFC 8414 ones.
    expect(docs.get(paths[0])).toEqual(docs.get(paths[1]));
    expect(docs.get(paths[2])).toEqual(docs.get(paths[3]));
    // The docs say the same: the methods apps may use, and no back-channel logout.
    for (const method of TOKEN_ENDPOINT_AUTH_METHODS) {
      expect(signIn, method).toContain(`\`${method}\``);
    }
    expect(signIn).toContain("back-channel logout");
  });
});
