/**
 * LIFO overlay stack so Escape, macOS/iPadOS `⌘[`, and Android hardware Back always close the
 * topmost sheet/dialog/confirm before navigating back.
 */
import { useEffect, useEffectEvent } from "react";
import { isAndroidApp } from "./native-feel";

interface OverlayEntry {
  close: () => void;
}

const stack: Array<OverlayEntry> = [];

export function pushOverlay(close: () => void): () => void {
  const entry: OverlayEntry = { close };
  stack.push(entry);
  return () => {
    const index = stack.lastIndexOf(entry);
    if (index !== -1) {
      stack.splice(index, 1);
    }
  };
}

export function overlayOpen(): boolean {
  return stack.length > 0;
}

export function closeTopOverlay(): boolean {
  const top = stack.at(-1);
  if (!top) {
    return false;
  }
  top.close();
  return true;
}

/** Registers an overlay while `isOpen` is true so Back / Escape closes it cleanly. */
export function useOverlay(isOpen: boolean, close: () => void): void {
  const onClose = useEffectEvent(() => close());

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }
    return pushOverlay(onClose);
  }, [isOpen]);
}

/**
 * Wires Escape (closes topmost overlay), `⌘[` (closes overlay, else calls `onBack`), and
 * Android hardware Back (`@capacitor/app` `backButton` listener when running inside Capacitor).
 */
export function useBackShortcuts(onBack?: () => void): void {
  const handleBack = useEffectEvent(() => onBack?.());
  const hasBack = Boolean(onBack);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && closeTopOverlay()) {
        event.preventDefault();
        return;
      }
      if (event.metaKey && event.key === "[") {
        if (closeTopOverlay()) {
          event.preventDefault();
          return;
        }
        if (hasBack) {
          event.preventDefault();
          handleBack();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);

    let removeAndroidListener: (() => void) | undefined;
    let active = true;
    if (isAndroidApp()) {
      void import("@capacitor/app")
        .then(({ App }) =>
          App.addListener("backButton", (event) => {
            if (closeTopOverlay()) {
              return;
            }
            if (hasBack) {
              handleBack();
              return;
            }
            if (event.canGoBack) {
              window.history.back();
              return;
            }
            void App.exitApp();
          }),
        )
        .then((handle) => {
          if (active) {
            removeAndroidListener = () => {
              void handle.remove();
            };
          } else {
            void handle.remove();
          }
        })
        .catch(() => undefined);
    }

    return () => {
      active = false;
      window.removeEventListener("keydown", onKeyDown);
      removeAndroidListener?.();
    };
  }, [hasBack]);
}
