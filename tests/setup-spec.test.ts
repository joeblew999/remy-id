import { describe, expect, it } from "vite-plus/test";
import { MeResponseSchema, SetupStatusSchema } from "../src/contract";
import {
  REMY_ID_ISSUER,
  REMY_ID_ORIGINS,
  REMY_ID_VAULT_FOLDER,
  hasNonEmptyStringProp,
  providerDomains,
  providerRedirectUris,
  providerSecretNames,
} from "../src/lib/setup-spec";

describe("setup-spec SSOT", () => {
  it("builds Google and Apple callback URLs and domains from canonical origins", () => {
    const google = providerRedirectUris("google");
    const apple = providerRedirectUris("apple");
    expect(google).toEqual(REMY_ID_ORIGINS.map((o) => `${o}/api/auth/callback/google`));
    expect(apple).toEqual(REMY_ID_ORIGINS.map((o) => `${o}/api/auth/callback/apple`));
    expect(providerDomains()).toEqual(REMY_ID_ORIGINS.map((o) => new URL(o).host));
    expect(providerSecretNames("google")).toEqual(["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]);
    expect(providerSecretNames("apple")).toEqual(["APPLE_CLIENT_ID", "APPLE_CLIENT_SECRET"]);
  });

  it("narrows non-empty string properties safely", () => {
    expect(hasNonEmptyStringProp({ key: "value" }, "key")).toBe(true);
    expect(hasNonEmptyStringProp({ key: "   " }, "key")).toBe(false);
    expect(hasNonEmptyStringProp({ key: 123 }, "key")).toBe(false);
    expect(hasNonEmptyStringProp(null, "key")).toBe(false);
  });

  it("validates SetupStatusSchema payload shape with readiness and partial state", () => {
    const parsed = SetupStatusSchema.safeParse({
      issuer: REMY_ID_ISSUER,
      origins: [...REMY_ID_ORIGINS],
      vaultFolder: REMY_ID_VAULT_FOLDER,
      emailOtpEnabled: true,
      turnstileEnabled: true,
      adminEmail: null,
      readiness: [
        { id: "email-otp", label: "Email OTP", done: true, detail: "Ready" },
        { id: "google", label: "Google Sign-In", done: false, detail: "Partial" },
      ],
      progress: { completed: 1, total: 2 },
      providers: [
        {
          id: "google",
          name: "Google Sign-In",
          state: "partial",
          vaultFolder: REMY_ID_VAULT_FOLDER,
          secretNames: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
          configuredKeys: ["GOOGLE_CLIENT_ID"],
          missingKeys: ["GOOGLE_CLIENT_SECRET"],
          callbackUrl: providerRedirectUris("google")[0],
          setupCommand: "bun run setup:google -- --sync",
          openCommand: "bun run setup:google:open",
          steps: [],
        },
        {
          id: "apple",
          name: "Sign in with Apple",
          state: "not_configured",
          vaultFolder: REMY_ID_VAULT_FOLDER,
          secretNames: ["APPLE_CLIENT_ID", "APPLE_CLIENT_SECRET"],
          configuredKeys: [],
          missingKeys: ["APPLE_CLIENT_ID", "APPLE_CLIENT_SECRET"],
          callbackUrl: providerRedirectUris("apple")[0],
          setupCommand: "bun run setup:apple -- --sync",
          openCommand: "bun run setup:apple:open",
          steps: [],
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("validates MeResponseSchema payload shape", () => {
    expect(
      MeResponseSchema.safeParse({ signedIn: false, isAdmin: false, user: null }).success,
    ).toBe(true);
    expect(
      MeResponseSchema.safeParse({
        signedIn: true,
        isAdmin: true,
        user: {
          id: "u_1",
          email: "admin@remysport.com",
          name: "Admin",
          emailVerified: true,
        },
      }).success,
    ).toBe(true);
    expect(MeResponseSchema.safeParse({ signedIn: true, staff: true, user: null }).success).toBe(
      false,
    );
  });
});
