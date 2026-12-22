// Minimal Better Auth OAuth 2.1 / OIDC identity provider through Void (`defineAuth`).
// Identity only: answers "who is this person?" (`sub`, `email`, `email_verified`, `name`).
// Every Remy app keeps its own permissions (`remy-sport` keeps ReBAC; `remy-workforce` keeps roles).
import { oauthProvider } from "@better-auth/oauth-provider";
import { emailOTP, jwt } from "better-auth/plugins";
import { waitUntil } from "void";
import { defineAuth } from "void/auth";

export const CODE_MINUTES = 10;

export default defineAuth(({ defaults }) => ({
  ...defaults,
  emailAndPassword: { ...defaults.emailAndPassword, enabled: false },
  disabledPaths: [
    // Required by @better-auth/oauth-provider: clients fetch tokens from /oauth2/token.
    "/token",
    // Disable unused password and alternate email-code paths.
    "/sign-up/email",
    "/sign-in/email",
    "/request-password-reset",
    "/reset-password",
    "/change-password",
    "/set-password",
    "/email-otp/request-password-reset",
    "/forget-password/email-otp",
    "/email-otp/reset-password",
    "/email-otp/request-email-change",
    "/email-otp/change-email",
  ],
  plugins: [
    emailOTP({
      otpLength: 6,
      expiresIn: CODE_MINUTES * 60,
      allowedAttempts: 3,
      sendVerificationOTP: async ({ email, otp, type }) => {
        if (type !== "sign-in") {
          return;
        }
        // Dynamic import: Void also reads src/auth.ts in Node for db:generate, where void/email fails to load.
        const { sendEmail } = await import("void/email");
        waitUntil(
          sendEmail({
            to: email,
            subject: `${otp} is your Remy sign-in code`,
            text: `Your code to sign in to Remy is ${otp}.\n\nIt works once, for ${CODE_MINUTES} minutes. If you didn't ask for it, you can ignore this email.`,
          }).then((r) => {
            if (!r.ok) {
              // oxlint-disable-next-line no-console
              console.error("remy-id: sign-in code email failed", JSON.stringify(r));
            }
          }),
        );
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
}));
