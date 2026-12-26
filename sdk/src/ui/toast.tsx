/**
 * Zero-dependency toast notifications rendered inside `<RemyAppShell>` above the mobile bottom
 * tab bar and home indicator.
 */
import { useEffect, useState } from "react";

export type ToastKind = "ok" | "error" | "info";

interface ToastItem {
  id: number;
  text: string;
  kind: ToastKind;
}

type Listener = (items: Array<ToastItem>) => void;

let nextId = 1;
let items: Array<ToastItem> = [];
const listeners = new Set<Listener>();

function emit() {
  const snapshot = [...items];
  for (const listener of listeners) {
    listener(snapshot);
  }
}

function dismiss(id: number) {
  items = items.filter((item) => item.id !== id);
  emit();
}

function push(text: string, kind: ToastKind, durationMs = 3500) {
  const id = nextId++;
  items = [...items.slice(-2), { id, text, kind }];
  emit();
  if (typeof window !== "undefined") {
    window.setTimeout(() => dismiss(id), durationMs);
  }
}

export const toast = {
  ok: (text: string, durationMs?: number) => push(text, "ok", durationMs),
  error: (text: string, durationMs = 5000) => push(text, "error", durationMs),
  info: (text: string, durationMs?: number) => push(text, "info", durationMs),
};

export function RemyToastHost() {
  const [list, setList] = useState<Array<ToastItem>>([]);

  useEffect(() => {
    listeners.add(setList);
    return () => {
      listeners.delete(setList);
    };
  }, []);

  if (list.length === 0) {
    return null;
  }

  return (
    <div className="remy-toast-host" role="status" aria-live="polite">
      {list.map((item) => (
        <div key={item.id} className={`remy-toast ${item.kind}`} onClick={() => dismiss(item.id)}>
          {item.text}
        </div>
      ))}
    </div>
  );
}
