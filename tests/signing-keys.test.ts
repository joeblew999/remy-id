// Signing keys (plans/metrics-and-keys.md): the key job's plan (server/lib/key-schedule.ts), the job
// itself (server/lib/keys.ts rotateSigningKeys, src/crons/signing-keys.ts) and keys.revoke, through the
// REAL src/auth.ts jwt plugin (tests/auth-harness.ts) over Void's local D1: the next key is in
// /api/auth/jwks before it signs, the plugin switches to it at its start without anyone writing,
// and a revoked key leaves JWKS at once with a new key signing.
import { call } from "@orpc/server";
import { decodeProtectedHeader } from "jose";
import type { JSONWebKeySet } from "jose";
import { describe, expect, it } from "vite-plus/test";
import { router } from "../server/app/router";
import { isEmptyPlan, planKeyRotation } from "../server/lib/auth/key-schedule";
import type { KeyTimes } from "../server/lib/auth/key-schedule";
import { KEY_TIMINGS } from "../server/lib/auth/key-spec";
import { listKeys, rotateSigningKeys } from "../server/lib/auth/keys";
import { authWorld } from "./auth-harness";
import type { AuthWorld } from "./auth-harness";
import { asSignedCli } from "./_callers";
import { exec, rows, setupTestEnv } from "./_env";

const ADMIN = "admin@remy-id.test";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T = KEY_TIMINGS;
const NOW = Date.UTC(2027, 0, 1);

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });

function key(id: string, createdAt: number, expiresAt: number | null = null): KeyTimes {
  return { id, createdAt, expiresAt };
}

describe("the key job's plan", () => {
  it("mints a key that signs at once when there is none", () => {
    expect(planKeyRotation([], NOW, T)).toEqual({
      mint: { signsFrom: NOW },
      reschedule: null,
      retire: [],
      prune: [],
    });
  });

  it("does nothing while the signing key is young", () => {
    expect(isEmptyPlan(planKeyRotation([key("a", NOW - 10 * DAY)], NOW, T))).toBe(true);
  });

  it("puts the next key in JWKS KEY_PREPUBLISH_HOURS before it signs", () => {
    // Due in 47 hours: the next key starts no sooner than 48 hours from now.
    const a = key("a", NOW - T.rotationMs + 47 * HOUR);
    expect(planKeyRotation([a], NOW, T).mint).toEqual({ signsFrom: NOW + T.prepublishMs });
    // Due in 3 days: nothing yet.
    expect(planKeyRotation([key("a", NOW - T.rotationMs + 3 * DAY)], NOW, T).mint).toBeNull();
  });

  it("waits while the next key is published, then expires the old key when the new one started", () => {
    const a = key("a", NOW - T.rotationMs);
    const b = key("b", NOW + HOUR);
    expect(isEmptyPlan(planKeyRotation([a, b], NOW, T))).toBe(true);
    const later = NOW + 2 * HOUR;
    expect(planKeyRotation([a, b], later, T)).toEqual({
      mint: null,
      reschedule: null,
      retire: [{ id: "a", expiresAt: NOW + HOUR }],
      prune: [],
    });
  });

  it("deletes keys past their grace, never-used keys and a second waiting key", () => {
    const signer = key("s", NOW - DAY);
    const old = key("old", NOW - 200 * DAY, NOW - T.graceMs - 1);
    const recent = key("recent", NOW - 100 * DAY, NOW - DAY);
    const unused = key("unused", NOW - 2 * DAY, NOW - 2 * DAY);
    const next = key("next", NOW + DAY);
    const twin = key("twin", NOW + 2 * DAY);
    const plan = planKeyRotation([signer, old, recent, unused, next, twin], NOW, T);
    expect([...plan.prune].sort()).toEqual(["old", "twin", "unused"]);
    expect(plan.mint).toBeNull();
  });

  it("starts the successor of a key retired by hand when it expires", () => {
    const retiring = key("r", NOW - DAY, NOW + 25 * HOUR);
    expect(planKeyRotation([retiring], NOW, T).mint).toEqual({ signsFrom: NOW + 25 * HOUR });
    // A waiting key that would start after the signer is gone moves up to the signer's expiry.
    const late = key("late", NOW + 40 * HOUR);
    expect(planKeyRotation([retiring, late], NOW, T).reschedule).toEqual({
      id: "late",
      signsFrom: NOW + 25 * HOUR,
    });
  });

  it("with no key signing, starts the waiting key now instead of minting", () => {
    const expired = key("x", NOW - 10 * DAY, NOW - HOUR);
    const next = key("n", NOW + DAY);
    expect(planKeyRotation([expired, next], NOW, T)).toMatchObject({
      mint: null,
      reschedule: { id: "n", signsFrom: NOW },
    });
  });
});

async function jwksKids(w: AuthWorld): Promise<Array<string>> {
  const res = await w.handle(new Request(`${w.base}/api/auth/jwks`));
  const body: JSONWebKeySet = await res.json();
  return body.keys.flatMap((k) => (k.kid ? [k.kid] : []));
}

/** The jwt plugin's server-only signJWT (the harness types `auth` without its plugins). */
type SignJwt = (input: {
  body: { payload: { sub: string; aud: string } };
}) => Promise<{ token: string }>;

function isSignJwt(value: unknown): value is SignJwt {
  return typeof value === "function";
}

/** The kid the jwt plugin signs with now (its own signJWT, as oauth-provider and notices do). */
async function signingKid(w: AuthWorld): Promise<string | undefined> {
  const api = w.auth.api;
  const signJwt: unknown = "signJWT" in api ? api.signJWT : undefined;
  if (!isSignJwt(signJwt)) {
    throw new Error("the jwt plugin's signJWT is missing");
  }
  const { token } = await w.run(() => signJwt({ body: { payload: { sub: "test", aud: "test" } } }));
  return decodeProtectedHeader(token).kid;
}

async function keyRows() {
  return rows<{ id: string; createdAt: number; expiresAt: number | null }>(
    fx.db,
    "SELECT id, createdAt, expiresAt FROM jwks ORDER BY createdAt",
  );
}

describe("the key job and keys.revoke with the real jwt plugin", () => {
  it("mints the first key once; a second run changes nothing", async () => {
    const first = await rotateSigningKeys(Date.now());
    const again = await rotateSigningKeys(Date.now());
    expect(again).toEqual({ minted: null, rescheduled: null, retired: [], pruned: [] });
    const w = await authWorld(fx, ADMIN);
    const [only] = await keyRows();
    expect(first.minted).toBe(only?.id);
    expect(await jwksKids(w)).toEqual([only?.id]);
    expect(await signingKid(w)).toBe(only?.id);
  });

  it("publishes the next key before it signs; the plugin switches at its start", async () => {
    const w = await authWorld(fx, ADMIN);
    await rotateSigningKeys(Date.now());
    const [current] = await keyRows();
    const currentId = current?.id ?? "";
    // The current key is nearly due: the job mints the next one, starting 48 hours ahead.
    await exec(
      fx.db,
      "UPDATE jwks SET createdAt = ? WHERE id = ?",
      Date.now() - T.rotationMs,
      currentId,
    );
    const run = await rotateSigningKeys(Date.now());
    const next = (await keyRows()).find((k) => k.id !== currentId);
    expect(run.minted).toBe(next?.id);
    expect(next?.createdAt).toBeGreaterThan(Date.now() + T.prepublishMs - HOUR);

    // In JWKS now, not signing yet.
    expect((await jwksKids(w)).sort()).toEqual([currentId, next?.id ?? ""].sort());
    expect(await signingKid(w)).toBe(currentId);
    expect((await listKeys()).keys.find((k) => k.id === next?.id)).toMatchObject({
      status: "next",
      signing: false,
    });

    // Its start comes (moved to the past here): the plugin signs with it, nobody wrote anything.
    await exec(
      fx.db,
      "UPDATE jwks SET createdAt = ? WHERE id = ?",
      Date.now() - 1000,
      next?.id ?? "",
    );
    expect(await signingKid(w)).toBe(next?.id);
    // The job then retires the old key: still published for the grace period.
    expect((await rotateSigningKeys(Date.now())).retired).toEqual([currentId]);
    expect((await jwksKids(w)).sort()).toEqual([currentId, next?.id ?? ""].sort());
    const audit = await rows<{ action: string }>(
      fx.db,
      "SELECT action FROM audit_log WHERE action LIKE 'keys.%' ORDER BY createdAt",
    );
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["keys.published", "keys.retired"]),
    );
  });

  it("keys.revoke on the signing key: out of JWKS at once, a new key signs, audited", async () => {
    const w = await authWorld(fx, ADMIN);
    const before = await signingKid(w);
    expect(before).toBeTruthy();
    const result = await call(
      router.keys.revoke,
      { keyId: before ?? "" },
      { context: asSignedCli(fx.env) },
    );
    const signer = result.keys.find((k) => k.signing);
    expect(signer?.id).toBeTruthy();
    expect(signer?.id).not.toBe(before);
    expect(result.keys.map((k) => k.id)).not.toContain(before);
    expect(await jwksKids(w)).toEqual([signer?.id]);
    expect(await signingKid(w)).toBe(signer?.id);
    const audit = await rows<{ action: string; target: string; status: string }>(
      fx.db,
      "SELECT action, target, status FROM audit_log WHERE procedure = 'keys.revoke'",
    );
    expect(audit).toEqual([{ action: "keys.revoked", target: before, status: "success" }]);
  });

  it("keys.revoke on a key that doesn't sign deletes only it; an unknown key is NOT_FOUND", async () => {
    const w = await authWorld(fx, ADMIN);
    const signer = await signingKid(w);
    await exec(
      fx.db,
      "INSERT INTO jwks (id, publicKey, privateKey, createdAt, expiresAt, alg) VALUES ('old', '{}', '{}', ?, ?, 'EdDSA')",
      Date.now() - 10 * DAY,
      Date.now() - DAY,
    );
    const result = await call(
      router.keys.revoke,
      { keyId: "old" },
      { context: asSignedCli(fx.env) },
    );
    expect(result.keys.map((k) => k.id)).toEqual([signer]);
    await expect(
      call(router.keys.revoke, { keyId: "nope" }, { context: asSignedCli(fx.env) }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
