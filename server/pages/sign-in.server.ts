// /sign-in, filled in on the server: which ways in are on (`public.config`: email codes, Google,
// Apple, Turnstile) comes from the oRPC router in-process (src/app/page-rpc.ts), and the header's
// links from who is looking. Signing in stays Better Auth's, from the page. This URL carries the
// OAuth request (codes, states, signatures): it is never prefetched or cached (no-store,
// src/middleware/03.security-headers.ts).
//
// The app's name is its registered `client_name`, read server side from Better Auth's public client
// fields, and only for an OAuth request Better Auth signed (`/oauth2/public-client-prelogin`, off
// over HTTP in src/auth.ts, checks the signature): a client_id typed into the URL by anyone names
// nothing. A provider's `?error=` becomes a kind the page words (src/lib/sign-in-errors.ts); a code
// it doesn't know is logged with the reference the page shows.
import { defineHandler, defineHead } from "void";
import type { CloudContext, InferProps } from "void";
import { getAuth } from "void/auth";
import { pageRpc, pageViewer } from "../app/page-rpc";
import type { PublicConfig } from "../contract/public";
import { m } from "../lib/shared/i18n";
import { logEvent } from "../lib/shared/log";
import { failureReference, signInErrorKind } from "../lib/auth/sign-in-errors";
import type { SignInError } from "../lib/auth/sign-in-errors";
import { signedOAuthQuery } from "../lib/auth/signed-oauth-query";

export type Props = InferProps<typeof loader>;

/** The registered name of the app this signed OAuth request is for; null without one. */
async function appNameOf(c: CloudContext): Promise<string | null> {
  const oauthQuery = signedOAuthQuery(new URL(c.req.url).search);
  const clientId = oauthQuery ? new URLSearchParams(oauthQuery).get("client_id")?.trim() : null;
  if (!oauthQuery || !clientId) {
    return null;
  }
  const found = await getAuth(c)
    .api.getOAuthClientPublicPrelogin({
      body: { client_id: clientId, oauth_query: oauthQuery },
      headers: c.req.raw.headers,
    })
    .catch(() => null);
  // A registered app without a name is still the app the request is for.
  return found ? found.client_name?.trim() || clientId : null;
}

/** What to say about the `?error=` a provider (or Better Auth) sent the person back with. */
function signInErrorOf(c: CloudContext): SignInError | null {
  const code = c.req.query("error")?.trim();
  if (!code) {
    return null;
  }
  const kind = signInErrorKind(code);
  if (kind !== "failed") {
    return { kind };
  }
  // On Cloudflare the reference is the ray id, which every log line carries.
  logEvent("sign_in.error_shown", { outcome: "failed", code });
  return { kind, reference: failureReference(c.req.header("cf-ray")) };
}

export const loader = defineHandler(async (c) => {
  const rpc = await pageRpc(c);
  const [, config, appName] = await Promise.all([
    pageViewer(c, rpc),
    // Unknown: the email form alone, as before the config said otherwise.
    rpc.public.config({}).catch((): PublicConfig => ({})),
    appNameOf(c),
  ]);
  return { config, appName, signInError: signInErrorOf(c) };
});

export const head = defineHead(() => ({ title: m.sign_in() }));
