import { Stripe } from "@capacitor-community/stripe";
import { CapacitorBarcodeScanner } from "@capacitor/barcode-scanner";
import { Capacitor } from "@capacitor/core";
import { Device } from "@capacitor/device";
import { Geolocation } from "@capacitor/geolocation";
import { Haptics, ImpactStyle } from "@capacitor/haptics";
import { Keyboard } from "@capacitor/keyboard";
import { Network } from "@capacitor/network";
import { PushNotifications } from "@capacitor/push-notifications";
import { Share } from "@capacitor/share";
import { SplashScreen } from "@capacitor/splash-screen";
import { StatusBar } from "@capacitor/status-bar";
import { NativeBiometric } from "@capgo/capacitor-native-biometric";
import { CapacitorUpdater } from "@capgo/capacitor-updater";
import { RemyIdError, createRemyId } from "@joeblew999/remy-id-client/capacitor";
import { createRemyRpcClient } from "@joeblew999/remy-id-client/rpc";
import type { AppContract } from "../../contract";

/** Set by the build (package.json): the Remy ID server and Void app origins. */
declare const REMY_ID_ORIGIN: string;
declare const PROTECTED_API_ORIGIN: string;

const APP_BUNDLE_VERSION = "0.1.3";

// Tell Capgo Updater the current bundle booted cleanly (prevents automatic rollback).
void CapacitorUpdater.notifyAppReady().catch(() => undefined);

// An Android emulator reaches a local server after `adb reverse tcp:5174 tcp:5174`.
const remyId = createRemyId({
  issuer: `${REMY_ID_ORIGIN}/api/auth`,
  clientId: "remy-id-demo-app",
  redirectUri: "net.ubuntusoftware.remyid.example:/oauth/callback",
  resource: "api://remy-id-demo",
  // Native buttons: `apple: true`, and `google: { iosClientId, webClientId }`.
});

// Typed oRPC client using the exact same contract as `apps/web` — zero raw fetch().
const rpc = createRemyRpcClient<AppContract>({
  origin: PROTECTED_API_ORIGIN,
  auth: remyId,
});

type Work = () => Promise<object>;

function element(id: string): Element {
  const found = document.querySelector(`#${id}`);
  if (!found) {
    throw new Error(`no #${id} on the page`);
  }
  return found;
}

const log = element("log");
const netBadge = element("net");

async function updateNetworkBadge(): Promise<void> {
  try {
    const status = await Network.getStatus();
    netBadge.textContent = status.connected ? `Online (${status.connectionType})` : "Offline";
  } catch {
    netBadge.textContent = "Network: unknown";
  }
}

void updateNetworkBadge();
void Network.addListener("networkStatusChange", () => {
  void updateNetworkBadge();
}).catch(() => undefined);

async function show(work: Work): Promise<void> {
  void Haptics.impact({ style: ImpactStyle.Light }).catch(() => undefined);
  log.textContent = "Working…";
  try {
    log.textContent = JSON.stringify(await work(), null, 2);
  } catch (error) {
    log.textContent =
      error instanceof RemyIdError ? `${error.code}: ${error.message}` : String(error);
  }
}

function button(id: string, work: Work): void {
  element(id).addEventListener("click", () => void show(work));
}

const signedIn = async () => ({ signedIn: await remyId.currentUser() });

button("google", () => remyId.signIn({ provider: "google" }));
button("apple", () => remyId.signIn({ provider: "apple" }));
button("email", () => remyId.signIn());
button("other", () => remyId.signIn({ prompt: "login" }));
button("token", async () => {
  await remyId.accessToken({ forceRefresh: true });
  return { refreshed: true, ...(await signedIn()) };
});
button("api", async () => {
  const [me, notes, devices] = await Promise.all([rpc.me(), rpc.notes.list(), rpc.devices.list()]);
  return { me, notes, devices };
});
button("note", async () => {
  const created = await rpc.notes.create({
    text: `Saved from mobile at ${new Date().toISOString()}`,
  });
  return { created, total: (await rpc.notes.list()).length };
});
button("push", async () => {
  const info = await Device.getInfo();
  const platform: "ios" | "android" = info.platform === "ios" ? "ios" : "android";
  const perm = await PushNotifications.checkPermissions();
  const registered = await rpc.devices.registerPush({
    platform,
    token: `device-${platform}-${info.model.replaceAll(/\s+/g, "-").toLowerCase()}`,
    model: `${info.manufacturer} ${info.model}`.trim(),
  });
  return { permission: perm.receive, registered };
});
button("biometric", async () => {
  const available = await NativeBiometric.isAvailable();
  if (!available.isAvailable) {
    return { available: false, reason: "Biometrics not configured on this device/simulator" };
  }
  await NativeBiometric.verifyIdentity({
    reason: "Confirm your identity to unlock Remy App",
    title: "Biometric Unlock",
  });
  return { verified: true, biometryType: available.biometryType };
});
button("ota", async () => {
  const info = await Device.getInfo();
  const platform: "ios" | "android" | "web" =
    info.platform === "ios" || info.platform === "android" ? info.platform : "web";
  const [current, latest] = await Promise.all([
    CapacitorUpdater.current().catch(() => null),
    rpc.updates.latest({ platform, currentVersion: APP_BUNDLE_VERSION }),
  ]);
  return { current, latest };
});
button("out", () => remyId.signOut());

/** Calls into each plugin's native half without prompting the user for permissions. */
async function checkPlugins(): Promise<Record<string, string>> {
  const calls: Record<string, () => Promise<object | void>> = {
    push: () => PushNotifications.checkPermissions(),
    location: () => Geolocation.checkPermissions(),
    share: () => Share.canShare(),
    network: () => Network.getStatus(),
    device: () => Device.getInfo(),
    haptics: () => Haptics.impact({ style: ImpactStyle.Light }),
    biometric: () => NativeBiometric.isAvailable(),
    updater: () => CapacitorUpdater.current(),
    stripe: () => Stripe.initialize({ publishableKey: "pk_test_example" }),
    statusBar: () => StatusBar.getInfo(),
    splashScreen: () => SplashScreen.hide(),
    keyboard: () => Keyboard.hide(),
  };
  const found: Record<string, string> = {
    scanner:
      typeof CapacitorBarcodeScanner.scanBarcode === "function" &&
      Capacitor.isPluginAvailable("CapacitorBarcodeScanner")
        ? "ok (installed)"
        : "MISSING",
  };
  for (const [name, call] of Object.entries(calls)) {
    found[name] = await call().then(
      () => "ok",
      (error: unknown) => `FAILED ${String(error)}`,
    );
  }
  return found;
}

button("plugins", checkPlugins);
void show(signedIn);
