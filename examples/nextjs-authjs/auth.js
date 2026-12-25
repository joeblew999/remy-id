// Auth.js (next-auth v5) for Remy ID, with its generic OpenID Connect provider. The settings are
// read when the app runs, not when it is built; instrumentation.js checks them when the server
// starts.
import NextAuth from "next-auth";

// The issuer is the Remy ID's address followed by /api/auth, exactly.
const ISSUER = process.env.REMY_ID_ISSUER?.trim();
const CLIENT_ID = process.env.REMY_ID_CLIENT_ID?.trim();
const CLIENT_SECRET = process.env.REMY_ID_CLIENT_SECRET?.trim();
const SCOPES = "openid profile email offline_access";

let discovered;

/** Remy ID's discovery document, read once: where to revoke tokens and where to sign out. */
export function remyId() {
  discovered ??= fetch(`${ISSUER}/.well-known/openid-configuration`).then((response) => {
    if (!response.ok) {
      discovered = undefined;
      throw new Error(`Remy ID's discovery document answered ${response.status}.`);
    }
    return response.json();
  });
  return discovered;
}

/** Revokes a refresh token at Remy ID, authenticating with HTTP Basic as the token request does. */
async function revoke(refreshToken) {
  const { revocation_endpoint: endpoint } = await remyId();
  const credentials = btoa(`${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(CLIENT_SECRET)}`);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Basic ${credentials}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token" }),
  });
  if (!response.ok) {
    process.stderr.write(`Remy ID did not revoke the refresh token (${response.status}).\n`);
  }
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    {
      id: "remy-id",
      name: "Remy ID",
      type: "oidc",
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      // Remy ID accepts a web app's client secret with HTTP Basic (client_secret_basic) only.
      client: { token_endpoint_auth_method: "client_secret_basic" },
      checks: ["pkce", "state", "nonce"],
      authorization: { params: { scope: SCOPES } },
      // Remy ID puts the email address and name in userinfo, not in the ID token. With this,
      // Auth.js still checks the ID token and its nonce, then builds the profile from userinfo.
      idToken: false,
      profile(userinfo) {
        return {
          id: userinfo.sub,
          name: userinfo.name || null,
          email: userinfo.email_verified ? userinfo.email : null,
        };
      },
    },
  ],
  callbacks: {
    // Kept in Auth.js's encrypted, httpOnly session cookie: the person's Remy ID subject, and the
    // two tokens sign-out needs. Auth.js's own user id is a random one, so the subject is set here.
    jwt({ token, account, profile }) {
      if (account && profile) {
        token.sub = profile.sub;
        token.refreshToken = account.refresh_token;
        token.idToken = account.id_token;
      }
      return token;
    },
    // What the app's pages and the browser see (`auth()`, /api/auth/session): never the tokens.
    session({ session, token }) {
      session.user.sub = token.sub;
      return session;
    },
  },
  events: {
    // However the person signs out through Auth.js, their refresh token is revoked at Remy ID.
    async signOut(message) {
      const refreshToken = "token" in message ? message.token?.refreshToken : undefined;
      if (refreshToken) {
        await revoke(refreshToken);
      }
    },
  },
});
