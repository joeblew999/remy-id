/**
 * Native-app feel & hydration-safe platform detection for Web, iOS, and Android.
 *
 * Ported from `remy-sport/src/platform/native-feel.ts` without any Tauri or app-specific coupling:
 * - Strips browser `contextmenu` inside native WebViews (keeps it in inputs, selections, and Web).
 * - Prevents pinch / double-tap zoom inside iOS WKWebView (and re-applies if Void rewrites `<head>`).
 * - Follows iOS Dynamic Type (`-apple-system-body` via ResizeObserver, clamped 0.85x–1.75x).
 */
import { useEffect, useSyncExternalStore } from "react";

export type PlatformTarget = "web" | "ios" | "android";

interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
}

declare global {
  interface Window {
    Capacitor?: CapacitorGlobal;
  }
}

function capacitorGlobal(): CapacitorGlobal | undefined {
  return typeof window === "undefined" ? undefined : window.Capacitor;
}

export function detectTarget(): PlatformTarget {
  const cap = capacitorGlobal();
  if (!cap?.isNativePlatform?.()) {
    return "web";
  }
  const platform = cap.getPlatform?.();
  if (platform === "ios") {
    return "ios";
  }
  if (platform === "android") {
    return "android";
  }
  return "web";
}

export function isNativeApp(): boolean {
  return detectTarget() !== "web";
}

export function isIosApp(): boolean {
  return detectTarget() === "ios";
}

export function isAndroidApp(): boolean {
  return detectTarget() === "android";
}

const subscribeNoop = () => () => undefined;

/** False during SSR & initial hydration; true immediately after client mount. */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeNoop,
    () => true,
    () => false,
  );
}

/** Hydration-safe platform target: `"web"` during SSR, then `"web" | "ios" | "android"`. */
export function useTarget(): PlatformTarget {
  return useHydrated() ? detectTarget() : "web";
}

const EDITABLE = "input, textarea, select, [contenteditable]";

function isElement(target: EventTarget | null): target is Element {
  return target !== null && "nodeType" in target && target.nodeType === Node.ELEMENT_NODE;
}

function fixedViewport(content: string): string {
  return content.includes("user-scalable")
    ? content
    : `${content}, maximum-scale=1, user-scalable=no`;
}

function applyViewport(): void {
  const meta = document.head.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (meta && meta.content !== fixedViewport(meta.content)) {
    meta.content = fixedViewport(meta.content);
  }
}

function holdViewport(): () => void {
  applyViewport();
  const observer = new MutationObserver(applyViewport);
  observer.observe(document.head, { childList: true });
  return () => observer.disconnect();
}

function followDynamicType(): () => void {
  const probe = document.createElement("span");
  probe.style.cssText = "font: -apple-system-body; position: absolute; visibility: hidden";
  probe.setAttribute("aria-hidden", "true");
  probe.textContent = "M";
  document.body.insertAdjacentElement("beforeend", probe);

  const root = document.documentElement.style;
  const apply = () => {
    const body = Number.parseFloat(getComputedStyle(probe).fontSize);
    const scale = body ? Math.min(1.75, Math.max(0.85, body / 17)) : 1;
    if (scale === 1) {
      root.removeProperty("font-size");
    } else {
      root.setProperty("font-size", `${16 * scale}px`);
    }
  };
  apply();

  const onVisible = () => {
    if (document.visibilityState === "visible") {
      apply();
    }
  };
  document.addEventListener("visibilitychange", onVisible);
  const resized = new ResizeObserver(apply);
  resized.observe(probe);

  return () => {
    resized.disconnect();
    document.removeEventListener("visibilitychange", onVisible);
    probe.remove();
    root.removeProperty("font-size");
  };
}

/** Applies native-app polish inside Capacitor WebViews while leaving Web browsers untouched. */
export function useNativeFeel(): void {
  useEffect(() => {
    if (!isNativeApp()) {
      return undefined;
    }
    const onContextMenu = (event: MouseEvent) => {
      if (isElement(event.target) && event.target.closest(EDITABLE)) {
        return;
      }
      if (String(window.getSelection() ?? "").trim()) {
        return;
      }
      event.preventDefault();
    };
    document.addEventListener("contextmenu", onContextMenu);
    const cleanups = isIosApp() ? [holdViewport(), followDynamicType()] : [];
    return () => {
      document.removeEventListener("contextmenu", onContextMenu);
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, []);
}
