// /consent's words in every language (server/lib/consent-text.ts): English equals src/lib/scopes.ts's
// consent text word for word, every scope that can reach a consent screen has its own words, and
// every language has them (tests/i18n-messages.test.ts checks the keys themselves).
import { describe, expect, it } from "vite-plus/test";
import { TRANSLATED_SCOPES, consentText } from "../server/lib/auth/consent-text";
import { locales } from "../server/lib/shared/locale";
import { BEARER_SCOPES, OIDC_SCOPES, consentFor } from "../server/lib/admin/scopes";

describe("consent text", () => {
  it("covers every scope an app or the MCP connector can ask for", () => {
    expect(new Set(TRANSLATED_SCOPES)).toEqual(new Set([...OIDC_SCOPES, ...BEARER_SCOPES]));
  });

  it("is src/lib/scopes.ts's English, word for word, on an English page", () => {
    for (const scope of TRANSLATED_SCOPES) {
      expect(consentText(scope, "en"), scope).toEqual(consentFor(scope));
    }
    expect(consentText("weird:scope", "en")).toEqual(consentFor("weird:scope"));
  });

  it("has its own words in every other language", () => {
    for (const locale of locales.filter((l) => l !== "en")) {
      for (const scope of TRANSLATED_SCOPES) {
        const english = consentText(scope, "en");
        const translated = consentText(scope, locale);
        expect(translated.detail, `${locale} ${scope}`).not.toBe(english.detail);
      }
    }
  });

  it("keeps an unknown scope's name and explains it in the page's language", () => {
    expect(consentText("weird:scope", "th").title).toBe("weird:scope");
    expect(consentText("weird:scope", "th").detail).not.toBe(
      consentText("weird:scope", "en").detail,
    );
  });
});
