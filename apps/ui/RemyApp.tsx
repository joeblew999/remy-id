/**
 * Shared Remy App rendered identically on BOTH Web (`apps/web`, Void) and Mobile (`apps/mobile`, Capacitor 9).
 *
 * Zero duplicate UI code: both platforms share `<RemyAppShell>`, the typed `AppContract` oRPC client,
 * Notes (Void D1), Push Devices (Void D1), and Account/Sign-out. Mobile additionally passes native
 * Capacitor handlers (QR Scan, GPS Check-in, Native Share, Face ID Lock, Push, Apple Pay, Capgo OTA).
 */
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import {
  Check,
  CreditCard,
  ExternalLink,
  Fingerprint,
  Lock,
  LogOut,
  MapPin,
  QrCode,
  RefreshCw,
  Share2,
  Smartphone,
  StickyNote,
  Trash2,
  Unlock,
  Wifi,
  WifiOff,
} from "lucide-react";
import type { ContractRouterClient } from "@orpc/contract";
import { RemyAppShell, RemyPageTitle, toast } from "@joeblew999/remy-id-client/ui";
import type { ShellTab } from "@joeblew999/remy-id-client/ui";
import type { AppContract, Note, RegisteredDevice } from "../contract";

export interface ViewerInfo {
  sub: string;
  label: string;
  accountUrl?: string;
  clientId?: string;
}

export interface PluginCheckResult {
  name: string;
  ok: boolean;
  detail?: string;
}

/** Optional native Capacitor bridge (undefined on desktop Web; full hardware on iOS/Android). */
export interface NativeBridge {
  signIn(options?: { provider?: "apple" | "google"; prompt?: "login" }): Promise<void>;
  signOut(): Promise<void>;
  currentUser(): Promise<ViewerInfo | null>;
  openAccount(url: string): Promise<void>;
  refreshToken(): Promise<void>;
  haptic(kind: "tap" | "ok" | "error"): void;
  scanQr(): Promise<string | null>;
  getGpsCheckIn(): Promise<string>;
  shareText(text: string): Promise<void>;
  registerPushDevice(): Promise<{
    platform: "ios" | "android";
    token: string;
    model: string;
    permission: string;
  }>;
  verifyBiometric(reason: string): Promise<string>;
  checkApplePay(): Promise<string>;
  checkOta(rpc: ContractRouterClient<AppContract>): Promise<string>;
  checkAllPlugins(): Promise<Array<PluginCheckResult>>;
  subscribeNetwork(onChange: (status: { connected: boolean; label: string }) => void): () => void;
}

export interface RemyAppProps {
  rpc: ContractRouterClient<AppContract>;
  native?: NativeBridge;
  initialError?: string | null;
}

const TABS: ReadonlyArray<ShellTab> = [
  { id: "notes", label: "Notes (D1)", icon: StickyNote },
  { id: "device", label: "Device & Native", icon: Smartphone },
];

function errMsg(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && "message" in error) {
    const code = typeof error.code === "string" ? error.code : "error";
    const msg = typeof error.message === "string" ? error.message : String(error);
    return `${code}: ${msg}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function readTabFromUrl(): string {
  if (typeof window === "undefined") {
    return "notes";
  }
  const tab = new URLSearchParams(window.location.search).get("tab");
  return TABS.some((t) => t.id === tab) && tab ? tab : "notes";
}

export function RemyApp({ rpc, native, initialError = null }: RemyAppProps) {
  const [viewer, setViewer] = useState<ViewerInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState("notes");
  const [locked, setLocked] = useState(false);
  const [notes, setNotes] = useState<Array<Note>>([]);
  const [devices, setDevices] = useState<Array<RegisteredDevice>>([]);
  const [text, setText] = useState("");
  const [banner, setBanner] = useState<{ text: string; kind: "ok" | "error" } | null>(
    initialError ? { text: `Sign-in error: ${initialError}`, kind: "error" } : null,
  );
  const [deviceStatus, setDeviceStatus] = useState("");
  const [plugins, setPlugins] = useState<Array<PluginCheckResult>>([]);
  const [net, setNet] = useState({ connected: true, label: "Online" });

  function selectTab(id: string) {
    native?.haptic("tap");
    setActiveTab(id);
    if (typeof window !== "undefined" && !native) {
      const next = new URL(window.location.href);
      if (id === "notes") {
        next.searchParams.delete("tab");
      } else {
        next.searchParams.set("tab", id);
      }
      if (next.href !== window.location.href) {
        window.history.pushState(null, "", next);
      }
    }
  }

  function notify(msg: string, kind: "ok" | "error") {
    if (kind === "ok") {
      toast.ok(msg);
    } else {
      toast.error(msg);
    }
    native?.haptic(kind);
  }

  async function loadSession() {
    try {
      if (native) {
        const current = await native.currentUser();
        if (!current) {
          setViewer(null);
          setNotes([]);
          setDevices([]);
          return;
        }
        setViewer(current);
      } else {
        const me = await rpc.me();
        setViewer({
          sub: me.sub,
          label: me.email ?? me.name ?? "Signed in",
          accountUrl: me.accountUrl,
          clientId: me.clientId,
        });
      }
      const [noteList, deviceList] = await Promise.all([rpc.notes.list(), rpc.devices.list()]);
      setNotes(noteList);
      setDevices(deviceList);
    } catch {
      setViewer(null);
      setNotes([]);
      setDevices([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        if (native) {
          const current = await native.currentUser();
          if (!active) {
            return;
          }
          if (!current) {
            setViewer(null);
            setNotes([]);
            setDevices([]);
            return;
          }
          setViewer(current);
        } else {
          const me = await rpc.me();
          if (!active) {
            return;
          }
          setViewer({
            sub: me.sub,
            label: me.email ?? me.name ?? "Signed in",
            accountUrl: me.accountUrl,
            clientId: me.clientId,
          });
        }
        const [noteList, deviceList] = await Promise.all([rpc.notes.list(), rpc.devices.list()]);
        if (!active) {
          return;
        }
        setNotes(noteList);
        setDevices(deviceList);
      } catch {
        if (!active) {
          return;
        }
        setViewer(null);
        setNotes([]);
        setDevices([]);
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    })();
    const unsubscribe = native ? native.subscribeNetwork(setNet) : undefined;
    const onPopState = () => setActiveTab(readTabFromUrl());
    if (!native && typeof window !== "undefined") {
      queueMicrotask(onPopState);
      window.addEventListener("popstate", onPopState);
    }
    return () => {
      active = false;
      unsubscribe?.();
      if (!native && typeof window !== "undefined") {
        window.removeEventListener("popstate", onPopState);
      }
    };
  }, [native, rpc]);

  async function onCreateNote(event: FormEvent) {
    event.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    native?.haptic("tap");
    try {
      await rpc.notes.create({ text: trimmed });
      setText("");
      setNotes(await rpc.notes.list());
      notify("Saved to Void D1.", "ok");
    } catch (error_) {
      notify(errMsg(error_), "error");
    }
  }

  async function onDeleteNote(id: string) {
    native?.haptic("tap");
    try {
      await rpc.notes.delete({ id });
      setNotes(await rpc.notes.list());
    } catch (error_) {
      notify(errMsg(error_), "error");
    }
  }

  async function onRemoveDevice(id: string) {
    native?.haptic("tap");
    try {
      await rpc.devices.remove({ id });
      setDevices(await rpc.devices.list());
    } catch (error_) {
      notify(errMsg(error_), "error");
    }
  }

  async function onSignIn(options?: { provider?: "apple" | "google"; prompt?: "login" }) {
    if (!native) {
      const login = new URL("/auth/login", window.location.origin);
      if (options?.provider) {
        login.searchParams.set("provider", options.provider);
      }
      if (options?.prompt) {
        login.searchParams.set("prompt", options.prompt);
      }
      const current = `${window.location.pathname}${window.location.search}`;
      if (current !== "/") {
        login.searchParams.set("returnTo", current);
      }
      window.location.assign(login.toString());
      return;
    }
    native.haptic("tap");
    setBanner(null);
    try {
      await native.signIn(options);
      notify("Signed in.", "ok");
      await loadSession();
    } catch (error_) {
      notify(errMsg(error_), "error");
    }
  }

  async function onSignOut() {
    if (!native) {
      window.location.assign("/auth/logout");
      return;
    }
    native.haptic("tap");
    setBanner(null);
    await native.signOut().catch(() => undefined);
    setLocked(false);
    setViewer(null);
    setNotes([]);
    setDevices([]);
    notify("Signed out.", "ok");
  }

  async function onToggleLock() {
    if (!native) {
      return;
    }
    if (!locked) {
      native.haptic("tap");
      setLocked(true);
      return;
    }
    try {
      const msg = await native.verifyBiometric("Unlock your Remy App notes");
      setLocked(false);
      notify(msg, "ok");
    } catch (error_) {
      notify(errMsg(error_), "error");
    }
  }

  const topRight = (
    <>
      <span
        className={`remy-badge${net.connected ? "" : " offline"}`}
        title={net.label}
        aria-label={net.label}
      >
        {net.connected ? <Wifi size={13} /> : <WifiOff size={13} />}
      </span>
      {viewer && native ? (
        <button type="button" className="remy-btn small" onClick={() => void onToggleLock()}>
          {locked ? <Unlock size={14} /> : <Lock size={14} />}
          {locked ? "Unlock" : "Lock"}
        </button>
      ) : null}
      {viewer ? (
        <button type="button" className="remy-btn small danger" onClick={() => void onSignOut()}>
          <LogOut size={14} />
          Sign out
        </button>
      ) : null}
    </>
  );

  const bannerEl = banner ? (
    <div className={`remy-banner ${banner.kind}`} role="status">
      {banner.text}
    </div>
  ) : null;

  if (loading) {
    return (
      <RemyAppShell
        appName="Remy App"
        tabs={TABS}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        topRight={topRight}
        showNav={false}
      >
        <section className="remy-card">
          <p className="remy-muted" style={{ margin: 0 }}>
            Checking session…
          </p>
        </section>
      </RemyAppShell>
    );
  }

  if (!viewer) {
    return (
      <RemyAppShell
        appName="Remy App"
        tabs={TABS}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        topRight={topRight}
        banner={bannerEl}
        showNav={false}
      >
        <div className="remy-auth-wrap">
          <section className="remy-card remy-auth-card remy-stack">
            <h2 style={{ margin: 0, fontSize: "1.1rem" }}>Sign in with Remy ID</h2>
            <p className="remy-muted" style={{ margin: 0 }}>
              One passwordless identity across Web and Mobile. Your notes and devices sync through
              Void + oRPC + D1.
            </p>
            <button type="button" className="remy-btn primary full" onClick={() => void onSignIn()}>
              Sign in with email
            </button>
            <button
              type="button"
              className="remy-btn full"
              onClick={() => void onSignIn({ provider: "apple" })}
            >
              Sign in with Apple
            </button>
            <button
              type="button"
              className="remy-btn full"
              onClick={() => void onSignIn({ provider: "google" })}
            >
              Sign in with Google
            </button>
            <button
              type="button"
              className="remy-btn ghost full small"
              onClick={() => void onSignIn({ prompt: "login" })}
            >
              Use another account
            </button>
          </section>
        </div>
      </RemyAppShell>
    );
  }

  return (
    <RemyAppShell
      appName="Remy App"
      tabs={TABS}
      activeTab={activeTab}
      onSelectTab={selectTab}
      topRight={topRight}
      banner={bannerEl}
      showNav={!locked}
    >
      <RemyPageTitle>{activeTab === "notes" ? "Notes (D1)" : "Device & Native"}</RemyPageTitle>
      {/* Signed-in identity strip */}
      <section className="remy-card" style={{ padding: "0.75rem 1rem" }}>
        <div className="remy-row" style={{ justifyContent: "space-between", gap: "0.75rem" }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: "0.95rem" }}>{viewer.label}</div>
            <div
              className="remy-muted"
              style={{ fontSize: "0.78rem", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              sub: {viewer.sub}
            </div>
          </div>
          {viewer.accountUrl ? (
            native ? (
              <button
                type="button"
                className="remy-btn small"
                onClick={() => {
                  native.haptic("tap");
                  if (viewer.accountUrl) {
                    void native.openAccount(viewer.accountUrl);
                  }
                }}
              >
                <ExternalLink size={14} />
                Account
              </button>
            ) : (
              <a
                href={viewer.accountUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="remy-btn small"
              >
                <ExternalLink size={14} />
                Account
              </a>
            )
          ) : null}
        </div>
      </section>

      {locked ? (
        <section
          className="remy-card remy-stack"
          style={{ textAlign: "center", padding: "2rem 1rem" }}
        >
          <div style={{ fontWeight: 600 }}>Notes locked</div>
          <p className="remy-muted" style={{ margin: 0 }}>
            Use Face ID or Touch ID to view your data.
          </p>
          <button
            type="button"
            className="remy-btn primary full"
            onClick={() => void onToggleLock()}
          >
            <Fingerprint size={18} />
            Unlock with Face ID
          </button>
        </section>
      ) : activeTab === "notes" ? (
        <section className="remy-card remy-stack">
          <form onSubmit={(e) => void onCreateNote(e)} className="remy-row">
            <input
              className="remy-input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Write a note to Void D1…"
              maxLength={280}
            />
            <button type="submit" className="remy-btn primary">
              Add
            </button>
          </form>

          {native ? (
            <div className="remy-grid-2">
              <button
                type="button"
                className="remy-btn small"
                onClick={() => {
                  native.haptic("tap");
                  void (async () => {
                    try {
                      const scanned = await native.scanQr();
                      if (!scanned) {
                        return;
                      }
                      await rpc.notes.create({ text: `QR: ${scanned.slice(0, 260)}` });
                      setNotes(await rpc.notes.list());
                      notify(`Scanned & saved: ${scanned.slice(0, 60)}`, "ok");
                    } catch (error_) {
                      notify(errMsg(error_), "error");
                    }
                  })();
                }}
              >
                <QrCode size={15} />
                Scan QR → Note
              </button>
              <button
                type="button"
                className="remy-btn small"
                onClick={() => {
                  native.haptic("tap");
                  void (async () => {
                    try {
                      const checkIn = await native.getGpsCheckIn();
                      await rpc.notes.create({ text: checkIn });
                      setNotes(await rpc.notes.list());
                      notify(checkIn, "ok");
                    } catch (error_) {
                      notify(errMsg(error_), "error");
                    }
                  })();
                }}
              >
                <MapPin size={15} />
                GPS Check-in
              </button>
            </div>
          ) : null}

          {notes.length === 0 ? (
            <p className="remy-muted" style={{ margin: "0.25rem 0 0" }}>
              No notes yet. Add one above — it syncs live between Web and Mobile.
            </p>
          ) : (
            <ul className="remy-list">
              {notes.map((note) => (
                <li key={note.id} className="remy-list-item">
                  <span style={{ flex: 1, wordBreak: "break-word" }}>{note.text}</span>
                  <div className="remy-row">
                    {native ? (
                      <button
                        type="button"
                        className="remy-btn small"
                        onClick={() => {
                          native.haptic("tap");
                          void native.shareText(note.text).catch((error_: unknown) => {
                            notify(errMsg(error_), "error");
                          });
                        }}
                      >
                        <Share2 size={14} />
                        Share
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="remy-btn small danger"
                      onClick={() => void onDeleteNote(note.id)}
                    >
                      <Trash2 size={14} />
                      Delete
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : (
        <>
          <section className="remy-card remy-stack">
            <div className="remy-card-header" style={{ marginBottom: 0 }}>
              <h2 className="remy-card-title">Push Devices (Void D1)</h2>
              {native ? (
                <button
                  type="button"
                  className="remy-btn small primary"
                  onClick={() => {
                    native.haptic("tap");
                    void (async () => {
                      try {
                        const info = await native.registerPushDevice();
                        await rpc.devices.registerPush({
                          platform: info.platform,
                          token: info.token,
                          model: info.model,
                        });
                        setDevices(await rpc.devices.list());
                        notify(`Device registered (push: ${info.permission}).`, "ok");
                      } catch (error_) {
                        notify(errMsg(error_), "error");
                      }
                    })();
                  }}
                >
                  Register this device
                </button>
              ) : null}
            </div>
            {devices.length === 0 ? (
              <p className="remy-muted" style={{ margin: 0 }}>
                No push devices registered yet.
              </p>
            ) : (
              <ul className="remy-list">
                {devices.map((device) => (
                  <li key={device.id} className="remy-list-item">
                    <span>
                      <strong>{device.platform.toUpperCase()}</strong> · {device.model}
                    </span>
                    <button
                      type="button"
                      className="remy-btn small danger"
                      onClick={() => void onRemoveDevice(device.id)}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {native ? (
            <>
              <section className="remy-card remy-stack">
                <h2 className="remy-card-title">Payments, Security &amp; OTA</h2>
                <button
                  type="button"
                  className="remy-btn full"
                  onClick={() => {
                    native.haptic("tap");
                    void native
                      .checkApplePay()
                      .then((msg) => {
                        setDeviceStatus(msg);
                        notify(msg, "ok");
                      })
                      .catch((error_: unknown) => {
                        setDeviceStatus(errMsg(error_));
                        notify(errMsg(error_), "error");
                      });
                  }}
                >
                  <CreditCard size={16} />
                  Check Apple Pay hardware (Stripe)
                </button>
                <button
                  type="button"
                  className="remy-btn full"
                  onClick={() => {
                    native.haptic("tap");
                    void native
                      .verifyBiometric("Confirm your identity in Remy App")
                      .then((msg) => {
                        setDeviceStatus(msg);
                        notify(msg, "ok");
                      })
                      .catch((error_: unknown) => {
                        setDeviceStatus(errMsg(error_));
                        notify(errMsg(error_), "error");
                      });
                  }}
                >
                  <Fingerprint size={16} />
                  Verify Face ID / Touch ID
                </button>
                <button
                  type="button"
                  className="remy-btn full"
                  onClick={() => {
                    native.haptic("tap");
                    void native
                      .checkOta(rpc)
                      .then((msg) => {
                        setDeviceStatus(msg);
                        notify(msg, "ok");
                      })
                      .catch((error_: unknown) => {
                        notify(errMsg(error_), "error");
                      });
                  }}
                >
                  <RefreshCw size={16} />
                  Check Capgo OTA update
                </button>
                <button
                  type="button"
                  className="remy-btn full"
                  onClick={() => {
                    native.haptic("tap");
                    void native
                      .refreshToken()
                      .then(() => {
                        setDeviceStatus("Access token refreshed.");
                        notify("Access token refreshed.", "ok");
                      })
                      .catch((error_: unknown) => {
                        notify(errMsg(error_), "error");
                      });
                  }}
                >
                  <Check size={16} />
                  Refresh Remy ID access token
                </button>
                {deviceStatus ? (
                  <p className="remy-muted" style={{ margin: 0 }}>
                    {deviceStatus}
                  </p>
                ) : null}
              </section>

              <section className="remy-card remy-stack">
                <div className="remy-card-header" style={{ marginBottom: 0 }}>
                  <h2 className="remy-card-title">All Native Plugins</h2>
                  <button
                    type="button"
                    className="remy-btn small"
                    onClick={() => {
                      native.haptic("tap");
                      void native.checkAllPlugins().then(setPlugins);
                    }}
                  >
                    Check all
                  </button>
                </div>
                {plugins.length > 0 ? (
                  <div className="remy-pills">
                    {plugins.map((p) => (
                      <span key={p.name} className={`remy-pill${p.ok ? "" : " fail"}`}>
                        {p.ok ? `✓ ${p.name}` : `✗ ${p.name}${p.detail ? `: ${p.detail}` : ""}`}
                      </span>
                    ))}
                  </div>
                ) : null}
              </section>
            </>
          ) : null}
        </>
      )}
    </RemyAppShell>
  );
}
