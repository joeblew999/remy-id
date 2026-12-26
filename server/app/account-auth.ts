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
//
// A new address by code (account.email.change.*, src/lib/email-change.ts) is the emailOTP
// plugin's own pair, called the same way: `/email-otp/request-email-change` sends a code to the new
// address (none to an address another Remy ID has, with the same answer), and
// `/email-otp/change-email` checks it and changes the address, refreshing the session cookie.
import type { LinkStarter } from "../lib/account/account-methods";
import type { EmailChanger } from "../lib/account/email-change";
import type { ConnectableProvider } from "../lib/auth/sign-in-method-types";

const NO_CHANGE_EMAIL = "Better Auth's emailOTP plugin has no change-email endpoints (src/auth.ts)";

export interface AccountAuthPort extends LinkStarter, EmailChanger {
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
    // The emailOTP plugin's (src/auth.ts, `changeEmail: { enabled: true }`); optional here because
    // an instance typed from the bare options (tests/auth-harness.ts) doesn't list plugin endpoints.
    requestEmailChangeEmailOTP?(input: {
      body: { newEmail: string };
      headers: Headers;
      returnHeaders: true;
    }): Promise<{ headers: Headers | null; response: { success: boolean } }>;
    changeEmailEmailOTP?(input: {
      body: { newEmail: string; otp: string };
      headers: Headers;
      returnHeaders: true;
    }): Promise<{ headers: Headers | null; response: { success: boolean } }>;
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
  /** Hands the Set-Cookie values of a server-side call to `setCookie` (tests; Void forwards its own). */
  const forward = (headers: Headers | null) => {
    for (const cookie of setCookie ? (headers?.getSetCookie() ?? []) : []) {
      setCookie?.(cookie);
    }
  };
  return {
    providers: async () => (await auth.$context).socialProviders.map((provider) => provider.id),
    requestEmailChange: async (newEmail: string) => {
      if (!auth.api.requestEmailChangeEmailOTP) {
        throw new Error(NO_CHANGE_EMAIL);
      }
      const res = await auth.api.requestEmailChangeEmailOTP({
        body: { newEmail },
        headers,
        returnHeaders: true,
      });
      forward(res.headers);
    },
    changeEmail: async (newEmail: string, otp: string) => {
      if (!auth.api.changeEmailEmailOTP) {
        throw new Error(NO_CHANGE_EMAIL);
      }
      const res = await auth.api.changeEmailEmailOTP({
        body: { newEmail, otp },
        headers,
        returnHeaders: true,
      });
      forward(res.headers);
    },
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
      forward(res.headers);
      return { url: res.response.url };
    },
  };
}
