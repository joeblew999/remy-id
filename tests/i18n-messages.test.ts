// Every language has every message, with the same placeholders as English (plans/languages.md).
//
// Paraglide compiles a missing translation into a silent fall back to English, so the build alone
// never notices one: this test does. It also holds the languages to Remy Sport's list, so a person
// meets the same languages in both products.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

const ROOT = new URL("../", import.meta.url);

const SettingsSchema = z.object({ baseLocale: z.string(), locales: z.array(z.string()) });
/** A messages file: flat key → text (the "$schema" entry is text too). */
const MessagesSchema = z.record(z.string(), z.string());

function settings(): z.infer<typeof SettingsSchema> {
  return SettingsSchema.parse(
    JSON.parse(readFileSync(new URL("project.inlang/settings.json", ROOT), "utf8")),
  );
}

/** A locale's messages without the "$schema" entry. */
function messages(locale: string): Map<string, string> {
  const raw = MessagesSchema.parse(
    JSON.parse(readFileSync(new URL(`messages/${locale}.json`, ROOT), "utf8")),
  );
  return new Map(Object.entries(raw).filter(([key]) => key !== "$schema"));
}

/** The {placeholders} in a message, sorted, so word order may differ between languages. */
function placeholders(text: string): Array<string> {
  return [...text.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((match) => match[1] ?? "").sort();
}

const { baseLocale, locales } = settings();
const source = messages(baseLocale);

/** Remy Sport's languages (its project.inlang/settings.json), in its order. */
const REMY_SPORT_LOCALES = [
  "th",
  "en",
  "ja",
  "zh",
  "es",
  "pt",
  "id",
  "fr",
  "tl",
  "vi",
  "ko",
  "de",
  "ru",
  "tr",
  "it",
  "pl",
  "uk",
  "hi",
  "ar",
  "ms",
  "bn",
  "zh-TW",
  "zh-HK",
  "ur",
  "fa",
  "sw",
  "nl",
];

describe("messages", () => {
  it("offers Remy Sport's languages, with English as the source", () => {
    expect(baseLocale).toBe("en");
    expect(locales).toEqual(REMY_SPORT_LOCALES);
  });

  it("English has messages, each a non-empty string", () => {
    expect(source.size).toBeGreaterThan(50);
    for (const [key, text] of source) {
      expect(text.trim().length > 0, key).toBe(true);
    }
  });

  for (const locale of locales.filter((l) => l !== baseLocale)) {
    describe(locale, () => {
      const translated = messages(locale);

      it("has every message, and nothing English does not", () => {
        const missing = [...source.keys()].filter((key) => !translated.has(key));
        const extra = [...translated.keys()].filter((key) => !source.has(key));
        expect({ missing, extra }).toEqual({ missing: [], extra: [] });
      });

      it("every message is a non-empty string with English's placeholders", () => {
        const wrong: Array<string> = [];
        for (const [key, english] of source) {
          const text = translated.get(key);
          if (text === undefined) {
            continue;
          }
          if (!text.trim()) {
            wrong.push(`${key}: empty`);
          } else if (placeholders(text).join() !== placeholders(english).join()) {
            wrong.push(
              `${key}: {${placeholders(text).join("}, {")}} ≠ {${placeholders(english).join("}, {")}}`,
            );
          }
        }
        expect(wrong).toEqual([]);
      });
    });
  }
});
