import { createRoot } from "react-dom/client";
import { Stripe } from "@capacitor-community/stripe";
import {
  CapacitorBarcodeScanner,
  CapacitorBarcodeScannerTypeHint,
} from "@capacitor/barcode-scanner";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { Device } from "@capacitor/device";
import { Geolocation } from "@capacitor/geolocation";
import { Haptics, ImpactStyle, NotificationType } from "@capacitor/haptics";
import { Keyboard } from "@capacitor/keyboard";
import { Network } from "@capacitor/network";
import { PushNotifications } from "@capacitor/push-notifications";
import { Share } from "@capacitor/share";
import { SplashScreen } from "@capacitor/splash-screen";
import { StatusBar, Style } from "@capacitor/status-bar";
import { NativeBiometric } from "@capgo/capacitor-native-biometric";
import { CapacitorUpdater } from "@capgo/capacitor-updater";
import { createRemyId } from "@joeblew999/remy-id-client/capacitor";
import { createRemyRpcClient } from "@joeblew999/remy-id-client/rpc";
import type { AppContract } from "../../contract";
import "@joeblew999/remy-id-client/ui.css";
import { RemyApp } from "../../ui/RemyApp";
import type { NativeBridge, PluginCheckResult } from "../../ui/RemyApp";

declare const REMY_ID_ORIGIN: string;
declare const PROTECTED_API_ORIGIN: string;

const APP_BUNDLE_VERSION = "0.1.3";

void CapacitorUpdater.notifyAppReady().catch(() => undefined);

// Keep native StatusBar icons legible in both Light and Dark Mode.
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const syncStatusBar = (isDark: boolean) => {
  void StatusBar.setStyle({ style: isDark ? Style.Dark : Style.Light }).catch(() => undefined);
};
syncStatusBar(darkQuery.matches);
darkQuery.addEventListener("change", (event) => syncStatusBar(event.matches));

const remyId = createRemyId({
  issuer: `${REMY_ID_ORIGIN}/api/auth`,
  clientId: "remy-id-demo-app",
  redirectUri: "net.ubuntusoftware.remyid.example:/oauth/callback",
  resource: "api://remy-id-demo",
});

const rpc = createRemyRpcClient<AppContract>({
  origin: PROTECTED_API_ORIGIN,
  auth: remyId,
});

const nativeBridge: NativeBridge = {
  async signIn(options) {
    await remyId.signIn(options);
  },

  async signOut() {
    await remyId.signOut();
  },

  async currentUser() {
    const user = await remyId.currentUser().catch(() => null);
    if (!user) {
      return null;
    }
    return {
      sub: user.sub,
      label: user.email ?? user.name ?? "Signed in",
      accountUrl: `${REMY_ID_ORIGIN}/account`,
    };
  },

  async openAccount(url) {
    await Browser.open({ url });
  },

  async refreshToken() {
    await remyId.accessToken({ forceRefresh: true });
  },

  haptic(kind) {
    if (kind === "tap") {
      void Haptics.impact({ style: ImpactStyle.Light }).catch(() => undefined);
    } else {
      void Haptics.notification({
        type: kind === "ok" ? NotificationType.Success : NotificationType.Error,
      }).catch(() => undefined);
    }
  },

  async scanQr() {
    const result = await CapacitorBarcodeScanner.scanBarcode({
      hint: CapacitorBarcodeScannerTypeHint.ALL,
      scanInstructions: "Point camera at a QR code or barcode",
    });
    return result.ScanResult.trim() || null;
  },

  async getGpsCheckIn() {
    await Geolocation.requestPermissions().catch(() => undefined);
    const pos = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: 10_000,
    });
    return `Check-in @ ${pos.coords.latitude.toFixed(5)}, ${pos.coords.longitude.toFixed(5)} (±${Math.round(pos.coords.accuracy)}m)`;
  },

  async shareText(text) {
    await Share.share({ title: "Remy App Note", text, dialogTitle: "Share note" });
  },

  async registerPushDevice() {
    const info = await Device.getInfo();
    const platform: "ios" | "android" = info.platform === "ios" ? "ios" : "android";
    const perm = await PushNotifications.requestPermissions().catch(() => ({ receive: "denied" }));
    const model = `${info.manufacturer} ${info.model}`.trim() || "Mobile";
    return {
      platform,
      token: `device-${platform}-${model.replaceAll(/\s+/g, "-").toLowerCase()}`,
      model,
      permission: perm.receive,
    };
  },

  async verifyBiometric(reason) {
    const available = await NativeBiometric.isAvailable();
    if (!available.isAvailable) {
      return "Biometrics not enrolled on this device.";
    }
    await NativeBiometric.verifyIdentity({ reason, title: "Remy App" });
    return "Face ID / Touch ID verified.";
  },

  async checkApplePay() {
    await Stripe.initialize({ publishableKey: "pk_test_example" });
    await Stripe.isApplePayAvailable();
    return "Apple Pay hardware is ready on this iPhone.";
  },

  async checkOta(client) {
    const info = await Device.getInfo();
    const platform: "ios" | "android" | "web" =
      info.platform === "ios" || info.platform === "android" ? info.platform : "web";
    const [current, latest] = await Promise.all([
      CapacitorUpdater.current().catch(() => null),
      client.updates.latest({ platform, currentVersion: APP_BUNDLE_VERSION }),
    ]);
    const bundleId = current?.bundle.id ?? "builtin";
    return latest.updateAvailable
      ? `Update available: ${latest.latestVersion} (running ${APP_BUNDLE_VERSION}, bundle ${bundleId})`
      : `Up to date on v${APP_BUNDLE_VERSION} (bundle: ${bundleId}).`;
  },

  async checkAllPlugins() {
    const calls: Record<string, () => Promise<object | void>> = {
      Push: () => PushNotifications.checkPermissions(),
      Location: () => Geolocation.checkPermissions(),
      Share: () => Share.canShare(),
      Network: () => Network.getStatus(),
      Device: () => Device.getInfo(),
      Haptics: () => Haptics.impact({ style: ImpactStyle.Light }),
      Biometric: () => NativeBiometric.isAvailable(),
      Updater: () => CapacitorUpdater.current(),
      Stripe: () => Stripe.initialize({ publishableKey: "pk_test_example" }),
      StatusBar: () => StatusBar.getInfo(),
      SplashScreen: () => SplashScreen.hide(),
      Keyboard: () => Keyboard.hide(),
    };
    const results: Array<PluginCheckResult> = [
      {
        name: "QR Scanner",
        ok:
          typeof CapacitorBarcodeScanner.scanBarcode === "function" &&
          Capacitor.isPluginAvailable("CapacitorBarcodeScanner"),
      },
    ];
    for (const [name, call] of Object.entries(calls)) {
      await call().then(
        () => results.push({ name, ok: true }),
        (error: unknown) =>
          results.push({
            name,
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
          }),
      );
    }
    return results;
  },

  subscribeNetwork(onChange) {
    const update = () => {
      void Network.getStatus()
        .then((s) =>
          onChange({
            connected: s.connected,
            label: s.connected ? `Online · ${s.connectionType}` : "Offline",
          }),
        )
        .catch(() => undefined);
    };
    update();
    const handle = Network.addListener("networkStatusChange", update);
    return () => {
      void handle.then((h) => h.remove()).catch(() => undefined);
    };
  },
};

const rootEl = document.querySelector("#root");
if (rootEl) {
  createRoot(rootEl).render(<RemyApp rpc={rpc} native={nativeBridge} />);
}
