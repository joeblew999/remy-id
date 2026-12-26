// Refresh token rotation with a grace window (server/auth.ts `refreshTokenReuseInterval`): a phone whose
// first refresh answer got lost can send the same refresh token again within 30 s and gets the same
// answer, not new tokens; later reuse still ends the token family. Also: a refresh records the app's
// use of the person once, not on every refresh (server/lib/security-events.ts recordClientUse).
import { afterAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";
import { REFRESH_REUSE_SECONDS } from "../server/auth";
import { exec, row, setupTestEnv } from "./_env";
import {
  Browser,
  Mailbox,
  authWorld,
  codeFor,
  insertClient,
  pkce,
  redeem,
  refreshTokenOf,
  tokenRequest,
} from "./auth-harness";

const ADMIN = "admin@remy-id.test";
const USER = "phone@remy-id.test";

const fx = setupTestEnv({ ADMIN_EMAILS: ADMIN });
const mail = new Mailbox();
afterAll(() => mail.dispose());
beforeEach(() => {
  mail.clear();
});

/** A signed-in person with Remy Sport's first refresh token. */
async function world() {
  const w = await authWorld(fx, ADMIN);
  const sport = await insertClient(w.db, "remy-sport", { name: "Remy Sport" });
  const user = new Browser(w, mail);
  expect((await user.signIn(USER)).status).toBe(200);
  const p = pkce();
  const issued = await redeem(w, sport, (await codeFor(user, sport, p)) ?? "", p);
  expect(issued.status).toBe(200);
  return { w, sport, refreshToken: refreshTokenOf(await issued.json()) };
}

const TokensSchema = z.object({ access_token: z.string(), refresh_token: z.string() });
const ErrorSchema = z.object({ error: z.string() });

async function tokens(response: Response): Promise<z.infer<typeof TokensSchema>> {
  return TokensSchema.parse(await response.json());
}

describe("refresh token reuse window", () => {
  it("the same refresh sent twice within the window gets the same answer, and the new token works", async () => {
    const { w, sport, refreshToken } = await world();
    const refresh = (token: string) =>
      tokenRequest(w, sport, { grant_type: "refresh_token", refresh_token: token });

    const first = await refresh(refreshToken);
    expect(first.status).toBe(200);
    const answer = await tokens(first);
    const again = await refresh(refreshToken);
    expect(again.status).toBe(200);
    const replayed = await tokens(again);
    expect(replayed.refresh_token).toBe(answer.refresh_token);
    expect(replayed.access_token).toBe(answer.access_token);

    // The rotated-to token is the live one: it refreshes as usual.
    const next = await refresh(answer.refresh_token);
    expect(next.status).toBe(200);
  });

  it("after the window, reusing a rotated token ends the whole family", async () => {
    const { w, sport, refreshToken } = await world();
    const refresh = (token: string) =>
      tokenRequest(w, sport, { grant_type: "refresh_token", refresh_token: token });
    const first = await tokens(await refresh(refreshToken));
    // Move the window into the past instead of waiting for it.
    await exec(
      w.db,
      "UPDATE oauthRefreshToken SET rotationReplayExpiresAt = ? WHERE rotatedAt IS NOT NULL",
      Date.now() - 1000,
    );
    const late = await refresh(refreshToken);
    expect(late.status).toBe(400);
    expect(ErrorSchema.parse(await late.json()).error).toBe("invalid_grant");
    // Replay detected: the token it rotated to is revoked too.
    const after = await refresh(first.refresh_token);
    expect(after.status).toBe(400);
    expect(REFRESH_REUSE_SECONDS).toBe(30);
  });

  it("a refresh does not rewrite the app's use of the person once it is recorded", async () => {
    const { w, sport, refreshToken } = await world();
    const seen = () =>
      row<{ firstSeenAt: number; lastSeenAt: number }>(
        w.db,
        "SELECT firstSeenAt, lastSeenAt FROM user_client_link WHERE clientId = ?",
        sport.clientId,
      );
    const before = await seen();
    expect(before).not.toBeNull();
    vi.useFakeTimers({ now: Date.now() + 60 * 60 * 1000, toFake: ["Date"] });
    try {
      const refreshed = await tokenRequest(w, sport, {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      });
      expect(refreshed.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
    expect(await seen()).toEqual(before);
  });
});
