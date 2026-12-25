// The sign-in file (plans/product.md stage 8): a person's command-line sign-in (`bun run admin
// login`), kept per target beside the instance file, readable by its owner only:
//
//   .remy-id/<target>.sign-in.json   { "<origin>": { clientId, email, accessToken, refreshToken,
//                                      expiresAt, savedAt } }   (0600; the folder 0700, git-ignored)
//
// Keyed by origin, so a local dev server (REMY_ID_URL) and the target's own address never share a
// sign-in. No keychain: the same file on every OS, as the env store (cli/env-store.ts). The access
// token is refreshed with the refresh token shortly before it expires (refreshSignIn); a refresh
// Remy ID refuses (revoked, the client removed, signed out everywhere) forgets the sign-in. No
// Bun-only APIs: tests load it with a temporary folder.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ENV_STORE_DIR } from "./env-store";

/** One origin's sign-in. */
export interface StoredSignIn {
  clientId: string;
  email: string;
  accessToken: string;
  refreshToken: string | null;
  /** When the access token expires, in milliseconds since the epoch. */
  expiresAt: number;
  savedAt: number;
}

const StoredSignInSchema = z.object({
  clientId: z.string().min(1),
  email: z.string(),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).nullable(),
  expiresAt: z.number(),
  savedAt: z.number(),
});

const SignInFileSchema = z.record(z.string(), StoredSignInSchema);

/** How the sign-in talks to Remy ID (the global fetch; tests hand in a local Remy ID's). */
export type SignInFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Refresh this long before the access token expires, so a request never carries a dying one. */
export const REFRESH_MARGIN_MS = 60_000;

/** The sign-in file for one target, beside the instance file in `home`. */
export function signInFile(home: string, target: string): string {
  return join(home, ENV_STORE_DIR, `${target}.sign-in.json`);
}

/** Every origin's sign-in in `file` ({} when there is none, or it can't be read). */
export function readSignIns(file: string): Record<string, StoredSignIn> {
  if (!existsSync(file)) {
    return {};
  }
  try {
    const parsed = SignInFileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** The sign-in for `origin`, or null. */
export function readSignIn(file: string, origin: string): StoredSignIn | null {
  return readSignIns(file)[origin] ?? null;
}

function writeSignIns(file: string, all: Record<string, StoredSignIn>) {
  const dir = join(file, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) {
    writeFileSync(ignore, "# Remy ID's env store: secrets, never committed.\n*\n");
  }
  if (Object.keys(all).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows keeps its own permissions: the folder is the user's.
  }
}

/** Saves `origin`'s sign-in (0600). */
export function saveSignIn(file: string, origin: string, signIn: StoredSignIn) {
  writeSignIns(file, { ...readSignIns(file), [origin]: signIn });
}

/** Forgets `origin`'s sign-in, or every one in the file when `origin` is null. True if one went. */
export function forgetSignIn(file: string, origin: string | null): boolean {
  const all = readSignIns(file);
  if (origin === null) {
    const had = Object.keys(all).length > 0;
    writeSignIns(file, {});
    return had;
  }
  if (!(origin in all)) {
    return false;
  }
  delete all[origin];
  writeSignIns(file, all);
  return true;
}

/** A token endpoint's answer (RFC 6749 §5.1), or its error. */
const TokenAnswerSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
});
const TokenErrorSchema = z.object({
  error: z.string(),
  error_description: z.string().optional(),
});

export type TokenAnswer =
  | { ok: true; accessToken: string; refreshToken: string | null; expiresAt: number }
  | { ok: false; refused: boolean; message: string };

/** Remy ID's token endpoint on `origin` (Better Auth's, under /api/auth). */
export function tokenEndpoint(origin: string): string {
  return `${origin}/api/auth/oauth2/token`;
}

/** Posts a token request; `refused` when Remy ID answered with an OAuth error (not a network one). */
export async function requestToken(
  origin: string,
  params: Record<string, string>,
  fetchFn: SignInFetch,
  now: number = Date.now(),
  headers: Record<string, string> = {},
): Promise<TokenAnswer> {
  let res: Response;
  try {
    res = await fetchFn(tokenEndpoint(origin), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(params).toString(),
    });
  } catch (error) {
    return {
      ok: false,
      refused: false,
      message: `Could not reach ${origin}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const body: unknown = await res.json().catch(() => null);
  const answer = TokenAnswerSchema.safeParse(body);
  if (res.ok && answer.success) {
    return {
      ok: true,
      accessToken: answer.data.access_token,
      refreshToken: answer.data.refresh_token ?? null,
      expiresAt: now + (answer.data.expires_in ?? 3600) * 1000,
    };
  }
  const error = TokenErrorSchema.safeParse(body);
  return {
    ok: false,
    refused: error.success,
    message: error.success
      ? `${error.data.error}${error.data.error_description ? `: ${error.data.error_description}` : ""}`
      : `HTTP ${res.status}`,
  };
}

export type FreshToken =
  | { ok: true; accessToken: string; signIn: StoredSignIn }
  | { ok: false; message: string; forgotten: boolean };

/**
 * `origin`'s access token, refreshed first when it expires within REFRESH_MARGIN_MS (`force`: refresh
 * anyway, after Remy ID refused it). A refresh Remy ID refuses forgets the sign-in.
 */
export async function freshAccessToken(
  file: string,
  origin: string,
  fetchFn: SignInFetch,
  opts: { now?: number; force?: boolean; headers?: Record<string, string> } = {},
): Promise<FreshToken> {
  const now = opts.now ?? Date.now();
  const signIn = readSignIn(file, origin);
  if (!signIn) {
    return { ok: false, message: "not signed in", forgotten: false };
  }
  if (!opts.force && signIn.expiresAt - REFRESH_MARGIN_MS > now) {
    return { ok: true, accessToken: signIn.accessToken, signIn };
  }
  if (!signIn.refreshToken) {
    forgetSignIn(file, origin);
    return { ok: false, message: "the sign-in has expired", forgotten: true };
  }
  const answer = await requestToken(
    origin,
    { grant_type: "refresh_token", refresh_token: signIn.refreshToken, client_id: signIn.clientId },
    fetchFn,
    now,
    opts.headers,
  );
  if (!answer.ok) {
    if (answer.refused) {
      forgetSignIn(file, origin);
    }
    return { ok: false, message: answer.message, forgotten: answer.refused };
  }
  const next: StoredSignIn = {
    ...signIn,
    accessToken: answer.accessToken,
    // Remy ID rotates refresh tokens: keep the new one (or the old one if none came back).
    refreshToken: answer.refreshToken ?? signIn.refreshToken,
    expiresAt: answer.expiresAt,
    savedAt: now,
  };
  saveSignIn(file, origin, next);
  return { ok: true, accessToken: next.accessToken, signIn: next };
}
