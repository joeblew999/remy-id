// oRPC `public.*`: what anyone may read, signed in or not (the sign-in page, the CLI's live checks).
// Implemented in src/app/routers/public.ts; never secret values.
import { oc } from "@orpc/contract";
import { z } from "zod";
import { ServedPublicConfigSchema } from "../lib/public-config";
import { anonymous } from "./access";

export const publicContract = {
  /** Turnstile site key, whether email codes are on, which social sign-ins work. */
  config: oc.meta(anonymous()).input(z.object({})).output(ServedPublicConfigSchema),
};
