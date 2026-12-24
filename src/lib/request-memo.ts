// One read per request (Void's guide/request-state.md "A request cache"). The OAuth gates in
// src/auth.ts's hooks.before run one after another on the same request (identity, staff-only, test
// sign-in) and each needs the same refresh token or authorization code, the same user and the same
// client_policy row; a memo keeps the first read's promise for the rest of that request.
//
// Never across requests: a memo starts empty in every request, so nothing here can go stale between
// requests, and a gate still reads the D1 primary once per request. A write in the same request
// forgets its key (`forget`), so a procedure that changes a row and then reads it sees the change.
import { requestLocal } from "void";

export interface RequestMemo<T> {
  /** `load()`'s promise, shared by every later call with this key in the same request. */
  get(key: string, load: () => Promise<T>): Promise<T>;
  /** Drops the key for the rest of the request (call it after a write). */
  forget(key: string): void;
}

/** A per-request memo. Declare it once, at module scope (each one is its own request local). */
export function requestMemo<T>(): RequestMemo<T> {
  const local = requestLocal(() => new Map<string, Promise<T>>());
  // Outside a request (a script, a test's setup) there is nothing to share: read every time.
  const entries = (): Map<string, Promise<T>> | null => {
    try {
      return local.get();
    } catch {
      return null;
    }
  };
  return {
    get(key, load) {
      const map = entries();
      if (!map) {
        return load();
      }
      const hit = map.get(key);
      if (hit) {
        return hit;
      }
      const pending = load();
      map.set(key, pending);
      // A failed read is not kept: the next caller in this request reads again.
      pending.catch(() => {
        if (map.get(key) === pending) {
          map.delete(key);
        }
      });
      return pending;
    },
    forget(key) {
      entries()?.delete(key);
    },
  };
}
