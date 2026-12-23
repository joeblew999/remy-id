import { describe, expect, it } from "vite-plus/test";
import { MeResponseSchema, SetupStatusSchema } from "../src/contract";
import {
  REMY_ID_ISSUER,
  REMY_ID_ORIGINS,
  REMY_ID_VAULT_FOLDER,
  decodeJwtExp,
  hasNonEmptyStringProp,
  parseGcpProjectNumber,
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

  it("extracts public GCP project number and decodes JWT exp safely", () => {
    expect(parseGcpProjectNumber("123456789012-example-client")).toBe("123456789012");
    expect(parseGcpProjectNumber("not-a-google-id")).toBeNull();

    const expSeconds = 2_000_000_000;
    const fakeHeader = Buffer.from(JSON.stringify({ alg: "ES256" })).toString("base64url");
    const fakePayload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url");
    expect(decodeJwtExp(`${fakeHeader}.${fakePayload}.sig`)).toBe(expSeconds * 1000);
    expect(decodeJwtExp("not-a-jwt")).toBeNull();
  });

  it("narrows non-empty string properties safely", () => {
    expect(hasNonEmptyStringProp({ key: "value" }, "key")).toBe(true);
    expect(hasNonEmptyStringProp({ key: "   " }, "key")).toBe(false);
    expect(hasNonEmptyStringProp({ key: 123 }, "key")).toBe(false);
    expect(hasNonEmptyStringProp(null, "key")).toBe(false);
  });

  it("validates SetupStatusSchema payload shape with required/optional progress and nextAction", () => {
    const parsed = SetupStatusSchema.safeParse({
      issuer: REMY_ID_ISSUER,
      origins: [...REMY_ID_ORIGINS],
      vaultFolder: REMY_ID_VAULT_FOLDER,
      emailOtpEnabled: true,
      turnstileEnabled: true,
      adminEmail: null,
      readiness: [
        {
          id: "email-otp",
          label: "Email OTP",
          tier: "required",
          done: true,
          detail: "Ready",
          command: null,
        },
        {
          id: "google",
          label: "Google Sign-In",
          tier: "optional",
          done: false,
          detail: "Partial",
          command: "bun run setup google",
        },
      ],
      progress: {
        requiredCompleted: 1,
        requiredTotal: 1,
        optionalCompleted: 0,
        optionalTotal: 1,
      },
      nextAction: {
        title: "Finish Google Sign-In setup",
        reason: "Missing GOOGLE_CLIENT_SECRET.",
        command: "bun run setup google",
      },
      mcp: {
        url: `${new URL(REMY_ID_ISSUER).origin}/api/mcp`,
        metadataUrl: `${new URL(REMY_ID_ISSUER).origin}/.well-known/oauth-protected-resource`,
        authMode: "oauth2_admin",
        tools: ["setup_status"],
        clientRegistered: false,
      },
      providers: [
        {
          id: "google",
          name: "Google Sign-In",
          required: false,
          state: "partial",
          vaultFolder: REMY_ID_VAULT_FOLDER,
          secretNames: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
          configuredKeys: ["GOOGLE_CLIENT_ID"],
          missingKeys: ["GOOGLE_CLIENT_SECRET"],
          hint: "GCP project 123456789012",
          warning: null,
          callbackUrl: providerRedirectUris("google")[0],
          setupCommand: "bun run setup google",
          openCommand: "bun run setup google -- --open",
          steps: [],
        },
        {
          id: "apple",
          name: "Sign in with Apple",
          required: false,
          state: "not_configured",
          vaultFolder: REMY_ID_VAULT_FOLDER,
          secretNames: ["APPLE_CLIENT_ID", "APPLE_CLIENT_SECRET"],
          configuredKeys: [],
          missingKeys: ["APPLE_CLIENT_ID", "APPLE_CLIENT_SECRET"],
          hint: null,
          warning: null,
          callbackUrl: providerRedirectUris("apple")[0],
          setupCommand: "bun run setup apple",
          openCommand: "bun run setup apple -- --open",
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
