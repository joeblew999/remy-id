// Void's client (guide/auth.md "Sign out"): signing in or out clears this tab's page data and
// reloads the other open tabs, so a signed-out /admin tab doesn't linger.
import { createAuthClient } from "void/client/react";
import { emailOTPClient } from "better-auth/client/plugins";
import { oauthProviderClient } from "@better-auth/oauth-provider/client";

export const authClient = createAuthClient({
  plugins: [emailOTPClient(), oauthProviderClient()],
});
