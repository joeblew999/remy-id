// The page helpers in src/lib/i18n.ts and the language-aware bits of src/lib/place.ts and
// src/lib/device.ts (plans/languages.md). Outside a request Paraglide is in English, the base
// language; other languages are passed explicitly.
import { describe, expect, it } from "vite-plus/test";
import { deviceLabel, deviceParts } from "../server/lib/auth/device";
import {
  around,
  authErrorText,
  formatCount,
  intlLocale,
  turnstileLanguage,
} from "../server/lib/shared/i18n";
import { placeLabel } from "../server/lib/shared/place";
import { m } from "../server/paraglide/messages.js";

describe("authErrorText", () => {
  it("translates Better Auth's own codes and the disabled-account refusal", () => {
    expect(authErrorText({ code: "INVALID_OTP" }, "x")).toBe(m.code_invalid());
    expect(authErrorText({ code: "OTP_EXPIRED" }, "x")).toBe(m.code_invalid());
    expect(authErrorText({ code: "TOO_MANY_ATTEMPTS" }, "x")).toBe(m.code_too_many_attempts());
    expect(authErrorText({ code: "account_disabled", message: "English" }, "x")).toBe(
      m.account_disabled(),
    );
  });

  it("shows remy-id's own hook messages as sent (already in the page's language)", () => {
    for (const code of ["TURNSTILE_REQUIRED", "TURNSTILE_FAILED", "EMAIL_OTP_OFF"]) {
      expect(authErrorText({ code, message: "ข้อความ" }, "fallback")).toBe("ข้อความ");
    }
  });

  it("says 'too many tries' for the rate limit, else the fallback or the English message", () => {
    expect(authErrorText({ status: 429, message: "Too many requests" }, "x")).toBe(
      m.too_many_requests(),
    );
    expect(authErrorText({ status: 500, message: "Internal" }, "x")).toBe(
      m.err_internal_server_error(),
    );
    expect(authErrorText({ message: "Server words" }, "fallback")).toBe("Server words");
    expect(authErrorText({}, "fallback")).toBe("fallback");
  });
});

describe("numbers and splitting", () => {
  it("keeps Western digits for Arabic and Urdu, native ones for Persian and Bengali", () => {
    expect(intlLocale("ar")).toBe("ar-u-nu-latn");
    expect(formatCount(30, "ar")).toBe("30");
    expect(formatCount(30, "ur")).toBe("30");
    expect(formatCount(30, "fa")).toBe("۳۰");
    expect(formatCount(30, "bn")).toBe("৩০");
  });

  it("splits a message around its value in any word order", () => {
    expect(around((email) => m.code_sent_to({ email }, { locale: "en" }))).toEqual([
      "We sent a code to ",
      ". It expires in 10 minutes.",
    ]);
    const [before, after] = around((app) => m.consent_title({ app }, { locale: "ja" }));
    expect(before + "Remy Sport" + after).toBe(
      m.consent_title({ app: "Remy Sport" }, { locale: "ja" }),
    );
  });

  it("asks Turnstile for its own language code, or the browser's where it has none", () => {
    expect(turnstileLanguage("th")).toBe("th-th");
    expect(turnstileLanguage("zh-HK")).toBe("zh-tw");
    expect(turnstileLanguage("sw")).toBe("auto");
  });
});

describe("places and devices in the page's language", () => {
  it("names the country in the page's language, and Tor in the words given", () => {
    expect(placeLabel({ city: "Bangkok", country: "TH" }, "en")).toBe("Bangkok, Thailand");
    expect(placeLabel({ city: "Bangkok", country: "TH" }, "th")).toBe("Bangkok, ไทย");
    expect(placeLabel({ country: "T1" }, "de", m.tor_network({}, { locale: "de" }))).toBe(
      m.tor_network({}, { locale: "de" }),
    );
    expect(placeLabel({ country: "T1" }, "en")).toBe("Tor network");
  });

  it("gives the browser and system apart, and deviceLabel still says it in English", () => {
    const mac =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    expect(deviceParts(mac)).toEqual({ browser: "Chrome", system: "macOS" });
    expect(deviceParts(null)).toEqual({ browser: null, system: null });
    expect(deviceLabel(mac)).toBe("Chrome on macOS");
  });
});
