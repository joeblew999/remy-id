// AccountAuthPort (plans/scopes.md, plans/mobile-sign-in.md "One person, several sign-in methods"):
// what the account procedures need from this request's Better Auth instance, behind a small
// interface so the router stays testable on the sqlite harness. Built by the /api/rpc transport for
// a browser session; other transports have none (the account scopes need a session anyway).
//
// linkSocial is Better Auth's own `/link-social` endpoint (`auth.api.linkSocialAccount`), called
// server side with the caller's cookies. Its HTTP path is in `disabledPaths` (src/auth.ts): Better
// Auth checks disabledPaths only in its HTTP router, so the server-side call still runs, and only
// through account.methods.connect (a contract procedure with the account:write scope and the
// same-origin check).
//
// Better Auth binds the OAuth state to the browser with a signed `state` cookie, set on the
// linkSocial response; the callback refuses a state without it (state_mismatch). So the port hands
// those Set-Cookie values to `setCookie`, and /api/rpc puts them on the procedure's response.
import type { LinkStarter } from "../lib/account-methods";
import type { ConnectableProvider } from "../lib/sign-in-method-types";

export interface AccountAuthPort extends LinkStarter {
  /** Social providers this Remy ID offers right now (configured, or a local Remy ID's fakes). */
  providers(): Promise<ReadonlyArray<string>>;
}

/** The slice of a Better Auth instance this needs (`getAuth(c)`, or `betterAuth(...)` in tests). */
export interface LinkingAuth {
  $context: Promise<{ socialProviders: ReadonlyArray<{ id: string }> }>;
  api: {
    linkSocialAccount(input: {
      body: {
        provider: string;
        callbackURL?: string;
        errorCallbackURL?: string;
        disableRedirect?: boolean;
      };
      headers: Headers;
      returnHeaders: true;
    }): Promise<{ headers: Headers | null; response: { url: string; redirect: boolean } }>;
  };
}

export function accountAuthPort(
  auth: LinkingAuth,
  headers: Headers,
  /**
   * Receives each Set-Cookie value Better Auth sets (the OAuth state), for callers outside Void's
   * HTTP layer (tests). Over /api/rpc, Void forwards them itself (tests/http.test.ts).
   */
  setCookie?: (value: string) => void,
): AccountAuthPort {
  return {
    providers: async () => (await auth.$context).socialProviders.map((provider) => provider.id),
    linkSocial: async (input: {
      provider: ConnectableProvider;
      callbackURL: string;
      errorCallbackURL: string;
    }) => {
      const res = await auth.api.linkSocialAccount({
        body: { ...input, disableRedirect: true },
        headers,
        returnHeaders: true,
      });
      for (const cookie of setCookie ? (res.headers?.getSetCookie() ?? []) : []) {
        setCookie?.(cookie);
      }
      return { url: res.response.url };
    },
  };
}
