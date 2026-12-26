// Registration credentials (plans/product.md stage 7, src/lib/registration-credentials.ts): staff
// issue one for a client id through the contract, an app's setup script sends it on
// POST /api/clients instead of an HMAC of BETTER_AUTH_SECRET, and it registers or updates that
// client only. Revoked, it fails at once. The old HMAC still works. Every step leaves its audit row.
// Void's local D1 (tests/_env.ts); the REST face is called as its route file calls it.
import { call } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { router } from "../server/app/router";
import { serveRest } from "../server/app/rest-face";
import {
  AUDIT_ACTIONS,
  MCP_CONNECTOR_CLIENT_ID,
  registrationActor,
} from "../server/lib/admin/admin-catalog";
import {
  REGISTRATION_TOKEN_PREFIX,
  hashRegistrationToken,
} from "../server/lib/admin/registration-credentials";
import { asSignedCli } from "./_callers";
import { TEST_SECRET, row, rows, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const ORIGIN = "http://localhost";
const WEB = { redirectUris: ["https://notes.example.test/callback"] };

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });

const BodySchema = z.record(z.string(), z.json());

const AuditRow = z.object({
  action: z.string(),
  actorEmail: z.string().nullable(),
  target: z.string().nullable(),
  status: z.string(),
  code: z.string().nullable(),
  procedure: z.string().nullable(),
});

async function audit(): Promise<Array<z.infer<typeof AuditRow>>> {
  return z
    .array(AuditRow)
    .parse(
      await rows(
        fx.db,
        "SELECT action, actorEmail, target, status, code, procedure FROM audit_log ORDER BY rowid",
      ),
    );
}

function issue(clientId: string, label?: string) {
  return call(
    router.clients.credentials.issue,
    { clientId, label },
    { context: asSignedCli(fx.env) },
  );
}

function revoke(credentialId: string) {
  return call(
    router.clients.credentials.revoke,
    { credentialId },
    { context: asSignedCli(fx.env) },
  );
}

async function post(
  body: unknown,
  headers: Record<string, string>,
): Promise<{ status: number; body: z.infer<typeof BodySchema> }> {
  const request = new Request(`${ORIGIN}/api/clients`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const response = await fx.run(() => serveRest("/api/clients", request, fx.env));
  return {
    status: response.status,
    body: BodySchema.parse(await response.json()),
  };
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** What `bun run register:client` sends without a registration credential: the legacy HMAC. */
async function hmac(body: unknown): Promise<Record<string, string>> {
  const ts = String(Date.now());
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(TEST_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${ts}.${JSON.stringify(body)}`),
  );
  return { "x-remy-admin-ts": ts, "x-remy-admin-sig": toBase64Url(new Uint8Array(signed)) };
}

describe("registration credentials", () => {
  it("are issued for one client id, stored only as a hash, and audited", async () => {
    const { credential, token } = await issue("notes", "Notes setup script");
    expect(token.startsWith(REGISTRATION_TOKEN_PREFIX)).toBe(true);
    expect(credential).toMatchObject({
      clientId: "notes",
      label: "Notes setup script",
      createdBy: ADMIN,
      status: "active",
      lastUsedAt: null,
    });
    const stored = await row<{ tokenHash: string }>(
      fx.db,
      "SELECT tokenHash FROM registration_credential WHERE id = ?",
      credential.id,
    );
    expect(stored?.tokenHash).toBe(await hashRegistrationToken(token));
    expect(
      JSON.stringify(await rows(fx.db, "SELECT * FROM registration_credential")),
    ).not.toContain(token);
    expect(await audit()).toEqual([
      {
        action: AUDIT_ACTIONS.credentialIssued,
        actorEmail: ADMIN,
        target: "notes",
        status: "success",
        code: null,
        procedure: "clients.credentials.issue",
      },
    ]);
    const listed = await call(
      router.clients.credentials.list,
      { clientId: "notes" },
      { context: asSignedCli(fx.env) },
    );
    expect(listed.items.map((item) => item.id)).toEqual([credential.id]);
    expect(JSON.stringify(listed)).not.toContain(token);
  });

  it("register their own client, and only their own", async () => {
    const { credential, token } = await issue("notes");
    const actor = registrationActor(credential.id);

    // The client id may be left out: it is the credential's.
    const created = await post({ name: "Notes", ...WEB }, bearer(token));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ client_id: "notes" });
    expect(typeof created.body.client_secret).toBe("string");

    // Again: it re-syncs the same client, and may rotate its secret.
    const again = await post({ clientId: "notes", name: "Notes", ...WEB }, bearer(token));
    expect(again).toMatchObject({
      status: 200,
      body: { client_id: "notes", already_exists: true },
    });
    const rotated = await post(
      { clientId: "notes", name: "Notes", ...WEB, rotate: true },
      bearer(token),
    );
    expect(rotated).toMatchObject({ status: 200, body: { client_id: "notes", rotated: true } });

    // Another client id: refused, and nothing is written for it.
    const other = await post({ clientId: "billing", name: "Billing", ...WEB }, bearer(token));
    expect(other).toEqual({
      status: 403,
      body: { error: "This registration credential is for notes only." },
    });
    expect(
      await row(fx.db, "SELECT clientId FROM oauthClient WHERE clientId = 'billing'"),
    ).toBeNull();

    const rowsAfter = (await audit()).filter((r) => r.actorEmail === actor);
    expect(rowsAfter.map((r) => [r.target, r.status, r.code, r.procedure])).toEqual([
      ["notes", "success", null, "clients.register"],
      ["notes", "success", null, "clients.register"],
      ["notes", "success", null, "clients.register"],
      ["billing", "failed", "FORBIDDEN", "clients.register"],
    ]);
    const used = await row<{ lastUsedAt: number | null }>(
      fx.db,
      "SELECT lastUsedAt FROM registration_credential WHERE id = ?",
      credential.id,
    );
    expect(used?.lastUsedAt).toBeGreaterThan(0);
  });

  it("can't change what only staff set: access, consent, test sign-in, first party, scopes", async () => {
    const { token } = await issue("notes");
    for (const extra of [
      { staffOnly: true },
      { skipConsent: false },
      { testSignIn: true },
      { firstParty: true },
      { scopes: ["openid", "clients:read"] },
      { applicationType: "service", redirectUris: [] },
    ]) {
      const refused = await post(
        { clientId: "notes", name: "Notes", ...WEB, ...extra },
        bearer(token),
      );
      expect(refused.status, JSON.stringify(extra)).toBe(403);
    }
    // The same values staff would get by default are fine to send.
    const ok = await post(
      { clientId: "notes", name: "Notes", ...WEB, staffOnly: false, firstParty: false },
      bearer(token),
    );
    expect(ok.status).toBe(201);
    const policy = await row<{ firstParty: number }>(
      fx.db,
      "SELECT firstParty FROM client_policy WHERE clientId = 'notes'",
    );
    expect(policy?.firstParty ?? 0).toBe(0);
  });

  it("stop working the moment they are revoked", async () => {
    const { credential, token } = await issue("notes");
    expect((await post({ name: "Notes", ...WEB }, bearer(token))).status).toBe(201);
    const revoked = await revoke(credential.id);
    expect(revoked).toMatchObject({ id: credential.id, status: "revoked", revokedBy: ADMIN });
    const refused = await post({ name: "Notes", ...WEB }, bearer(token));
    expect(refused.status).toBe(401);
    expect(refused.body).toMatchObject({ error: "Invalid registration credential" });
    await expect(revoke(credential.id)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const revokedRow = (await audit()).find((r) => r.action === AUDIT_ACTIONS.credentialRevoked);
    expect(revokedRow).toMatchObject({
      actorEmail: ADMIN,
      target: credential.id,
      status: "success",
      procedure: "clients.credentials.revoke",
    });
  });

  it("refuse a token nobody issued, without touching anything", async () => {
    const unknown = await post(
      { name: "Notes", ...WEB },
      bearer(`${REGISTRATION_TOKEN_PREFIX}nope`),
    );
    expect(unknown.status).toBe(401);
    const otherKind = await post({ name: "Notes", ...WEB }, bearer("eyJhbGciOi.not.ours"));
    expect(otherKind.status).toBe(401);
    expect(await audit()).toEqual([]);
  });

  it("reach nothing but clients.register through the contract", async () => {
    const { credential } = await issue("notes");
    const context = {
      credential: { kind: "registration" as const, credentialId: credential.id, clientId: "notes" },
      env: fx.env,
    };
    await expect(
      call(router.clients.update, { clientId: "notes", staffOnly: true }, { context }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      call(router.clients.credentials.issue, { clientId: "notes" }, { context }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call(router.clients.list, {}, { context })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    // Refused before the audit door: only the issue row is there.
    expect((await audit()).map((r) => r.action)).toEqual([AUDIT_ACTIONS.credentialIssued]);
  });

  it("can't be issued for the MCP connector's client or a malformed client id", async () => {
    await expect(issue(MCP_CONNECTOR_CLIENT_ID)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(issue("not a client id")).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("are revoked with their client when staff delete it", async () => {
    const { credential, token } = await issue("notes");
    expect((await post({ name: "Notes", ...WEB }, bearer(token))).status).toBe(201);
    const cli = { context: asSignedCli(fx.env) };
    await call(router.clients.update, { clientId: "notes", disabled: true }, cli);
    await call(router.clients.delete, { clientId: "notes" }, cli);
    const after = await row<{ revokedAt: number | null; revokedBy: string | null }>(
      fx.db,
      "SELECT revokedAt, revokedBy FROM registration_credential WHERE id = ?",
      credential.id,
    );
    expect(after?.revokedAt).toBeGreaterThan(0);
    expect(after?.revokedBy).toBe(ADMIN);
    expect((await post({ name: "Notes", ...WEB }, bearer(token))).status).toBe(401);
  });
});

describe("the legacy HMAC", () => {
  it("still registers any client, as clients:write", async () => {
    const body = { clientId: "old-app", name: "Old app", ...WEB };
    const created = await post(body, await hmac(body));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ client_id: "old-app" });
    expect((await audit()).at(-1)).toMatchObject({
      actorEmail: "cli/hmac",
      target: "old-app",
      status: "success",
    });
  });
});
