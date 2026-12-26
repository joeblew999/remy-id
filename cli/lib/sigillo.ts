// A small client for Sigillo's REST API (plans/secrets.md), and the three things the Setup CLI does
// with it: store a secret, remove one (keeping its value on this Mac so it can be put back) and put
// one back. Plain fetch; tests pass a fake one (tests/_fake-sigillo.ts). Never prints a value, and no
// error message carries one.
//
// What Sigillo 0.15.0 does (its source, app/src/api.ts and app/src/db.ts at tag sigillo@0.15.0):
//   - A `sig_…` token belongs to one project, maybe limited to some environments, and can write.
//     With a token, `GET /api/v0/projects` answers that one project with its environments; in the
//     secrets paths the project part is not read (the token's project is used) and the environment
//     may be its id or its slug.
//   - `GET …/secrets/download?format=json` → `{ NAME: value }`; `GET …/secrets/{NAME}` → `{ value,
//     … }` or 404; `PUT …/secrets` with `{ secrets: { NAME: value } }` sets many in one batch;
//     `DELETE …/secrets/{NAME}` → `{ ok, name }`, also when there was no such secret.
//   - Secrets are an append-only event log: a delete adds a "delete" event, and every old value stays
//     in the database, readable by a signed-in person on the project's event log page. No token route
//     reads an old value back, so a removed value is kept in this Mac's keychain for restoreSecret.
//   - Errors are `{ error: "…" }`: 401 for a token Sigillo doesn't know, 403 for an environment the
//     token may not use or a read that needs a passkey approval (the error then says where).
import { createHash } from "node:crypto";
import { z } from "zod";
import { SECRETS_ORIGIN } from "../../server/lib/setup/deploy-targets";
import type { SecretsPlace } from "../../server/lib/setup/deploy-targets";
import type { Keychain } from "./keychain";

/** Keychain service of Sigillo's tokens; the account is the Sigillo project (`remy-id`, `shared`). */
export const TOKEN_SERVICE = "sigillo-token";
/** Keychain service of values removed from Sigillo; the account is `<project>/<environment>/<NAME>`. */
export const REMOVED_SERVICE = "sigillo-removed";

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** A Sigillo answer the caller should stop on, in words a person can act on (never a value). */
export class SigilloError extends Error {}

export interface SigilloClient {
  readonly place: SecretsPlace;
  /** Every secret of the environment. */
  download(): Promise<Record<string, string>>;
  /** One secret's value, or null when the environment has none of that name. */
  get(name: string): Promise<string | null>;
  /** Sets one or more secrets in one call. */
  set(values: Record<string, string>): Promise<void>;
  remove(name: string): Promise<void>;
}

const ErrorSchema = z.object({ error: z.string() });
const ProjectsSchema = z.object({
  projects: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      environments: z.array(z.object({ id: z.string(), slug: z.string() })),
    }),
  ),
});
const DownloadSchema = z.record(z.string(), z.string());
const ValueSchema = z.object({ value: z.string() });

/** How to store a project's token, for messages (the command asks for the value itself). */
export function tokenHint(project: string): string {
  return `security add-generic-password -U -s ${TOKEN_SERVICE} -a ${project} -w`;
}

/**
 * A client for one place (project and environment) with that project's token. The first call
 * checks that the token is the project's and finds the environment; every call after uses its id.
 */
export function sigilloClient(
  place: SecretsPlace,
  token: string,
  options: { origin?: string; fetch?: FetchLike } = {},
): SigilloClient {
  const configured = options.origin ?? SECRETS_ORIGIN;
  if (!configured) {
    throw new SigilloError(
      "This instance names no Sigillo (secretsOrigin in remy-id.instance.json): the runner reads fnox.",
    );
  }
  const origin = configured.replace(/\/$/, "");
  const fetchImpl = options.fetch ?? fetch;
  const where = `Sigillo ${place.project}/${place.environment}`;

  async function call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await fetchImpl(`${origin}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? null : { "content-type": "application/json" }),
        },
        ...(body === undefined ? null : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new SigilloError(
        `Sigillo (${origin}) is not answering: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const json: unknown = await res.json().catch(() => null);
    if (res.status === 401) {
      throw new SigilloError(
        `Sigillo refused the ${place.project} token in this Mac's keychain (deleted, or its maker lost access). Make a new one on ${origin} (project ${place.project}, Tokens) and store it with: ${tokenHint(place.project)}`,
      );
    }
    if (!res.ok && res.status !== 404) {
      const said = ErrorSchema.safeParse(json);
      throw new SigilloError(
        `${where}: HTTP ${res.status}${said.success ? `: ${said.data.error}` : ""}`,
      );
    }
    return { status: res.status, json };
  }

  let resolved: Promise<string> | null = null;
  /** `/api/v0/projects/<id>/environments/<id>/secrets`, once the token is checked. */
  function secretsPath(): Promise<string> {
    resolved ??= (async () => {
      const { status, json } = await call("GET", "/api/v0/projects");
      const parsed = ProjectsSchema.safeParse(json);
      if (status !== 200 || !parsed.success) {
        throw new SigilloError(`${where}: unexpected answer listing the token's project`);
      }
      const project = parsed.data.projects[0];
      if (!project || project.name !== place.project) {
        throw new SigilloError(
          `The keychain's ${place.project} token belongs to Sigillo project ${project ? JSON.stringify(project.name) : "(none)"}, not ${place.project}. Store the right one with: ${tokenHint(place.project)}`,
        );
      }
      const env = project.environments.find((e) => e.slug === place.environment);
      if (!env) {
        const has = project.environments.map((e) => e.slug).join(", ") || "none";
        throw new SigilloError(
          `Sigillo project ${place.project} has no environment ${place.environment} the token may use (it has: ${has}). Create it on ${origin}, or give the token access to it.`,
        );
      }
      return `/api/v0/projects/${encodeURIComponent(project.id)}/environments/${encodeURIComponent(env.id)}/secrets`;
    })();
    return resolved;
  }

  return {
    place,
    async download() {
      const { status, json } = await call("GET", `${await secretsPath()}/download?format=json`);
      const parsed = DownloadSchema.safeParse(json);
      if (status !== 200 || !parsed.success) {
        throw new SigilloError(`${where}: unexpected answer to the download`);
      }
      return parsed.data;
    },
    async get(name) {
      const { status, json } = await call(
        "GET",
        `${await secretsPath()}/${encodeURIComponent(name)}`,
      );
      if (status === 404) {
        return null;
      }
      const parsed = ValueSchema.safeParse(json);
      if (!parsed.success) {
        throw new SigilloError(`${where}: unexpected answer reading ${name}`);
      }
      return parsed.data.value;
    },
    async set(values) {
      if (Object.keys(values).length === 0) {
        return;
      }
      const { status } = await call("PUT", await secretsPath(), { secrets: values });
      if (status !== 200) {
        throw new SigilloError(
          `${where}: HTTP ${status} storing ${Object.keys(values).join(", ")}`,
        );
      }
    },
    async remove(name) {
      const { status } = await call("DELETE", `${await secretsPath()}/${encodeURIComponent(name)}`);
      if (status !== 200) {
        throw new SigilloError(`${where}: HTTP ${status} removing ${name}`);
      }
    },
  };
}

/** The project's token from the keychain, or null. */
export function sigilloToken(keychain: Keychain, project: string): string | null {
  return keychain.read(TOKEN_SERVICE, project)?.trim() || null;
}

/** The keychain account a removed value is kept under. */
export function removedAccount(place: SecretsPlace, name: string): string {
  return `${place.project}/${place.environment}/${name}`;
}

/** A value as base64 (UTF-8), so the keychain item has no space or quote whatever it holds. */
function toBase64(value: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(value)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function fromBase64(text: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)));
}

/** sha256 of a value, hex: to compare two stores without holding both values side by side. */
export function valueHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Removes one secret: its value goes into the keychain first (service sigillo-removed), then out of
 * Sigillo, and Sigillo is asked again to be sure it is gone. "absent" when Sigillo had none.
 */
export async function removeSecret(
  client: SigilloClient,
  keychain: Keychain,
  name: string,
): Promise<"removed" | "absent"> {
  const value = await client.get(name);
  if (value === null) {
    return "absent";
  }
  keychain.write(REMOVED_SERVICE, removedAccount(client.place, name), toBase64(value));
  await client.remove(name);
  if ((await client.get(name)) !== null) {
    throw new SigilloError(
      `Sigillo ${client.place.project}/${client.place.environment} still has ${name} after deleting it`,
    );
  }
  return "removed";
}

/**
 * Puts back a value removeSecret kept: "restored"; "same" when Sigillo already has that value (the
 * kept copy is dropped); "conflict" when Sigillo has another value (nothing changes: the new one may
 * be in use); "none" when nothing was kept.
 */
export async function restoreSecret(
  client: SigilloClient,
  keychain: Keychain,
  name: string,
): Promise<"restored" | "same" | "conflict" | "none"> {
  const account = removedAccount(client.place, name);
  const kept = keychain.read(REMOVED_SERVICE, account);
  if (kept === null) {
    return "none";
  }
  const value = fromBase64(kept);
  const now = await client.get(name);
  if (now !== null && now !== value) {
    return "conflict";
  }
  if (now === null) {
    await client.set({ [name]: value });
    if ((await client.get(name)) !== value) {
      throw new SigilloError(
        `Sigillo ${client.place.project}/${client.place.environment} doesn't hold ${name} after storing it`,
      );
    }
  }
  keychain.remove(REMOVED_SERVICE, account);
  return now === null ? "restored" : "same";
}
