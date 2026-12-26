import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { Note, RegisteredDevice } from "../../../contract";
import { rpc } from "../rpc";

interface Viewer {
  sub: string;
  clientId: string;
  scope: string;
  sid: string | null;
  canWrite: boolean;
}

export default function HomePage() {
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [notes, setNotes] = useState<Array<Note>>([]);
  const [devices, setDevices] = useState<Array<RegisteredDevice>>([]);
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(() => {
    if (typeof window === "undefined") {
      return null;
    }
    const err = new URLSearchParams(window.location.search).get("error");
    return err ? `Sign-in error: ${err}` : null;
  });

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const me = await rpc.me();
        const [list, deviceList] = await Promise.all([rpc.notes.list(), rpc.devices.list()]);
        if (active) {
          setViewer(me);
          setNotes(list);
          setDevices(deviceList);
        }
      } catch {
        if (active) {
          setViewer(null);
          setNotes([]);
          setDevices([]);
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    setError(null);
    try {
      const created = await rpc.notes.create({ text: trimmed });
      setNotes((prev) => [created, ...prev]);
      setText("");
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : String(error_));
    }
  }

  async function onDelete(id: string) {
    setError(null);
    try {
      await rpc.notes.delete({ id });
      setNotes((prev) => prev.filter((n) => n.id !== id));
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : String(error_));
    }
  }

  async function onRemoveDevice(id: string) {
    setError(null);
    try {
      await rpc.devices.remove({ id });
      setDevices((prev) => prev.filter((d) => d.id !== id));
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : String(error_));
    }
  }

  return (
    <main
      style={{
        fontFamily: "system-ui, -apple-system, sans-serif",
        maxWidth: 680,
        margin: "3rem auto",
        padding: "0 1.25rem",
        lineHeight: 1.5,
      }}
    >
      <h1 style={{ marginBottom: 4 }}>Remy App</h1>
      <p style={{ color: "#555", marginTop: 0 }}>
        Void + oRPC + D1 + Remy ID — same typed contract for Web and Mobile.
      </p>

      {error ? (
        <p style={{ color: "#b91c1c", background: "#fef2f2", padding: "0.75rem", borderRadius: 8 }}>
          {error}
        </p>
      ) : null}

      {loading ? (
        <p>Checking session…</p>
      ) : viewer ? (
        <>
          <section
            style={{
              border: "1px solid #e5e7eb",
              borderRadius: 10,
              padding: "1rem",
              marginBottom: "1.5rem",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <strong>Signed in</strong>
                <div style={{ fontSize: 13, color: "#555" }}>
                  <code>sub: {viewer.sub}</code> · <code>{viewer.clientId}</code>
                </div>
              </div>
              <a
                href="/auth/logout"
                style={{
                  padding: "0.45rem 0.9rem",
                  borderRadius: 8,
                  border: "1px solid #d1d5db",
                  textDecoration: "none",
                  color: "#111",
                }}
              >
                Sign out
              </a>
            </div>
          </section>

          <form
            onSubmit={(event) => {
              void onCreate(event);
            }}
            style={{ display: "flex", gap: "0.5rem", marginBottom: "1rem" }}
          >
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Save a note to Void D1 (keyed by your Remy ID sub)…"
              maxLength={280}
              style={{
                flex: 1,
                padding: "0.6rem 0.8rem",
                borderRadius: 8,
                border: "1px solid #d1d5db",
              }}
            />
            <button
              type="submit"
              style={{
                padding: "0.6rem 1.1rem",
                borderRadius: 8,
                border: 0,
                background: "#111",
                color: "#fff",
                cursor: "pointer",
              }}
            >
              Add note
            </button>
          </form>

          {notes.length === 0 ? (
            <p style={{ color: "#666" }}>No notes yet. Add one above or from the mobile app.</p>
          ) : (
            <ul style={{ listStyle: "none", padding: 0, display: "grid", gap: "0.5rem" }}>
              {notes.map((note) => (
                <li
                  key={note.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    border: "1px solid #e5e7eb",
                    borderRadius: 8,
                    padding: "0.65rem 0.9rem",
                  }}
                >
                  <span>{note.text}</span>
                  <button
                    type="button"
                    onClick={() => void onDelete(note.id)}
                    style={{
                      background: "transparent",
                      border: 0,
                      color: "#b91c1c",
                      cursor: "pointer",
                    }}
                  >
                    Delete
                  </button>
                </li>
              ))}
            </ul>
          )}

          <h2 style={{ marginTop: "2rem", fontSize: "1.1rem" }}>Registered Mobile Devices</h2>
          {devices.length === 0 ? (
            <p style={{ color: "#666" }}>
              No push devices registered yet. Tap &ldquo;Register push device&rdquo; in{" "}
              <code>apps/mobile</code>.
            </p>
          ) : (
            <ul style={{ listStyle: "none", padding: 0, display: "grid", gap: "0.5rem" }}>
              {devices.map((device) => (
                <li
                  key={device.id}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    border: "1px solid #e5e7eb",
                    borderRadius: 8,
                    padding: "0.65rem 0.9rem",
                  }}
                >
                  <span>
                    <strong>{device.platform.toUpperCase()}</strong> · {device.model}
                  </span>
                  <button
                    type="button"
                    onClick={() => void onRemoveDevice(device.id)}
                    style={{
                      background: "transparent",
                      border: 0,
                      color: "#b91c1c",
                      cursor: "pointer",
                    }}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <section
          style={{
            border: "1px solid #e5e7eb",
            borderRadius: 10,
            padding: "1.25rem",
          }}
        >
          <p style={{ marginTop: 0 }}>
            Sign in with Remy ID to access your typed oRPC session and D1 notes.
          </p>
          <a
            href="/auth/login"
            style={{
              display: "inline-block",
              padding: "0.65rem 1.2rem",
              borderRadius: 8,
              background: "#111",
              color: "#fff",
              textDecoration: "none",
              fontWeight: 500,
            }}
          >
            Sign in with Remy ID
          </a>
        </section>
      )}
    </main>
  );
}
