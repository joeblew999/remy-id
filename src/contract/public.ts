// oRPC `public.*`: what anyone may read, signed in or not (the sign-in page, the CLI's live checks).
// Implemented in src/app/routers/public.ts; never secret values.
import { oc } from "@orpc/contract";
import { z } from "zod";
import { anonymous } from "./access";

// The public runtime config, as `public.config` serves it and as the CLI (`bun run smoke`, the Google
// and Apple setup wizards, Turnstile) parses it. Every field is optional in PublicConfigSchema because
// the CLI also reads older deploys that did not report all of them yet (cli/live-config.ts).
export const PublicConfigSchema = z.object({
  /** Cloudflare Turnstile site key for /sign-in, or null when Turnstile is off. */
  turnstileSiteKey: z.string().nullable().optional(),
  /** Whether 6-digit email codes are on (older deploys do not report it: they always had them on). */
  emailOtpEnabled: z.boolean().optional(),
  googleEnabled: z.boolean().optional(),
  appleEnabled: z.boolean().optional(),
});

export type PublicConfig = z.infer<typeof PublicConfigSchema>;

/** What the current Worker serves: every field present (the `public.config` output). */
export const ServedPublicConfigSchema = PublicConfigSchema.required();
export type ServedPublicConfig = z.infer<typeof ServedPublicConfigSchema>;

/**
 * What the /docs/try page needs to sign in as an outside app would (src/components/DocsTry.tsx):
 * the issuer for the address it was asked at, its public client and redirect, and whether that
 * client is set up (the docs-try setup item, src/lib/docs-try.ts). Never a secret: the client has
 * none.
 */
export const DocsTrySchema = z.object({
  /** The address it was asked at, followed by /api/auth: the page reads discovery from it. */
  issuer: z.string(),
  clientId: z.string(),
  /** Where Remy ID sends the person back to: /docs/try at the address it was asked at. */
  redirectUri: z.string(),
  scopes: z.array(z.string()),
  /** The client is registered as the page needs it, with this redirect. */
  ready: z.boolean(),
});

export type DocsTry = z.infer<typeof DocsTrySchema>;

export const publicContract = {
  /** Turnstile site key, whether email codes are on, which social sign-ins work. */
  config: oc.meta(anonymous()).input(z.object({})).output(ServedPublicConfigSchema),
  /** The /docs/try page's issuer, public client and whether it is set up. */
  docsTry: oc.meta(anonymous()).input(z.object({})).output(DocsTrySchema),
};
