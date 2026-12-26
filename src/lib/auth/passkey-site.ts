// Where passkeys belong (WebAuthn's relying party): the site a request reached, never a constant.
//
// A passkey is bound to its relying party ID, a host name: one made on the instance's custom domain
// works there and nowhere else. So src/auth.ts gives Better Auth's passkey plugin the address this
// origin's Better Auth instance serves (Void builds one per origin) when it is one of this target's
// own addresses (src/lib/worker-site.ts requestSite: the custom domain, or the workers.dev host
// when the instance names one) or a local dev server's; for any other host (a preview URL), the
// target's canonical address, where the ceremony then refuses to run rather than make a passkey
// bound to the wrong site. No database code: src/auth.ts calls this when the instance is built.
import { isLocalRemyId } from "../admin/admin";
import { REMY_ID_APP_NAME } from "../setup/setup-spec";
import { requestSite } from "../setup/worker-site";

export interface RelyingParty {
  /** WebAuthn's RP ID: the host passkeys are bound to ("remy-id.example.com", "localhost"). */
  readonly rpID: string;
  /** The one origin a ceremony may come from ("https://remy-id.example.com"). */
  readonly origin: string;
  /** The name authenticators show next to the passkey. */
  readonly rpName: string;
}

/** The relying party for the Better Auth instance serving `origin`, on the Worker whose env this is. */
export function passkeyRelyingParty(origin: string, workerEnv: unknown): RelyingParty {
  const site = requestSite(origin, workerEnv);
  const reached = URL.canParse(origin) ? new URL(origin) : null;
  const own = reached && (site.origins.includes(reached.origin) || isLocalRemyId(reached.origin));
  const at = own && reached ? reached : new URL(site.origin);
  return { rpID: at.hostname, origin: at.origin, rpName: REMY_ID_APP_NAME };
}
