import { Stripe } from "@capacitor-community/stripe";
import { CapacitorBarcodeScanner } from "@capacitor/barcode-scanner";
import { Capacitor } from "@capacitor/core";
import { Geolocation } from "@capacitor/geolocation";
import { Keyboard } from "@capacitor/keyboard";
import { PushNotifications } from "@capacitor/push-notifications";
import { Share } from "@capacitor/share";
import { SplashScreen } from "@capacitor/splash-screen";
import { StatusBar } from "@capacitor/status-bar";
import { RemyIdError, createRemyId } from "@joeblew999/remy-id-client/capacitor";
import { createRemyRpcClient } from "@joeblew999/remy-id-client/rpc";
import type { AppContract } from "../../contract";

/** Set by the build (package.json): the Remy ID server and protected API origins. */
declare const REMY_ID_ORIGIN: string;
declare const PROTECTED_API_ORIGIN: string;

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

async function show(work: Work): Promise<void> {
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
  const me = await rpc.me();
  const notes = await rpc.notes.list();
  return { me, notes };
});
button("note", async () => {
  const created = await rpc.notes.create({
    text: `Saved from mobile at ${new Date().toISOString()}`,
  });
  return { created, total: (await rpc.notes.list()).length };
});
button("out", () => remyId.signOut());
/** Calls into each plugin's native half, without asking the person for a permission. */
async function checkPlugins(): Promise<Record<string, string>> {
  const calls: Record<string, () => Promise<object | void>> = {
    push: () => PushNotifications.checkPermissions(),
    location: () => Geolocation.checkPermissions(),
    share: () => Share.canShare(),
    // A made-up publishable key: this only starts the SDK.
    stripe: () => Stripe.initialize({ publishableKey: "pk_test_example" }),
    statusBar: () => StatusBar.getInfo(),
    splashScreen: () => SplashScreen.hide(),
    keyboard: () => Keyboard.hide(),
  };
  const found: Record<string, string> = {
    // Its only call opens the camera.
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
