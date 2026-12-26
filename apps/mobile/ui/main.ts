import { Stripe } from "@capacitor-community/stripe";
import {
  CapacitorBarcodeScanner,
  CapacitorBarcodeScannerTypeHint,
} from "@capacitor/barcode-scanner";
import { Capacitor } from "@capacitor/core";
import { Device } from "@capacitor/device";
import { Geolocation } from "@capacitor/geolocation";
import { Haptics, ImpactStyle, NotificationType } from "@capacitor/haptics";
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
const lockToggle = el("lock-toggle");
const lockedPanel = el("locked-panel");
const unlockedBody = el("unlocked-body");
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

let locked = false;

function tapHaptic() {
  void Haptics.impact({ style: ImpactStyle.Light }).catch(() => undefined);
}

function notifyHaptic(ok: boolean) {
  void Haptics.notification({
    type: ok ? NotificationType.Success : NotificationType.Error,
  }).catch(() => undefined);
}

function showBanner(text: string, kind: "ok" | "error") {
  banner.textContent = text;
  banner.className = `banner show ${kind}`;
  notifyHaptic(kind === "ok");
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

function setLocked(next: boolean) {
  locked = next;
  lockedPanel.classList.toggle("hidden", !locked);
  unlockedBody.classList.toggle("hidden", locked);
  lockToggle.textContent = locked ? "Unlock" : "Lock";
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

    const btns = document.createElement("div");
    btns.className = "note-btns";

    const share = document.createElement("button");
    share.type = "button";
    share.className = "small";
    share.textContent = "Share";
    share.addEventListener("click", () => {
      tapHaptic();
      void Share.share({
        title: "Remy App Note",
        text: item.text,
        dialogTitle: "Share note",
      }).catch((error: unknown) => {
        showBanner(formatError(error), "error");
      });
    });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "small danger";
    del.textContent = "Delete";
    del.addEventListener("click", () => {
      tapHaptic();
      void (async () => {
        try {
          await rpc.notes.delete({ id: item.id });
          renderNotes(await rpc.notes.list());
        } catch (error) {
          showBanner(formatError(error), "error");
        }
      })();
    });

    btns.replaceChildren(share, del);
    li.replaceChildren(span, btns);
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
      tapHaptic();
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
    setLocked(false);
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
  tapHaptic();
  tabNotes.classList.toggle("active", tab === "notes");
  tabDevice.classList.toggle("active", tab === "device");
  panelNotes.classList.toggle("hidden", tab !== "notes");
  panelDevice.classList.toggle("hidden", tab !== "device");
}

tabNotes.addEventListener("click", () => setTab("notes"));
tabDevice.addEventListener("click", () => setTab("device"));

async function unlockWithFaceId() {
  tapHaptic();
  clearBanner();
  try {
    const available = await NativeBiometric.isAvailable();
    if (!available.isAvailable) {
      setLocked(false);
      showBanner("Biometrics not enrolled on this device — unlocked.", "ok");
      return;
    }
    await NativeBiometric.verifyIdentity({
      reason: "Unlock your Remy App notes",
      title: "Unlock Remy App",
    });
    setLocked(false);
    showBanner("Unlocked with Face ID / Touch ID.", "ok");
  } catch (error) {
    showBanner(formatError(error), "error");
  }
}

lockToggle.addEventListener("click", () => {
  if (locked) {
    void unlockWithFaceId();
  } else {
    tapHaptic();
    setLocked(true);
  }
});
el("unlock-btn").addEventListener("click", () => void unlockWithFaceId());

async function signIn(provider?: "apple" | "google") {
  tapHaptic();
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
el("other").addEventListener("click", () => {
  tapHaptic();
  clearBanner();
  void (async () => {
    try {
      await remyId.signIn({ prompt: "login" });
      showBanner("Signed in.", "ok");
      await syncSignedInState();
    } catch (error) {
      showBanner(formatError(error), "error");
    }
  })();
});

el("out").addEventListener("click", () => {
  tapHaptic();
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
  tapHaptic();
  clearBanner();
  void (async () => {
    try {
      await rpc.notes.create({ text });
      noteInput.value = "";
      void Keyboard.hide().catch(() => undefined);
      renderNotes(await rpc.notes.list());
      showBanner("Saved to Void D1.", "ok");
    } catch (error) {
      showBanner(formatError(error), "error");
    }
  })();
});

// Interactive QR / Barcode Scanner -> saves directly into Void D1
el("scan-qr").addEventListener("click", () => {
  tapHaptic();
  clearBanner();
  void (async () => {
    try {
      const result = await CapacitorBarcodeScanner.scanBarcode({
        hint: CapacitorBarcodeScannerTypeHint.ALL,
        scanInstructions: "Point camera at a QR code or barcode",
      });
      const scanned = result.ScanResult.trim();
      if (!scanned) {
        return;
      }
      await rpc.notes.create({ text: `QR: ${scanned.slice(0, 260)}` });
      renderNotes(await rpc.notes.list());
      showBanner(`Scanned & saved: ${scanned.slice(0, 60)}`, "ok");
    } catch (error) {
      showBanner(formatError(error), "error");
    }
  })();
});

// Interactive GPS Check-in -> saves real lat/lng into Void D1
el("gps-checkin").addEventListener("click", () => {
  tapHaptic();
  clearBanner();
  void (async () => {
    try {
      await Geolocation.requestPermissions().catch(() => undefined);
      const pos = await Geolocation.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: 10_000,
      });
      const lat = pos.coords.latitude.toFixed(5);
      const lng = pos.coords.longitude.toFixed(5);
      const acc = Math.round(pos.coords.accuracy);
      await rpc.notes.create({ text: `Check-in @ ${lat}, ${lng} (±${acc}m)` });
      renderNotes(await rpc.notes.list());
      showBanner(`Checked in at ${lat}, ${lng}`, "ok");
    } catch (error) {
      showBanner(formatError(error), "error");
    }
  })();
});

el("push").addEventListener("click", () => {
  tapHaptic();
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
      showBanner(`Device registered (push: ${perm.receive}).`, "ok");
    } catch (error) {
      showBanner(formatError(error), "error");
    }
  })();
});

// Interactive Stripe Apple Pay hardware check
el("apple-pay").addEventListener("click", () => {
  tapHaptic();
  clearBanner();
  void (async () => {
    try {
      await Stripe.initialize({ publishableKey: "pk_test_example" });
      await Stripe.isApplePayAvailable();
      deviceStatus.textContent = "Apple Pay hardware is available on this iPhone.";
      showBanner("Apple Pay ready on this device.", "ok");
    } catch (error) {
      deviceStatus.textContent = `Apple Pay check: ${formatError(error)}`;
      showBanner(formatError(error), "error");
    }
  })();
});

el("biometric").addEventListener("click", () => {
  tapHaptic();
  clearBanner();
  void (async () => {
    try {
      const available = await NativeBiometric.isAvailable();
      if (!available.isAvailable) {
        deviceStatus.textContent = "Biometrics not enrolled on this device.";
        return;
      }
      await NativeBiometric.verifyIdentity({
        reason: "Confirm your identity in Remy App",
        title: "Biometric Verification",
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
  tapHaptic();
  clearBanner();
  void (async () => {
    try {
      const info = await Device.getInfo();
      const platform: "ios" | "android" | "web" =
        info.platform === "ios" || info.platform === "android" ? info.platform : "web";
      const [current, latest] = await Promise.all([
        CapacitorUpdater.current().catch(() => null),
        rpc.updates.latest({ platform, currentVersion: APP_BUNDLE_VERSION }),
      ]);
      const bundleId = current?.bundle.id ?? "builtin";
      deviceStatus.textContent = latest.updateAvailable
        ? `Update available: ${latest.latestVersion} (running ${APP_BUNDLE_VERSION}, bundle ${bundleId})`
        : `Up to date on v${APP_BUNDLE_VERSION} (bundle: ${bundleId}).`;
      showBanner(deviceStatus.textContent, "ok");
    } catch (error) {
      showBanner(formatError(error), "error");
    }
  })();
});

el("token").addEventListener("click", () => {
  tapHaptic();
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
  tapHaptic();
  void runPluginCheck();
});

void syncSignedInState();
