// Pure parts of the Apple setup wizard (no prompts, no subprocesses), so tests can run them against
// the fake Apple: turn the org account's values (Team ID, Key ID, the AuthKey_<KEY_ID>.p8 file,
// the Services ID, and the apps' bundle IDs) into the Worker secrets / NodeWarden items Remy ID
// reads (src/lib/apple.ts readAppleSettings), checking everything that can be checked locally, and
// never returning or printing the key itself, only its thumbprint. cli/setup-apple.ts asks the
// questions, stores the values and runs the probe.
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import {
  APPLE_BUNDLE_IDS_ENV,
  APPLE_ENV,
  appleKeyThumbprint,
  appleSettingsProblems,
  checkApplePrivateKey,
  isAppleIdentifier,
  pemToDer,
} from "../src/lib/apple";
import type { AppleSettings } from "../src/lib/apple";

export interface AppleImportInput {
  teamId: string;
  keyId: string;
  /** Path to the downloaded AuthKey_<KEY_ID>.p8 (`~/` allowed). */
  p8Path: string;
  servicesId: string;
  /** The apps' bundle IDs (comma or space separated); "" for none yet. */
  bundleIds?: string;
}

export interface AppleImportFiles {
  exists: (path: string) => boolean;
  read: (path: string) => string;
}

export type AppleImport =
  | {
      ok: true;
      /** For the probe. Holds the key: never printed. */
      settings: AppleSettings;
      bundleIds: Array<string>;
      /** Name → value for NodeWarden and the Worker (the key as one line of base64). Never printed. */
      values: Array<[string, string]>;
      /** RFC 7638 thumbprint of the key's public half: printable, identifies the key. */
      thumbprint: string;
      /** Things worth a look that don't stop the import (e.g. the file name names another key). */
      warnings: Array<string>;
    }
  | { ok: false; problems: Array<string> };

export function expandHome(path: string, home = homedir()): string {
  const trimmed = path.trim().replaceAll(/^["']|["']$/g, "");
  return trimmed === "~" || trimmed.startsWith("~/")
    ? resolve(home, trimmed.slice(2))
    : resolve(trimmed);
}

/**
 * The key as Remy ID stores it: the PKCS#8 body as one line of base64, so it survives a Worker
 * secret read from stdin and a NodeWarden value passed in an environment variable unchanged.
 * src/lib/apple.ts reads it (pemToDer takes PEM or bare base64).
 */
export function appleKeyForStorage(pem: string): string | null {
  const der = pemToDer(pem);
  return der ? Buffer.from(der).toString("base64") : null;
}

/** The Key ID in an AuthKey_<KEY_ID>.p8 file name, or null for another name. */
export function keyIdFromFileName(path: string): string | null {
  return (
    basename(path)
      .match(/^AuthKey_([A-Z0-9]{10})\.p8$/i)?.[1]
      ?.toUpperCase() ?? null
  );
}

export async function prepareAppleImport(
  input: AppleImportInput,
  files: AppleImportFiles,
): Promise<AppleImport> {
  const teamId = input.teamId.trim().toUpperCase();
  const keyId = input.keyId.trim().toUpperCase();
  const servicesId = input.servicesId.trim();
  const path = expandHome(input.p8Path);
  if (!files.exists(path)) {
    return { ok: false, problems: [`No file at ${path}.`] };
  }
  const pem = files.read(path);
  const keyProblem = await checkApplePrivateKey(pem);
  const stored = appleKeyForStorage(pem);
  const problems = appleSettingsProblems({ teamId, keyId, servicesId, privateKeyPem: pem });
  if (keyProblem) {
    problems.push(keyProblem);
  }
  const rawBundleIds = (input.bundleIds ?? "").split(/[\s,]+/).filter(Boolean);
  const badBundleIds = rawBundleIds.filter((id) => !isAppleIdentifier(id));
  if (badBundleIds.length > 0) {
    problems.push(
      `Not bundle IDs: ${badBundleIds.join(", ")} (reverse-DNS, e.g. net.example.app).`,
    );
  }
  const bundleIds = [...new Set(rawBundleIds)].filter((id) => id !== servicesId);
  const thumbprint = stored ? await appleKeyThumbprint(stored) : null;
  if (problems.length > 0 || !stored || !thumbprint) {
    return { ok: false, problems: [...new Set(problems)] };
  }
  const warnings: Array<string> = [];
  const fileKeyId = keyIdFromFileName(path);
  if (fileKeyId && fileKeyId !== keyId) {
    warnings.push(
      `The file is named for key ${fileKeyId} but the Key ID given is ${keyId}: Apple will refuse the client secret unless the Key ID matches the key in the file.`,
    );
  }
  const settings: AppleSettings = { teamId, keyId, servicesId, privateKeyPem: stored };
  const values: Array<[string, string]> = [
    [APPLE_ENV.servicesId, servicesId],
    [APPLE_ENV.teamId, teamId],
    [APPLE_ENV.keyId, keyId],
    [APPLE_ENV.privateKey, stored],
  ];
  if (bundleIds.length > 0) {
    values.push([APPLE_BUNDLE_IDS_ENV, bundleIds.join(",")]);
  }
  return { ok: true, settings, bundleIds, values, thumbprint, warnings };
}
