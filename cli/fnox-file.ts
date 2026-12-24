// fnox.toml, the list of every name a target's secrets carry (cli/target-args.ts reads it), embedded
// at build time: the remy-id binary has no checkout to read it from, and the checkout reads the file
// as it is now. Bun-only (an import attribute Vite doesn't take): tests read the file themselves.
import fnoxToml from "../fnox.toml" with { type: "text" };

export const FNOX_TOML: string = typeof fnoxToml === "string" ? fnoxToml : "";
