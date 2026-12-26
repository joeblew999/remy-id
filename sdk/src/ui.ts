/**
 * Shared Remy App Shell (`@joeblew999/remy-id-client/ui`).
 * Import `@joeblew999/remy-id-client/ui.css` once in your app entry.
 */
export { RemyAppShell, RemyPageTitle, useCoversTabBar } from "./ui/RemyAppShell";
export type { RemyAppShellProps, ShellTab } from "./ui/RemyAppShell";
export { RemyConfirmHost, RemySheet, confirm } from "./ui/confirm";
export type { ConfirmOptions, RemySheetProps } from "./ui/confirm";
export {
  detectTarget,
  isAndroidApp,
  isIosApp,
  isNativeApp,
  useHydrated,
  useNativeFeel,
  useTarget,
} from "./ui/native-feel";
export type { PlatformTarget } from "./ui/native-feel";
export {
  closeTopOverlay,
  overlayOpen,
  pushOverlay,
  useBackShortcuts,
  useOverlay,
} from "./ui/overlays";
export { RemyToastHost, toast } from "./ui/toast";
export type { ToastKind } from "./ui/toast";
