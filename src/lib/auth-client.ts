// Void's client (guide/auth.md "Sign out"): signing in or out clears this tab's page data and
// reloads the other open tabs, so a signed-out /admin tab doesn't linger. The passkey client runs
// the WebAuthn ceremonies (adding a passkey on /account, signing in with one on /sign-in); listing,
// naming and removing passkeys go through oRPC `account.passkeys.*`.
import { createAuthClient } from "void/client/react";
import { emailOTPClient } from "better-auth/client/plugins";
import { oauthProviderClient } from "@better-auth/oauth-provider/client";
import { passkeyClient } from "@better-auth/passkey/client";

export const authClient = createAuthClient({
  plugins: [emailOTPClient(), oauthProviderClient(), passkeyClient()],
});
