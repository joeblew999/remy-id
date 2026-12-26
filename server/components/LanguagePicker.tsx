// The language picker (plans/languages.md): a plain native <select>, so it works with a keyboard,
// a screen reader and a phone's own picker. Picking remembers the language in this browser
// (src/lib/i18n.ts), lets the caller save it (the account's language, when signed in) and reloads
// the page in it.
import { Languages } from "lucide-react";
import { useId, useState } from "react";
import { m, pageLocale, rememberLocaleChoice } from "../lib/shared/i18n";
import type { Locale } from "../lib/shared/locale";
import { LOCALE_NAMES, directionOf, locales } from "../lib/shared/locale";
import { cn } from "../lib/shared/utils";

/**
 * The picker's order: each language by its own name, Latin script A–Z first, then the other
 * scripts. Fixed here, not sorted at runtime, so the server and the browser render the same list.
 */
export const PICKER_ORDER: ReadonlyArray<Locale> = [
  "id",
  "ms",
  "de",
  "en",
  "es",
  "tl",
  "fr",
  "it",
  "sw",
  "nl",
  "pl",
  "pt",
  "vi",
  "tr",
  "ru",
  "uk",
  "ar",
  "ur",
  "fa",
  "hi",
  "bn",
  "th",
  "ko",
  "ja",
  "zh",
  "zh-TW",
  "zh-HK",
];

// Every language exactly once, even if the project's list changes and this one is not updated.
const OPTIONS: ReadonlyArray<Locale> = [
  ...PICKER_ORDER.filter((l) => locales.includes(l)),
  ...locales.filter((l) => !PICKER_ORDER.includes(l)),
];

export function LanguagePicker({
  variant = "field",
  save,
  className,
}: {
  /** "compact": icon and select only (the top bar). "field": a labelled select (sign-in, account). */
  variant?: "compact" | "field";
  /**
   * Saves the choice beyond this browser (the account's language). If it fails, the top bar
   * switches anyway; the field stays and says so (the choice still applies in this browser).
   */
  save?: (locale: Locale) => Promise<void>;
  className?: string;
}) {
  const id = useId();
  const current = pageLocale();
  const [busy, setBusy] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  async function pick(value: string) {
    const locale = OPTIONS.find((l) => l === value);
    if (!locale || locale === current) {
      return;
    }
    setBusy(true);
    setSaveFailed(false);
    rememberLocaleChoice(locale);
    const saved = save
      ? await save(locale).then(
          () => true,
          () => false,
        )
      : true;
    if (!saved && variant === "field") {
      setBusy(false);
      setSaveFailed(true);
      return;
    }
    window.location.reload();
  }

  const select = (
    <select
      id={id}
      value={current}
      disabled={busy}
      aria-label={variant === "compact" ? m.language() : undefined}
      onChange={(e) => void pick(e.target.value)}
      className={cn(
        "cursor-pointer rounded-md border border-input bg-background text-foreground shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:cursor-default disabled:opacity-60",
        variant === "compact"
          ? "h-8 max-w-36 truncate border-transparent bg-transparent ps-1 pe-6 text-sm text-muted-foreground shadow-none hover:text-foreground"
          : "h-9 w-full max-w-xs px-3 text-base sm:text-sm",
      )}
    >
      {OPTIONS.map((locale) => (
        <option key={locale} value={locale} lang={locale} dir={directionOf(locale)}>
          {LOCALE_NAMES[locale]}
        </option>
      ))}
    </select>
  );

  if (variant === "compact") {
    return (
      <div className={cn("inline-flex items-center gap-1 text-muted-foreground", className)}>
        <Languages className="h-4 w-4 shrink-0" aria-hidden="true" />
        {select}
      </div>
    );
  }
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={id} className="text-sm font-medium">
        {m.language()}
      </label>
      {select}
      {saveFailed ? (
        <p role="alert" className="text-sm text-red-800">
          {m.language_save_failed()}
        </p>
      ) : null}
    </div>
  );
}
