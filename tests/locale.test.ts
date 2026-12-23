// How Remy ID picks a page's language (src/lib/locale.ts, plans/languages.md): a pick in this
// browser session, then the app's OIDC ui_locales, then an earlier pick, then the account's saved
// language, then Accept-Language, then English. Also which way each language reads, and the
// language of the sign-in page's API calls (the code email).
import { describe, expect, it } from "vite-plus/test";
import {
  LOCALE_COOKIE,
  LOCALE_NAMES,
  LOCALE_NOW_COOKIE,
  SIGNIN_LOCALE_COOKIE,
  acceptedLanguages,
  authRequestLocale,
  directionOf,
  locales,
  matchLocale,
  negotiateLocale,
  readCookie,
  requestSignals,
  savedLocale,
  uiLocalesList,
} from "../src/lib/locale";

function pageRequest(path: string, headers: Record<string, string> = {}) {
  return new Request(`http://localhost:5174${path}`, { headers });
}

describe("negotiateLocale: first match wins", () => {
  const all = {
    picked: "de",
    uiLocales: "fr",
    cookie: "ja",
    saved: "th",
    acceptLanguage: "es",
  };

  it("a pick in this browser session beats everything", () => {
    expect(negotiateLocale(all)).toEqual({ locale: "de", source: "picked" });
  });

  it("then the app's ui_locales", () => {
    expect(negotiateLocale({ ...all, picked: null })).toEqual({
      locale: "fr",
      source: "ui_locales",
    });
  });

  it("then an earlier pick in this browser", () => {
    expect(negotiateLocale({ ...all, picked: null, uiLocales: null })).toEqual({
      locale: "ja",
      source: "cookie",
    });
  });

  it("then the account's saved language", () => {
    expect(negotiateLocale({ ...all, picked: null, uiLocales: null, cookie: null })).toEqual({
      locale: "th",
      source: "saved",
    });
  });

  it("then Accept-Language", () => {
    expect(negotiateLocale({ acceptLanguage: "es-MX,es;q=0.9,en;q=0.8" })).toEqual({
      locale: "es",
      source: "accept-language",
    });
  });

  it("then English", () => {
    expect(negotiateLocale({})).toEqual({ locale: "en", source: "default" });
    expect(negotiateLocale({ acceptLanguage: "xx-YY, *" })).toEqual({
      locale: "en",
      source: "default",
    });
  });

  it("skips a signal that names no language of ours and falls through to the next", () => {
    expect(
      negotiateLocale({ picked: "klingon", uiLocales: "xx", cookie: "<script>", saved: "ko" }),
    ).toEqual({ locale: "ko", source: "saved" });
  });
});

describe("ui_locales (OIDC Core §3.1.2.1)", () => {
  it("is a space-separated list, most wanted first", () => {
    expect(uiLocalesList("  fr-CA  fr en ")).toEqual(["fr-CA", "fr", "en"]);
    expect(uiLocalesList(null)).toEqual([]);
  });

  it("uses the first tag we have, matching region and script variants", () => {
    expect(negotiateLocale({ uiLocales: "tlh fr-CA en" }).locale).toBe("fr");
    expect(negotiateLocale({ uiLocales: "zh-Hant-HK" }).locale).toBe("zh-HK");
    expect(negotiateLocale({ uiLocales: "zh-Hant" }).locale).toBe("zh-TW");
    expect(negotiateLocale({ uiLocales: "zh-Hans-SG" }).locale).toBe("zh");
    expect(negotiateLocale({ uiLocales: "pt-BR" }).locale).toBe("pt");
  });

  it("falls through when none of its tags is ours", () => {
    expect(negotiateLocale({ uiLocales: "tlh x-pirate", acceptLanguage: "th" })).toEqual({
      locale: "th",
      source: "accept-language",
    });
  });

  it("is read from the page's query, where Better Auth carries it through sign-in and consent", () => {
    const req = pageRequest(
      "/sign-in?client_id=remy-sport&scope=openid+profile&ui_locales=th+en&sig=abc",
      { "accept-language": "de" },
    );
    expect(negotiateLocale(requestSignals(req))).toEqual({ locale: "th", source: "ui_locales" });
  });
});

describe("requestSignals: cookies, header and the saved language", () => {
  it("reads both picker cookies and Accept-Language", () => {
    const req = pageRequest("/account", {
      cookie: `other=1; ${LOCALE_COOKIE}=ja; ${LOCALE_NOW_COOKIE}=ar`,
      "accept-language": "en-GB,en;q=0.9",
    });
    expect(requestSignals(req, "th")).toEqual({
      picked: "ar",
      uiLocales: null,
      cookie: "ja",
      saved: "th",
      acceptLanguage: "en-GB,en;q=0.9",
    });
    expect(negotiateLocale(requestSignals(req, "th")).locale).toBe("ar");
  });

  it("an earlier pick beats the account's saved language, which beats the browser", () => {
    expect(
      negotiateLocale(
        requestSignals(
          pageRequest("/", { cookie: `${LOCALE_COOKIE}=vi`, "accept-language": "fr" }),
          "th",
        ),
      ).locale,
    ).toBe("vi");
    expect(
      negotiateLocale(requestSignals(pageRequest("/", { "accept-language": "fr" }), "th")).locale,
    ).toBe("th");
  });
});

describe("Accept-Language", () => {
  it("honours quality values and keeps header order on ties", () => {
    expect(acceptedLanguages("en;q=0.5, th;q=0.9, ja")).toEqual(["ja", "th", "en"]);
    expect(acceptedLanguages("fr, de")).toEqual(["fr", "de"]);
  });

  it("drops *, q=0 and empty parts", () => {
    expect(acceptedLanguages("*, de;q=0, , it;q=0.1")).toEqual(["it"]);
    expect(acceptedLanguages(undefined)).toEqual([]);
  });

  it("matches like Remy Sport: full tag, Chinese by script, language-region, language", () => {
    expect(matchLocale("th-TH")).toBe("th");
    expect(matchLocale("zh-TW")).toBe("zh-TW");
    expect(matchLocale("zh-Hant-TW")).toBe("zh-TW");
    expect(matchLocale("zh-MO")).toBe("zh-HK");
    expect(matchLocale("zh-CN")).toBe("zh");
    expect(matchLocale("ZH-hk")).toBe("zh-HK");
    expect(matchLocale("en_US")).toBe("en");
    expect(matchLocale("he")).toBeUndefined();
    expect(matchLocale("")).toBeUndefined();
  });
});

describe("direction", () => {
  it("Arabic, Persian and Urdu read right to left; the rest left to right", () => {
    const rtl = locales.filter((l) => directionOf(l) === "rtl");
    expect(rtl).toEqual(["ar", "ur", "fa"]);
    expect(directionOf("ar-EG")).toBe("rtl");
    expect(directionOf("en")).toBe("ltr");
    expect(directionOf("th")).toBe("ltr");
  });
});

describe("the language list", () => {
  it("is Remy Sport's 27, English first fallback, each named in its own language", () => {
    expect(locales).toHaveLength(27);
    expect(locales).toContain("en");
    for (const locale of locales) {
      expect(LOCALE_NAMES[locale]?.trim(), locale).toBeTruthy();
    }
    expect(new Set(Object.keys(LOCALE_NAMES))).toEqual(new Set(locales));
    expect(Object.keys(LOCALE_NAMES)).toHaveLength(locales.length);
  });
});

describe("authRequestLocale: the language of the sign-in page's API calls", () => {
  it("is the page's language when the page handed it over", () => {
    const headers = new Headers({
      cookie: `${SIGNIN_LOCALE_COOKIE}=th; ${LOCALE_COOKIE}=de`,
      "accept-language": "fr",
    });
    expect(authRequestLocale(headers)).toBe("th");
  });

  it("otherwise the picks, then Accept-Language, then English", () => {
    expect(authRequestLocale(new Headers({ cookie: `${LOCALE_COOKIE}=de` }))).toBe("de");
    expect(
      authRequestLocale(new Headers({ cookie: `${LOCALE_NOW_COOKIE}=ko; ${LOCALE_COOKIE}=de` })),
    ).toBe("ko");
    expect(authRequestLocale(new Headers({ "accept-language": "ar-SA,ar;q=0.9" }))).toBe("ar");
    expect(authRequestLocale(new Headers())).toBe("en");
    expect(authRequestLocale(null)).toBe("en");
  });

  it("ignores a handed-over value that is not one of ours", () => {
    expect(
      authRequestLocale(
        new Headers({ cookie: `${SIGNIN_LOCALE_COOKIE}=xx`, "accept-language": "pl" }),
      ),
    ).toBe("pl");
  });
});

describe("cookies and saved values", () => {
  it("reads one cookie, decoding it", () => {
    expect(readCookie("a=1; remy_locale=zh-TW; b=2", "remy_locale")).toBe("zh-TW");
    expect(readCookie("remy_locale_now=fa", "remy_locale")).toBeUndefined();
    expect(readCookie("x=%E0%B8%A0", "x")).toBe("ภ");
    expect(readCookie(null, "x")).toBeUndefined();
  });

  it("a saved language must be one of ours, in its canonical casing", () => {
    expect(savedLocale("zh-hk")).toBe("zh-HK");
    expect(savedLocale("th")).toBe("th");
    expect(savedLocale("xx")).toBeNull();
    expect(savedLocale(42)).toBeNull();
    expect(savedLocale(null)).toBeNull();
  });
});
