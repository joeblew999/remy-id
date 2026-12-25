// This Mac's keychain, through macOS's own `security` tool: where Sigillo's tokens live (service
// `sigillo-token`, account = the Sigillo project) and where a value removed from Sigillo is kept so
// it can be put back (service `sigillo-removed`; cli/sigillo.ts). Values go in through stdin
// (`security -i`), never on a command line, and are never printed. Tests use a Map instead
// (memoryKeychain), so nothing here runs under them.

export interface Keychain {
  /** The item's value, or null when there is none. */
  read(service: string, account: string): string | null;
  /** Adds the item, or replaces its value. */
  write(service: string, account: string, value: string): void;
  /** Deletes the item; false when there was none. */
  remove(service: string, account: string): boolean;
}

function key(service: string, account: string): string {
  return `${service} ${account}`;
}

/** A keychain in memory: for tests. */
export function memoryKeychain(items: Record<string, string> = {}): Keychain & {
  items: Map<string, string>;
} {
  const map = new Map(Object.entries(items));
  return {
    items: map,
    read: (service, account) => map.get(key(service, account)) ?? null,
    write: (service, account, value) => {
      map.set(key(service, account), value);
    },
    remove: (service, account) => map.delete(key(service, account)),
  };
}

/** `security -i` reads one command per line, split at spaces: refuse anything that would break it. */
function plain(part: string, what: string): string {
  if (!/^[\w@./+=:-]+$/.test(part)) {
    throw new Error(`the keychain ${what} has characters this tool won't pass to security`);
  }
  return part;
}

/** The login keychain of this Mac. Elsewhere (no `security` tool) it holds nothing. */
export const macKeychain: Keychain = {
  read(service, account) {
    if (process.platform !== "darwin") {
      return null;
    }
    const done = Bun.spawnSync(
      ["security", "find-generic-password", "-s", service, "-a", account, "-w"],
      {
        stdin: "ignore",
        stderr: "ignore",
      },
    );
    const value = done.exitCode === 0 ? done.stdout.toString().replace(/\n$/, "") : "";
    return value === "" ? null : value;
  },
  write(service, account, value) {
    if (process.platform !== "darwin") {
      throw new Error("macOS keychain is only available on macOS");
    }
    // -U replaces an existing item. The value is base64 (cli/sigillo.ts), so it has no space.
    const line = `add-generic-password -U -s ${plain(service, "service")} -a ${plain(account, "account")} -w ${plain(value, "value")}\n`;
    const done = Bun.spawnSync(["security", "-i"], {
      stdin: new TextEncoder().encode(line),
      stdout: "ignore",
      stderr: "pipe",
    });
    if (done.exitCode !== 0 || macKeychain.read(service, account) !== value) {
      throw new Error(
        `could not store ${service} (${account}) in the keychain: ${done.stderr.toString().trim() || `exit ${done.exitCode}`}`,
      );
    }
  },
  remove(service, account) {
    if (process.platform !== "darwin") {
      return false;
    }
    const done = Bun.spawnSync(
      ["security", "delete-generic-password", "-s", service, "-a", account],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    return done.exitCode === 0;
  },
};
