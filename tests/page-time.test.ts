// Times on server-rendered pages (server/lib/page-time.ts): the server HTML and the browser's first
// (hydrating) render must show the same text, or React throws the server HTML away. Both render
// with useSyncExternalStore's server snapshot, so what renderToString shows is what hydration
// renders: here, the UTC stamp, whatever the time zone of the machine rendering it.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { usePageTime, utcStamp } from "../server/lib/shared/page-time";
import type { TimeValue } from "../server/lib/shared/page-time";

const AT = Date.UTC(2026, 11, 24, 15, 4, 30);
const savedTz = process.env.TZ;

afterEach(() => {
  process.env.TZ = savedTz;
});

function local(value: TimeValue): string {
  return value === null || value === undefined ? "—" : new Date(value).toLocaleString();
}

function Probe({ at }: { at: TimeValue }) {
  const time = usePageTime(local);
  return createElement("p", null, time(at));
}

function renderIn(timeZone: string, at: TimeValue): string {
  process.env.TZ = timeZone;
  return renderToString(createElement(Probe, { at }));
}

describe("usePageTime", () => {
  it("renders the same UTC stamp on the server in every time zone (what hydration renders too)", () => {
    const tokyo = renderIn("Asia/Tokyo", AT);
    expect(renderIn("America/Los_Angeles", AT)).toBe(tokyo);
    expect(tokyo).toBe("<p>2026-12-24 15:04 UTC</p>");
  });

  it("leaves no time to the page's own words for none", () => {
    expect(renderIn("UTC", null)).toBe("<p>—</p>");
  });
});

describe("utcStamp", () => {
  it("reads numbers, ISO strings and dates alike; nothing for a bad value", () => {
    const iso = new Date(AT).toISOString();
    expect(utcStamp(AT)).toBe("2026-12-24 15:04 UTC");
    expect(utcStamp(iso)).toBe("2026-12-24 15:04 UTC");
    expect(utcStamp(new Date(AT))).toBe("2026-12-24 15:04 UTC");
    expect(utcStamp("not a date")).toBe("");
    expect(utcStamp(undefined)).toBe("");
  });
});
