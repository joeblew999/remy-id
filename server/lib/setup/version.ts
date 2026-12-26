// Which Remy ID this is: the version in package.json and the git commit it was built from, stamped
// in at build time. Vite's `define` stamps the Worker (vite.config.ts, so `void deploy`, `vp build`
// and the tests all carry it) and `bun build --define` stamps the remy-id binary (cli/build-cli.ts).
// /health, the MCP server and `remy-id --version` report them. A CLI run from the checkout
// (`bun cli/…`) is not built, so it has no stamp: cli/runtime.ts reads package.json and git instead.
declare const __REMY_ID_VERSION__: string | undefined;
declare const __REMY_ID_COMMIT__: string | undefined;

/** The version (semver, from package.json); "0.0.0-dev" where nothing stamped it. */
export const REMY_ID_VERSION: string =
  typeof __REMY_ID_VERSION__ === "string" && __REMY_ID_VERSION__ !== ""
    ? __REMY_ID_VERSION__
    : "0.0.0-dev";

/** The short git commit the build came from; null where it wasn't known (no git, no stamp). */
export const REMY_ID_COMMIT: string | null =
  typeof __REMY_ID_COMMIT__ === "string" && __REMY_ID_COMMIT__ !== "" ? __REMY_ID_COMMIT__ : null;
