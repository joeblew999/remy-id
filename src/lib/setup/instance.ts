// The instance this program runs as: one Remy ID installation, as its operator describes it in
// remy-id.instance.json (its shape and checks: src/lib/instance-schema.ts).
//
//   - The Worker and void.config.ts: the checkout's file, compiled in. A Worker is built per
//     instance, from the checkout that holds its file.
//   - The remy-id binary: the operator's file, found at run time (the current folder or a parent,
//     `--instance <path>`, REMY_ID_INSTANCE; cli/instance-file.ts), so a release built from our
//     checkout never carries our instance into someone else's setup.
//   - The CLI from a checkout: that checkout's file (the same one void.config.ts reads).
//
// Imported by void.config.ts (a relative import, as Void asks), the Worker (through
// src/lib/deploy-targets.ts), the CLIs and the tests. Pages never load it.
import raw from "../../../remy-id.instance.json";
import { instanceOverride, parseInstance } from "./instance-schema";
import type { Instance } from "./instance-schema";

export * from "./instance-schema";

/** This program's instance: the one the binary found at run time, else the compiled-in file. */
export const INSTANCE: Instance = instanceOverride()?.instance ?? parseInstance(raw);
