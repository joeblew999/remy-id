// A session's browser and system in words a person recognises ("Chrome on macOS"), for /account.
//
// Deliberately coarse: user-agent sniffing is unreliable, and the only question here is "does this
// look like one of mine, or something to revoke". An honest "Unknown device" beats a confident wrong
// guess, so anything unrecognised says so instead of being forced into the nearest match.

// Order matters: Edge and Opera also say "Chrome", Chrome on iOS says "CriOS", and every Chromium
// browser says "Safari". The more specific tokens come first.
const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"],
  [/\bOPR\/|\bOpera\//, "Opera"],
  [/\bSamsungBrowser\//, "Samsung Internet"],
  [/\bCriOS\//, "Chrome"],
  [/\bFxiOS\//, "Firefox"],
  [/\bFirefox\//, "Firefox"],
  [/\b(?:Headless)?Chrome\//, "Chrome"],
  [/\bSafari\//, "Safari"],
  // Signed in by a program rather than a browser (the admin CLI runs on Bun).
  [/\bcurl\//, "curl"],
  [/^Bun\//, "Bun script"],
  [/^node\b|\bundici\b/i, "Node.js script"],
];

// iPhone and iPad before macOS: their user agents say "like Mac OS X".
const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bAndroid\b/, "Android"],
  [/\biPhone\b/, "iPhone"],
  [/\biPad\b/, "iPad"],
  [/\bMac OS X\b|\bMacintosh\b/, "macOS"],
  [/\bWindows\b/, "Windows"],
  [/\bCrOS\b/, "ChromeOS"],
  [/\bLinux\b/, "Linux"],
];

function firstMatch(ua: string, table: ReadonlyArray<readonly [RegExp, string]>): string | null {
  for (const [re, name] of table) {
    if (re.test(ua)) {
      return name;
    }
  }
  return null;
}

/** The browser and system names alone, for a page that says "on" in its own language. */
export function deviceParts(userAgent: string | null | undefined): {
  browser: string | null;
  system: string | null;
} {
  const ua = userAgent?.trim() ?? "";
  return {
    browser: ua ? firstMatch(ua, BROWSERS) : null,
    system: ua ? firstMatch(ua, SYSTEMS) : null,
  };
}

/** "Chrome on macOS", "Safari on iPhone", "Firefox", "Android", or "Unknown device". */
export function deviceLabel(userAgent: string | null | undefined): string {
  const { browser, system } = deviceParts(userAgent);
  if (browser && system) {
    return `${browser} on ${system}`;
  }
  return browser ?? system ?? "Unknown device";
}
