import { describe, expect, test } from "bun:test";
import { closeTopOverlay, overlayOpen, pushOverlay } from "./overlays";

describe("overlay stack (sdk/src/ui/overlays.ts)", () => {
  test("closes overlays in LIFO order and cleans up on release", () => {
    const events: Array<string> = [];
    expect(overlayOpen()).toBe(false);
    expect(closeTopOverlay()).toBe(false);

    const releaseFirst = pushOverlay(() => events.push("first"));
    const releaseSecond = pushOverlay(() => events.push("second"));
    expect(overlayOpen()).toBe(true);

    expect(closeTopOverlay()).toBe(true);
    expect(events).toEqual(["second"]);

    releaseSecond();
    expect(closeTopOverlay()).toBe(true);
    expect(events).toEqual(["second", "first"]);

    releaseFirst();
    expect(overlayOpen()).toBe(false);
    expect(closeTopOverlay()).toBe(false);
  });
});
