// Minimal Better Auth OAuth 2.1 / OIDC identity provider (Identity only, zero ReBAC).
import { betterAuth } from "better-auth";
import { emailOTP, jwt } from "better-auth/plugins";
import { oauthProvider } from "@better-auth/oauth-provider";

export interface AuthEnv {
  DB: D1Database;
  BETTER_AUTH_SECRET?: string;
  EMAIL?: {
    send(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
  };
}

export function createAuth(env: AuthEnv) {
  return betterAuth({
    database: env.DB,
    secret: env.BETTER_AUTH_SECRET,
    // Required by @better-auth/oauth-provider: clients fetch tokens from /oauth2/token.
    disabledPaths: ["/token"],
    plugins: [
      emailOTP({
        sendVerificationOTP: async ({ email, otp }) => {
          if (!env.EMAIL) {
            return;
          }
          await env.EMAIL.send({
            from: "remy-id <remy-id@ubuntusoftware.net>",
            to: email,
            subject: "Your Remy sign-in code",
            text: `Your sign-in code is: ${otp}`,
          });
        },
      }),
      jwt({
        // Prevent browser session JWTs from leaking via response headers.
        disableSettingJwtHeader: true,
      }),
      oauthProvider({
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: ["openid", "profile", "email", "offline_access"],
        requireOpenId: true,
      }),
    ],
  });
}
