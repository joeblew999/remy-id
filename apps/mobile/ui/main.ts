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
import type { AppContract, Note, RegisteredDevice } from "../../contract";

declare const REMY_ID_ORIGIN: string;
declare const PROTECTED_API_ORIGIN: string;

const APP_BUNDLE_VERSION = "0.1.3";

// Confirm bundle booted cleanly so Capgo Updater does not roll back.
void CapacitorUpdater.notifyAppReady().catch(() => undefined);

const remyId = createRemyId({
  issuer: `${REMY_ID_ORIGIN}/api/auth`,
  clientId: "remy-id-demo-app",
  redirectUri: "net.ubuntusoftware.remyid.example:/oauth/callback",
  resource: "api://remy-id-demo",
});

// Typed oRPC client using the exact same contract as `apps/web` — zero raw fetch().
const rpc = createRemyRpcClient<AppContract>({
  origin: PROTECTED_API_ORIGIN,
  auth: remyId,
});

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const found = document.querySelector<T>(`#${id}`);
  if (!found) {
    throw new Error(`Missing #${id}`);
  }
  return found;
}

const banner = el("banner");
const netBadge = el("net");
const signedOutEl = el("signed-out");
const signedInEl = el("signed-in");
const userLabel = el("user-label");
const userSub = el("user-sub");
const tabNotes = el("tab-notes");
const tabDevice = el("tab-device");
const panelNotes = el("panel-notes");
const panelDevice = el("panel-device");
const noteForm = el<HTMLFormElement>("note-form");
const noteInput = el<HTMLInputElement>("note-input");
const notesEmpty = el("notes-empty");
const notesList = el("notes-list");
const devicesEmpty = el("devices-empty");
const devicesList = el("devices-list");
const deviceStatus = el("device-status");
const pluginPills = el("plugin-pills");

function haptic() {
  void Haptics.impact({ style: ImpactStyle.Light }).catch(() => undefined);
}

function showBanner(text: string, kind: "ok" | "error") {
  banner.textContent = text;
  banner.className = `banner show ${kind}`;
}

function clearBanner() {
  banner.className = "banner";
  banner.textContent = "";
}

function formatError(error: unknown): string {
  if (error instanceof RemyIdError) {
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

async function updateNetwork() {
  try {
    const status = await Network.getStatus();
    netBadge.textContent = status.connected ? `Online · ${status.connectionType}` : "Offline";
    netBadge.className = status.connected ? "badge" : "badge offline";
  } catch {
    netBadge.textContent = "Online";
  }
}

void updateNetwork();
void Network.addListener("networkStatusChange", () => {
  void updateNetwork();
}).catch(() => undefined);

function renderNotes(items: Array<Note>) {
  notesEmpty.classList.toggle("hidden", items.length > 0);
  const rows = items.map((item) => {
    const li = document.createElement("li");
    const span = document.createElement("span");
    span.textContent = item.text;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "small danger";
    del.textContent = "Delete";
    del.addEventListener("click", () => {
      haptic();
      void (async () => {
        try {
          await rpc.notes.delete({ id: item.id });
          renderNotes(await rpc.notes.list());
        } catch (error) {
          showBanner(formatError(error), "error");
        }
      })();
    });
    li.replaceChildren(span, del);
    return li;
  });
  notesList.replaceChildren(...rows);
}

function renderDevices(items: Array<RegisteredDevice>) {
  devicesEmpty.classList.toggle("hidden", items.length > 0);
  const rows = items.map((item) => {
    const li = document.createElement("li");
    const span = document.createElement("span");
    span.textContent = `${item.platform.toUpperCase()} · ${item.model}`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "small danger";
    del.textContent = "Remove";
    del.addEventListener("click", () => {
      haptic();
      void (async () => {
        try {
          await rpc.devices.remove({ id: item.id });
          renderDevices(await rpc.devices.list());
        } catch (error) {
          showBanner(formatError(error), "error");
        }
      })();
    });
    li.replaceChildren(span, del);
    return li;
  });
  devicesList.replaceChildren(...rows);
}

async function syncSignedInState() {
  const user = await remyId.currentUser().catch(() => null);
  if (!user) {
    signedInEl.classList.add("hidden");
    signedOutEl.classList.remove("hidden");
    return;
  }
  signedOutEl.classList.add("hidden");
  signedInEl.classList.remove("hidden");
  userLabel.textContent = user.email ?? user.name ?? "Signed in";
  userSub.textContent = `sub: ${user.sub}`;

  try {
    const [notes, devices] = await Promise.all([rpc.notes.list(), rpc.devices.list()]);
    renderNotes(notes);
    renderDevices(devices);
  } catch (error) {
    showBanner(`Could not load data: ${formatError(error)}`, "error");
  }
}

function setTab(tab: "notes" | "device") {
  haptic();
  tabNotes.classList.toggle("active", tab === "notes");
  tabDevice.classList.toggle("active", tab === "device");
  panelNotes.classList.toggle("hidden", tab !== "notes");
  panelDevice.classList.toggle("hidden", tab !== "device");
}

tabNotes.addEventListener("click", () => setTab("notes"));
tabDevice.addEventListener("click", () => setTab("device"));

async function signIn(provider?: "apple" | "google") {
  haptic();
  clearBanner();
  try {
    await remyId.signIn(provider ? { provider } : undefined);
    showBanner("Signed in.", "ok");
    await syncSignedInState();
  } catch (error) {
    showBanner(formatError(error), "error");
  }
}

el("email").addEventListener("click", () => void signIn());
el("apple").addEventListener("click", () => void signIn("apple"));
el("google").addEventListener("click", () => void signIn("google"));

el("out").addEventListener("click", () => {
  haptic();
  clearBanner();
  void (async () => {
    await remyId.signOut().catch(() => undefined);
    renderNotes([]);
    renderDevices([]);
    showBanner("Signed out.", "ok");
    await syncSignedInState();
  })();
});

noteForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = noteInput.value.trim();
  if (!text) {
    return;
  }
  haptic();
  clearBanner();
  void (async () => {
    try {
      await rpc.notes.create({ text });
      noteInput.value = "";
      void Keyboard.hide().catch(() => undefined);
      renderNotes(await rpc.notes.list());
    } catch (error) {
      showBanner(formatError(error), "error");
    }
  })();
});

el("push").addEventListener("click", () => {
  haptic();
  clearBanner();
  void (async () => {
    try {
      const info = await Device.getInfo();
      const platform: "ios" | "android" = info.platform === "ios" ? "ios" : "android";
      const perm = await PushNotifications.requestPermissions().catch(() => ({
        receive: "denied",
      }));
      const model = `${info.manufacturer} ${info.model}`.trim() || "Mobile";
      await rpc.devices.registerPush({
        platform,
        token: `device-${platform}-${model.replaceAll(/\s+/g, "-").toLowerCase()}`,
        model,
      });
      renderDevices(await rpc.devices.list());
      showBanner(`Device registered (push permission: ${perm.receive}).`, "ok");
    } catch (error) {
      showBanner(formatError(error), "error");
    }
  })();
});

el("biometric").addEventListener("click", () => {
  haptic();
  clearBanner();
  void (async () => {
    try {
      const available = await NativeBiometric.isAvailable();
      if (!available.isAvailable) {
        deviceStatus.textContent = "Biometrics not enrolled on this device.";
        return;
      }
      await NativeBiometric.verifyIdentity({
        reason: "Confirm your identity to unlock Remy App",
        title: "Biometric Unlock",
      });
      deviceStatus.textContent = "Face ID / Touch ID verified.";
      showBanner("Biometric check passed.", "ok");
    } catch (error) {
      deviceStatus.textContent = formatError(error);
      showBanner(formatError(error), "error");
    }
  })();
});

el("ota").addEventListener("click", () => {
  haptic();
  clearBanner();
  void (async () => {
    try {
      const info = await Device.getInfo();
      const platform: "ios" | "android" | "web" =
        info.platform === "ios" || info.platform === "android" ? info.platform : "web";
      const latest = await rpc.updates.latest({ platform, currentVersion: APP_BUNDLE_VERSION });
      deviceStatus.textContent = latest.updateAvailable
        ? `Update available: ${latest.latestVersion} (running ${APP_BUNDLE_VERSION})`
        : `Up to date on bundle ${APP_BUNDLE_VERSION}.`;
    } catch (error) {
      showBanner(formatError(error), "error");
    }
  })();
});

el("token").addEventListener("click", () => {
  haptic();
  clearBanner();
  void (async () => {
    try {
      await remyId.accessToken({ forceRefresh: true });
      deviceStatus.textContent = "Access token refreshed.";
      showBanner("Access token refreshed.", "ok");
    } catch (error) {
      showBanner(formatError(error), "error");
    }
  })();
});

async function runPluginCheck() {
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

  const pills: Array<HTMLElement> = [];
  const scannerOk =
    typeof CapacitorBarcodeScanner.scanBarcode === "function" &&
    Capacitor.isPluginAvailable("CapacitorBarcodeScanner");
  const addPill = (name: string, ok: boolean, detail?: string) => {
    const span = document.createElement("span");
    span.className = ok ? "pill" : "pill fail";
    span.textContent = ok ? `✓ ${name}` : `✗ ${name}${detail ? `: ${detail}` : ""}`;
    pills.push(span);
    pluginPills.replaceChildren(...pills);
  };
  addPill("QR Scanner", scannerOk);

  for (const [name, call] of Object.entries(calls)) {
    await call().then(
      () => addPill(name, true),
      (error: unknown) => addPill(name, false, formatError(error)),
    );
  }
}

el("plugins").addEventListener("click", () => {
  haptic();
  void runPluginCheck();
});

void syncSignedInState();
