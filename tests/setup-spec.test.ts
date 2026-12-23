import { describe, expect, it } from "vite-plus/test";
import { SetupStatusSchema } from "../src/contract";
import {
  REMY_ID_ISSUER,
  REMY_ID_ORIGINS,
  REMY_ID_VAULT_FOLDER,
  hasNonEmptyStringProp,
  providerRedirectUris,
} from "../src/lib/setup-spec";

describe("setup-spec SSOT", () => {
  it("builds Google and Apple callback URLs from canonical origins", () => {
    const google = providerRedirectUris("google");
    const apple = providerRedirectUris("apple");
    expect(google).toEqual(REMY_ID_ORIGINS.map((o) => `${o}/api/auth/callback/google`));
    expect(apple).toEqual(REMY_ID_ORIGINS.map((o) => `${o}/api/auth/callback/apple`));
  });

  it("narrows non-empty string properties safely", () => {
    expect(hasNonEmptyStringProp({ key: "value" }, "key")).toBe(true);
    expect(hasNonEmptyStringProp({ key: "   " }, "key")).toBe(false);
    expect(hasNonEmptyStringProp({ key: 123 }, "key")).toBe(false);
    expect(hasNonEmptyStringProp(null, "key")).toBe(false);
  });

  it("validates SetupStatusSchema payload shape", () => {
    const parsed = SetupStatusSchema.safeParse({
      issuer: REMY_ID_ISSUER,
      origins: [...REMY_ID_ORIGINS],
      vaultFolder: REMY_ID_VAULT_FOLDER,
      emailOtpEnabled: true,
      turnstileEnabled: true,
      adminEmail: null,
      providers: [
        {
          id: "google",
          name: "Google Sign-In",
          state: "not_configured",
          vaultFolder: REMY_ID_VAULT_FOLDER,
          secretNames: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
          callbackUrl: providerRedirectUris("google")[0],
          setupCommand: "bun run setup:google -- --sync",
          openCommand: "bun run setup:google:open",
          steps: [],
        },
        {
          id: "apple",
          name: "Sign in with Apple",
          state: "planned",
          vaultFolder: REMY_ID_VAULT_FOLDER,
          secretNames: ["APPLE_CLIENT_ID", "APPLE_CLIENT_SECRET"],
          callbackUrl: providerRedirectUris("apple")[0],
          setupCommand: null,
          openCommand: null,
          steps: [],
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });
});
