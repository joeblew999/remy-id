// The pure rules behind the public screens' words: which sign-in errors get their own sentence
// (server/lib/sign-in-errors.ts), which part of a sign-in URL Better Auth signed
// (server/lib/signed-oauth-query.ts), and which error screen a status gets (server/lib/error-page.ts).
// Over HTTP, as a person sees them: tests/public-screens.test.ts.
import { describe, expect, it } from "vite-plus/test";
import { errorScreenKind } from "../server/lib/shared/error-page";
import { failureReference, signInErrorKind } from "../server/lib/auth/sign-in-errors";
import { signedOAuthQuery } from "../server/lib/auth/signed-oauth-query";

describe("signInErrorKind", () => {
  it("sorts the codes Better Auth, Google, Apple and Remy ID send back", () => {
    expect(signInErrorKind("access_denied")).toBe("cancelled");
    expect(signInErrorKind("user_cancelled_authorize")).toBe("cancelled");
    expect(signInErrorKind("account_disabled")).toBe("disabled");
    expect(signInErrorKind("state_mismatch")).toBe("restart");
    expect(signInErrorKind("please_restart_the_process")).toBe("restart");
    expect(signInErrorKind("email_not_found")).toBe("no_email");
    expect(signInErrorKind("email_not_verified")).toBe("unverified");
    expect(signInErrorKind("account_not_linked")).toBe("not_linked");
  });

  it("any other code, or text that only looks like one, is a failure with a reference", () => {
    for (const code of [
      "invalid_code_verifier",
      "invalid_code",
      "Call us",
      "toString",
      "__proto__",
    ]) {
      expect(signInErrorKind(code), code).toBe("failed");
    }
  });
});

describe("failureReference", () => {
  it("is Cloudflare's ray id when the request has one", () => {
    expect(failureReference("8a1b2c3d4e5f6789-SJC")).toBe("8a1b2c3d4e5f6789-SJC");
  });

  it("is 16 random hex digits without one, or for a header that isn't a ray id", () => {
    for (const ray of [null, undefined, "", "not a ray id"]) {
      expect(failureReference(ray)).toMatch(/^[0-9a-f]{16}$/);
    }
    expect(failureReference(null)).not.toBe(failureReference(null));
  });
});

describe("signedOAuthQuery", () => {
  const signed =
    "client_id=app&scope=openid&exp=1&ba_iat=2&ba_param=ba_iat&ba_param=ba_param&ba_param=client_id&ba_param=exp&ba_param=scope&sig=abc";

  it("keeps the parameters Better Auth listed, and its signature", () => {
    expect(signedOAuthQuery(`?${signed}`)).toBe(signed);
  });

  it("leaves out what was added afterwards, such as a provider's error", () => {
    expect(signedOAuthQuery(`?${signed}&error=access_denied&error_description=no`)).toBe(signed);
  });

  it("is null for a URL Better Auth didn't sign", () => {
    expect(signedOAuthQuery("?client_id=app")).toBeNull();
    expect(signedOAuthQuery("?client_id=app&sig=abc")).toBeNull();
    expect(signedOAuthQuery("")).toBeNull();
  });
});

describe("errorScreenKind", () => {
  it("gives each status its screen", () => {
    expect(errorScreenKind(404)).toBe("not_found");
    expect(errorScreenKind(401)).toBe("sign_in");
    expect(errorScreenKind(403)).toBe("staff_only");
    expect(errorScreenKind(500)).toBe("failed");
    expect(errorScreenKind(503)).toBe("failed");
  });
});
