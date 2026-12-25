// Cloudflare credentials from a login already on this machine (plans/product.md stage 3), for when
// CLOUDFLARE_API_TOKEN isn't set: the env store's runner (cli/target.ts) reads the OAuth login that
// `wrangler login` or `cf auth login` left, and hands its token to the command as
// CLOUDFLARE_API_TOKEN. Both CLIs keep it through Cloudflare's own auth package,
// @cloudflare/workers-auth (node_modules/@cloudflare/workers-auth, with the path rules of
// @cloudflare/workers-utils' getGlobalConfigPath), and this module reads it the same way:
//
//   wrangler  <config>/.wrangler/config/<profile>.toml, or ~/.wrangler/config/… when that folder
//             exists (wrangler's legacy home); plain TOML unless keyring storage is on
//   cf        <config>/cloudflare/config/<profile>.json; plain JSON unless keyring storage is on
//
// where <config> is $XDG_CONFIG_HOME, else ~/Library/Preferences on macOS, %APPDATA%\xdg.config on
// Windows and ~/.config elsewhere. The profile is CLOUDFLARE_AUTH_PROFILE, else the one bound to the
// working folder (<config dir>/profiles/directory-bindings.json, the longest folder that holds it),
// else `default`. Void's own login (`void cloudflare login`) is cf's profile, kept encrypted.
//
// A login kept encrypted (`<profile>.enc`, its key in the system keychain) is named but not read:
// Remy ID never reads a keychain. An expired token is renewed as the CLIs renew it, without a
// browser: its refresh token to Cloudflare's token endpoint (WRANGLER_TOKEN_URL, else
// https://dash.cloudflare.com/oauth2/token) with the CLI's own client id, and the new tokens
// written back to the same file in the CLI's own form (the four fields the CLI writes, 0600), so
// the CLI's login keeps working. When Cloudflare refuses the renewal, the person logs in again.
// Nothing here prints or returns a token except to the caller. No Bun-only APIs: tests load it with
// a temporary home folder and a fake token endpoint.
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { z } from "zod";

export type LoginSource = "wrangler" | "cf";

/** The two CLIs, in the order a login is looked for. */
export const LOGIN_SOURCES: ReadonlyArray<LoginSource> = ["wrangler", "cf"];

/** How each CLI is named to a person, and the command that logs it in again. */
export const LOGIN_WORDS: Readonly<Record<LoginSource, { name: string; login: string }>> = {
  wrangler: { name: "wrangler login", login: "wrangler login" },
  cf: { name: "cf login", login: "cf auth login" },
};

/** Each CLI's registered OAuth app (@cloudflare/workers-auth/wrangler and /cf), and its override. */
const CLIENT_IDS: Readonly<Record<LoginSource, { env: string; id: string }>> = {
  wrangler: { env: "WRANGLER_CLIENT_ID", id: "54d11594-84e4-41aa-b438-e81b8fa78ee7" },
  cf: { env: "CLOUDFLARE_CLIENT_ID", id: "cbca97e7-c331-4cdd-8fd8-e25a451b98bf" },
};

/** A token this close to its end is renewed first: a walk takes a while. */
export const RENEW_MARGIN_MS = 10 * 60_000;

type Env = Readonly<Record<string, string | undefined>>;
type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface LoginPlace {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly env: Env;
  /** The working folder (for a profile bound to a folder). */
  readonly cwd: string;
}

/** This process's place: its home folder, platform, environment and working folder. */
export function thisPlace(env: Env = process.env): LoginPlace {
  const home =
    (process.platform === "win32" ? env.USERPROFILE : env.HOME)?.trim() || homedir() || ".";
  return { home, platform: process.platform, env, cwd: process.cwd() };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The XDG config base folder, as @cloudflare/workers-utils resolves it. */
function configBase(place: LoginPlace): string {
  const xdg = place.env.XDG_CONFIG_HOME?.trim();
  if (xdg) {
    return xdg;
  }
  if (place.platform === "darwin") {
    return join(place.home, "Library", "Preferences");
  }
  if (place.platform === "win32") {
    return join(place.env.APPDATA?.trim() || join(place.home, "AppData", "Roaming"), "xdg.config");
  }
  return join(place.home, ".config");
}

/** Each CLI's global config folder. */
export function configDir(source: LoginSource, place: LoginPlace): string {
  if (source === "cf") {
    return join(configBase(place), "cloudflare");
  }
  const legacy = join(place.home, ".wrangler");
  return isDirectory(legacy) ? legacy : join(configBase(place), ".wrangler");
}

const BindingsSchema = z.record(z.string(), z.string());

/** The profile a CLI uses here: CLOUDFLARE_AUTH_PROFILE, the working folder's binding, else default. */
export function profileName(source: LoginSource, place: LoginPlace): string {
  const named = place.env.CLOUDFLARE_AUTH_PROFILE?.trim();
  if (named) {
    return named;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(
      readFileSync(join(configDir(source, place), "profiles", "directory-bindings.json"), "utf8"),
    );
  } catch {
    return "default";
  }
  const bindings = BindingsSchema.safeParse(raw).data ?? {};
  const cwd = resolve(place.cwd);
  const holding = Object.entries(bindings)
    .filter(([dir]) => cwd === dir || cwd.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`))
    .sort((a, b) => b[0].length - a[0].length);
  return holding[0]?.[1] ?? "default";
}

/** Where a CLI keeps its login for a profile: the plain file and the encrypted one. */
export function loginFiles(
  source: LoginSource,
  place: LoginPlace,
): { plain: string; encrypted: string; format: "toml" | "json" } {
  const format = source === "wrangler" ? "toml" : "json";
  const dir = join(configDir(source, place), "config");
  const profile = profileName(source, place);
  return {
    plain: join(dir, `${profile}.${format}`),
    encrypted: join(dir, `${profile}.enc`),
    format,
  };
}

// ── The file's form ─────────────────────────────────────────────────────────

/** The fields a CLI keeps for an OAuth login (it writes exactly these four on a renewal). */
export interface StoredLogin {
  readonly oauth_token?: string;
  readonly expiration_time?: string;
  readonly refresh_token?: string;
  readonly scopes?: ReadonlyArray<string>;
}

const StoredLoginSchema = z.object({
  oauth_token: z.string().optional().catch(undefined),
  expiration_time: z.string().optional().catch(undefined),
  refresh_token: z.string().optional().catch(undefined),
  scopes: z.array(z.string()).optional().catch(undefined),
});

/** One TOML string: basic ("…", with escapes) or literal ('…'). */
function tomlString(raw: string): string | null {
  const text = raw.trim();
  if (text.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1);
  }
  return null;
}

/** A value's leading quoted string, up to its closing quote (a comment may follow), or null. */
function quotedPart(value: string): string | null {
  const quote = value[0];
  if (quote !== '"' && quote !== "'") {
    return null;
  }
  for (let i = 1; i < value.length; i++) {
    if (quote === '"' && value[i] === "\\") {
      i += 1;
    } else if (value[i] === quote) {
      return value.slice(0, i + 1);
    }
  }
  return value;
}

/**
 * The top-level `key = value` pairs of a TOML file, as far as a login file uses them: strings,
 * arrays of strings (on one line or several), and bare values (numbers, dates) as text. Tables end
 * the top level.
 */
export function parseFlatToml(text: string): Record<string, string | Array<string>> {
  const out: Record<string, string | Array<string>> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    if (line.startsWith("[")) {
      break;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = line
      .slice(0, eq)
      .trim()
      .replace(/^"(.*)"$/, "$1");
    let value = line.slice(eq + 1).trim();
    if (value.startsWith("[")) {
      while (!value.includes("]") && i + 1 < lines.length) {
        i += 1;
        value += ` ${(lines[i] ?? "").trim()}`;
      }
      const inner = value.slice(1, value.lastIndexOf("]"));
      const items = [...inner.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) =>
        m[1] !== undefined ? (tomlString(`"${m[1]}"`) ?? m[1]) : (m[2] ?? ""),
      );
      out[key] = items;
      continue;
    }
    const bare = quotedPart(value) ?? (value.split("#")[0] ?? "").trim();
    out[key] = tomlString(bare) ?? bare;
  }
  return out;
}

/** The four fields as TOML, the way the CLI reads them back. */
export function renderLoginToml(login: StoredLogin): string {
  const lines: Array<string> = [];
  for (const key of ["oauth_token", "expiration_time", "refresh_token"] as const) {
    const value = login[key];
    if (value !== undefined) {
      lines.push(`${key} = ${JSON.stringify(value)}`);
    }
  }
  if (login.scopes) {
    lines.push(`scopes = [ ${login.scopes.map((scope) => JSON.stringify(scope)).join(", ")} ]`);
  }
  return `${lines.join("\n")}\n`;
}

/** A login file's fields, or null when it can't be read as one. */
export function readStoredLogin(path: string, format: "toml" | "json"): StoredLogin | null {
  let raw: unknown;
  try {
    const text = readFileSync(path, "utf8");
    raw = format === "json" ? JSON.parse(text) : parseFlatToml(text);
  } catch {
    return null;
  }
  const parsed = StoredLoginSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Writes the four fields back in the CLI's own form, readable by its owner only. */
export function writeStoredLogin(path: string, format: "toml" | "json", login: StoredLogin) {
  const text =
    format === "json"
      ? `${JSON.stringify(
          {
            oauth_token: login.oauth_token,
            expiration_time: login.expiration_time,
            refresh_token: login.refresh_token,
            scopes: login.scopes,
          },
          null,
          "\t",
        )}`
      : renderLoginToml(login);
  writeFileSync(path, text, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows keeps its own permissions.
  }
}

// ── Renewing ────────────────────────────────────────────────────────────────

/** Cloudflare's token endpoint, as both CLIs find it. */
export function tokenEndpoint(env: Env): string {
  const url = env.WRANGLER_TOKEN_URL?.trim();
  if (url) {
    return url;
  }
  return `https://${env.WRANGLER_AUTH_DOMAIN?.trim() || "dash.cloudflare.com"}/oauth2/token`;
}

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
});

export type RenewResult =
  | {
      readonly kind: "renewed";
      readonly login: Required<Omit<StoredLogin, "scopes">> & StoredLogin;
    }
  | { readonly kind: "refused"; readonly detail: string }
  | { readonly kind: "unreachable"; readonly detail: string };

/** Trades the refresh token for a new access token, as the CLI does (no browser). */
export async function renewLogin(
  source: LoginSource,
  stored: StoredLogin,
  env: Env,
  fetchImpl: FetchLike,
  now: number,
): Promise<RenewResult> {
  const clientId = env[CLIENT_IDS[source].env]?.trim() || CLIENT_IDS[source].id;
  let res: Response;
  try {
    res = await fetchImpl(tokenEndpoint(env), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: stored.refresh_token ?? "",
        client_id: clientId,
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    return {
      kind: "unreachable",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const body: unknown = await res.json().catch(() => null);
  const parsed = TokenResponseSchema.safeParse(body);
  if (!res.ok || !parsed.success) {
    const said =
      typeof body === "object" && body !== null && "error" in body ? String(body.error) : "";
    return { kind: "refused", detail: `HTTP ${res.status}${said ? `: ${said}` : ""}` };
  }
  return {
    kind: "renewed",
    login: {
      oauth_token: parsed.data.access_token,
      expiration_time: new Date(now + parsed.data.expires_in * 1000).toISOString(),
      refresh_token: parsed.data.refresh_token ?? stored.refresh_token ?? "",
      scopes: parsed.data.scope ? parsed.data.scope.split(" ") : (stored.scopes ?? []),
    },
  };
}

// ── Finding one ─────────────────────────────────────────────────────────────

/** A usable token from a CLI's login. */
export interface LoginToken {
  readonly kind: "token";
  readonly source: LoginSource;
  readonly file: string;
  readonly token: string;
  /** When the token ends (ms), if the file says. */
  readonly expiresAt: number | null;
  readonly renewed: boolean;
}

/** A login that is there but can't be used, and why (never with a token in it). */
export interface LoginProblem {
  readonly source: LoginSource;
  readonly file: string;
  readonly problem: string;
}

export type LoginRead =
  | LoginToken
  | {
      readonly kind: "none";
      /** The files looked at. */
      readonly looked: ReadonlyArray<string>;
      readonly problems: ReadonlyArray<LoginProblem>;
    };

/** One CLI's login: a token, a problem, or nothing there. */
async function readOne(
  source: LoginSource,
  place: LoginPlace,
  fetchImpl: FetchLike,
  now: number,
): Promise<LoginToken | LoginProblem | null> {
  const files = loginFiles(source, place);
  const words = LOGIN_WORDS[source];
  if (existsSync(files.encrypted)) {
    return {
      source,
      file: files.encrypted,
      problem: `your ${words.name} is kept encrypted, with its key in the system keychain, which Remy ID does not read`,
    };
  }
  if (!existsSync(files.plain)) {
    return null;
  }
  const stored = readStoredLogin(files.plain, files.format);
  if (!stored) {
    return { source, file: files.plain, problem: `the file can't be read as a ${words.name}` };
  }
  if (!stored.oauth_token) {
    return { source, file: files.plain, problem: `it holds no ${words.name} token` };
  }
  const parsedEnd = Date.parse(stored.expiration_time ?? "");
  const expiresAt = Number.isNaN(parsedEnd) ? null : parsedEnd;
  const fresh = expiresAt !== null && expiresAt - now > RENEW_MARGIN_MS;
  if (fresh) {
    return {
      kind: "token",
      source,
      file: files.plain,
      token: stored.oauth_token,
      expiresAt,
      renewed: false,
    };
  }
  const stillValid = expiresAt !== null && expiresAt > now;
  const keep = (): LoginToken => ({
    kind: "token",
    source,
    file: files.plain,
    token: stored.oauth_token ?? "",
    expiresAt,
    renewed: false,
  });
  if (!stored.refresh_token) {
    return stillValid
      ? keep()
      : {
          source,
          file: files.plain,
          problem: `your ${words.name} has expired and can't be renewed here: run \`${words.login}\` again`,
        };
  }
  const renewed = await renewLogin(source, stored, place.env, fetchImpl, now);
  if (renewed.kind === "renewed") {
    try {
      writeStoredLogin(files.plain, files.format, renewed.login);
    } catch (error) {
      // Cloudflare may have retired the old refresh token: say so, the CLI may need a new login.
      return {
        source,
        file: files.plain,
        problem: `your ${words.name} was renewed, but the file couldn't be written (${error instanceof Error ? error.message : String(error)}): run \`${words.login}\` again`,
      };
    }
    return {
      kind: "token",
      source,
      file: files.plain,
      token: renewed.login.oauth_token,
      expiresAt: Date.parse(renewed.login.expiration_time),
      renewed: true,
    };
  }
  if (stillValid) {
    return keep();
  }
  return {
    source,
    file: files.plain,
    problem:
      renewed.kind === "refused"
        ? `your ${words.name} has expired and Cloudflare refused to renew it (${renewed.detail}): run \`${words.login}\` again`
        : `your ${words.name} has expired and Cloudflare's sign-in server didn't answer (${renewed.detail}): try again in a moment`,
  };
}

/**
 * The first usable login, wrangler's then cf's, renewing an expired one; else what was looked at
 * and why each found one can't be used.
 */
export async function cloudflareLogin(
  place: LoginPlace = thisPlace(),
  fetchImpl: FetchLike = fetch,
  now: number = Date.now(),
): Promise<LoginRead> {
  const looked: Array<string> = [];
  const problems: Array<LoginProblem> = [];
  for (const source of LOGIN_SOURCES) {
    const files = loginFiles(source, place);
    looked.push(files.plain);
    const found = await readOne(source, place, fetchImpl, now);
    if (found && "kind" in found) {
      return found;
    }
    if (found) {
      problems.push(found);
    }
  }
  return { kind: "none", looked, problems };
}

/** A path as a person reads it: `~` for the home folder. */
export function shownLoginPath(path: string, home: string): string {
  return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}
