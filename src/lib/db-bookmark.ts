// The D1 bookmark the oRPC client carries between requests in the X-DB-Bookmark header
// (src/middleware/00.database.ts reads and returns it), so a read after a save is answered by a replica that has the save. Browser tabs share
// the newest per account in localStorage, compared under a Web Lock (Void's guide/database/d1.md);
// the CLI keeps it in memory for its run.

export const DB_BOOKMARK_HEADER = "X-DB-Bookmark";

/** Where a bookmark is kept between requests. */
export interface BookmarkStore {
  read(): string | null;
  /** Keeps `returned` if it is newer than what is kept (bookmarks of one database sort in order). */
  offer(returned: string): Promise<void>;
}

/** For one process (the CLI, tests). */
export function memoryBookmarks(): BookmarkStore {
  let kept: string | null = null;
  return {
    read: () => kept,
    offer: async (returned) => {
      if (kept === null || returned > kept) {
        kept = returned;
      }
    },
  };
}

/** Shared by this browser's tabs, per account: one tab at a time compares under a Web Lock. */
export function browserBookmarks(scope: string): BookmarkStore {
  const key = `remy-id-db-bookmark:${scope}`;
  const keepNewer = (returned: string) => {
    const current = localStorage.getItem(key);
    if (current === null || returned > current) {
      localStorage.setItem(key, returned);
    }
  };
  return {
    read: () => localStorage.getItem(key),
    offer: async (returned) => {
      if (typeof navigator !== "undefined" && "locks" in navigator) {
        await navigator.locks.request(key, () => keepNewer(returned));
      } else {
        keepNewer(returned);
      }
    },
  };
}

/** Wraps `send` so each request carries the kept bookmark and offers back the one it returns. */
export function bookmarkFetch(
  store: BookmarkStore,
  send: (url: string, init: RequestInit) => Promise<Response>,
): (url: string, init: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    headers.delete(DB_BOOKMARK_HEADER);
    const kept = store.read();
    if (kept) {
      headers.set(DB_BOOKMARK_HEADER, kept);
    }
    const response = await send(url, { ...init, headers });
    const returned = response.headers.get(DB_BOOKMARK_HEADER);
    if (returned) {
      await store.offer(returned);
    }
    return response;
  };
}
