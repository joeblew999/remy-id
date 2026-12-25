/**
 * Sign in through Remy ID from a Capacitor app (iPhone and Android):
 *
 * ```ts
 * import { createRemyId } from "capacitor-remy-id";
 *
 * export const remyId = createRemyId({
 *   issuer: "https://id.example.com/api/auth",
 *   clientId: "notes-app",
 *   redirectUri: "com.example.notes:/oauth/callback",
 *   apple: true,
 *   google: { iosClientId: "…", webClientId: "…" },
 * });
 * await remyId.signIn({ provider: "google" });
 * ```
 *
 * Returns a typed `RemyId` client (`signIn`, `cancelSignIn`, `currentUser`, `accessToken`, `signOut`).
 */
import { SecureStorage } from "@aparajita/capacitor-secure-storage";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor, CapacitorHttp } from "@capacitor/core";
import { SocialLogin } from "@capgo/capacitor-social-login";
import { RemyIdError } from "../../js/src/index.js";
import type { Provider, RemyId } from "../../js/src/index.js";
import { createClient } from "./core.js";
import type { Credential, Phone, Settings } from "./core.js";

export { RemyIdError, isSignedOut } from "../../js/src/index.js";
export type {
  AccessTokenOptions,
  Provider,
  RemyId,
  RemyIdErrorCode,
  SignInOptions,
  SignOutResult,
  User,
} from "../../js/src/index.js";

export interface RemyIdSettings extends Settings {
  /** Apple's own sheet on iPhone. Needs the Sign in with Apple capability in Xcode. */
  apple?: boolean;
  /** Google's own button. Leave a platform's id out to use Remy ID's page there. */
  google?: {
    /** The Google client of the iPhone app. */
    iosClientId?: string;
    /** Remy ID's own Google web client: Android's Google sign-in asks for a token meant for it. */
    webClientId?: string;
  };
}

const STORAGE_KEY = "remy-id.session";
/** Android may say the tab closed just before it delivers the redirect that closed it. */
const REDIRECT_GRACE_MS = 1000;
const TIMEOUT_MS = 20_000;

/** The plugin keeps the provider's token in plain storage; Remy ID has used it by now. */
function dropProviderSession(provider: Provider): void {
  void SocialLogin.logout({ provider }).catch(() => undefined);
}

const nothing = () => undefined;

function onPhone(settings: RemyIdSettings): Phone {
  const platform = Capacitor.getPlatform();
  let ready: Promise<void> | null = null;
  let cancelPage: (() => void) | null = null;

  function hasNative(provider: Provider): boolean {
    if (provider === "apple") {
      return platform === "ios" && settings.apple === true;
    }
    return Boolean(
      platform === "ios"
        ? settings.google?.iosClientId
        : platform === "android" && settings.google?.webClientId,
    );
  }

  /** Once, before the first native button. A failure is tried again. */
  function initialize(): Promise<void> {
    ready ??= SocialLogin.initialize({
      ...(hasNative("google")
        ? {
            google:
              platform === "ios"
                ? { iOSClientId: settings.google?.iosClientId }
                : { webClientId: settings.google?.webClientId },
          }
        : null),
      // The one-time code goes to Remy ID, never through the plugin's own redirect.
      ...(hasNative("apple") ? { apple: { useProperTokenExchange: true, redirectUrl: "" } } : null),
    }).catch((error: unknown) => {
      ready = null;
      throw error;
    });
    return ready;
  }

  async function native(provider: Provider, nonceHash: string): Promise<Credential | null> {
    if (!hasNative(provider)) {
      return null;
    }
    try {
      await initialize();
      if (provider === "apple") {
        const { result } = await SocialLogin.login({
          provider: "apple",
          options: { nonce: nonceHash },
        });
        const code = "authorizationCode" in result ? result.authorizationCode : undefined;
        dropProviderSession("apple");
        if (!code || !("profile" in result)) {
          throw new RemyIdError("authorization", "Apple gave no code");
        }
        const { givenName, familyName } = result.profile as {
          givenName: string | null;
          familyName: string | null;
        };
        const name = [givenName, familyName].filter(Boolean).join(" ");
        return { provider, code, ...(name ? { name } : null) };
      }
      const { result } = await SocialLogin.login({
        provider: "google",
        options: { nonce: nonceHash },
      });
      const idToken = "idToken" in result ? result.idToken : null;
      dropProviderSession("google");
      if (!idToken) {
        throw new RemyIdError("authorization", "Google gave no ID token");
      }
      return { provider, idToken };
    } catch (error) {
      if (error instanceof RemyIdError) {
        throw error;
      }
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      const said = error instanceof Error ? error.message : String(error);
      // Android sends USER_CANCELLED; iOS only words it (Apple's code 1001, Google's -5).
      const cancelled = code === "USER_CANCELLED" || /cancell?ed|error 1001|error -5\b/i.test(said);
      throw new RemyIdError(cancelled ? "cancelled" : "authorization", said);
    }
  }

  async function openPage(url: string): Promise<string> {
    // Not Promise.withResolvers: iOS 16's web view doesn't have it.
    let resolve: (url: string) => void = nothing;
    let reject: (error: RemyIdError) => void = nothing;
    const promise = new Promise<string>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    // Closed before it is awaited (cancelSignIn while the sheet opens): not an unhandled rejection.
    promise.catch(() => undefined);
    const cancelled = () => reject(new RemyIdError("cancelled", "the sign-in page was closed"));
    cancelPage = cancelled;
    const listeners = await Promise.all([
      App.addListener("appUrlOpen", (event) => {
        if (event.url.toLowerCase().startsWith(settings.redirectUri.toLowerCase())) {
          resolve(event.url);
        }
      }),
      Browser.addListener("browserFinished", () => setTimeout(cancelled, REDIRECT_GRACE_MS)),
    ]);
    try {
      await Browser.open({ url }).catch((error: unknown) => {
        throw new RemyIdError("browser", error instanceof Error ? error.message : String(error));
      });
      return await promise;
    } finally {
      cancelPage = null;
      await Promise.all(listeners.map((listener) => listener.remove()));
      // Android's tab closes itself, and refuses this.
      await Browser.close().catch(() => undefined);
    }
  }

  // Capacitor's HTTP keeps cookies and sends them back, and Remy ID refuses a request that has
  // cookies but doesn't say where it comes from. So every request does.
  const { origin } = new URL(settings.issuer);
  const timeouts = { connectTimeout: TIMEOUT_MS, readTimeout: TIMEOUT_MS };
  return {
    // The phone's own HTTP, not the page's fetch: Remy ID needs no CORS rule for the app.
    get: (url, headers) => CapacitorHttp.get({ url, headers: { ...headers, origin }, ...timeouts }),
    postForm: (url, form) =>
      CapacitorHttp.post({
        url,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
          origin,
        },
        data: new URLSearchParams(form).toString(),
        ...timeouts,
      }),
    load: () => SecureStorage.getItem(STORAGE_KEY),
    save: (value) => SecureStorage.setItem(STORAGE_KEY, value),
    clear: () => SecureStorage.removeItem(STORAGE_KEY),
    openPage,
    closePage: () => {
      const open = cancelPage !== null;
      cancelPage?.();
      return Promise.resolve(open);
    },
    native,
    hasNative,
  };
}

/** Remy ID for this app. In a browser it refuses: the plugin's web storage is not encrypted. */
export function createRemyId(settings: RemyIdSettings): RemyId {
  if (!Capacitor.isNativePlatform()) {
    throw new RemyIdError("unsupported", "capacitor-remy-id runs in the iPhone and Android apps");
  }
  return createClient(settings, onPhone(settings));
}
