// oRPC `public.*` (src/contract/public.ts): anonymous, so every caller gets the same answer (for
// docsTry: the same answer at the same address).
import { docsTryClientState, docsTryExpectedRedirects } from "../../lib/docs-try";
import { readPublicConfig } from "../../lib/public-config";
import { DOCS_TRY_CLIENT_ID, DOCS_TRY_PATH, DOCS_TRY_SCOPES } from "../../lib/setup-spec";
import { requestSite } from "../../lib/worker-site";
import { os } from "../rpc";

export const publicRouter = {
  config: os.public.config.handler(({ context }) => readPublicConfig(context.env)),
  docsTry: os.public.docsTry.handler(async ({ context }) => {
    const url = context.request?.url;
    const site = requestSite(url, context.env);
    // The address the page was reached at: its issuer and redirect are there.
    const origin = url && URL.canParse(url) ? new URL(url).origin : site.origin;
    const expected = docsTryExpectedRedirects(site, url);
    const redirectUri = `${origin}${DOCS_TRY_PATH}`;
    const state = await docsTryClientState(expected);
    return {
      issuer: `${origin}/api/auth`,
      clientId: DOCS_TRY_CLIENT_ID,
      redirectUri,
      scopes: [...DOCS_TRY_SCOPES],
      ready: state === "ok" && expected.includes(redirectUri),
    };
  }),
};
