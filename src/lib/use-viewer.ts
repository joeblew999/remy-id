// `useViewer()`: the viewer (src/lib/viewer.ts) as React state, null until `account.me` answers.
// Pages hide the actions the viewer can't take with `can(viewer, scope)`; the server still decides.
import { useEffect, useState } from "react";
import type { AccountMe } from "../contract/account";
import { loadViewer } from "./viewer";

export function useViewer(): AccountMe | null {
  const [viewer, setViewer] = useState<AccountMe | null>(null);
  useEffect(() => {
    let live = true;
    loadViewer().then(
      (me) => {
        if (live) {
          setViewer(me);
        }
      },
      () => {
        // Unknown viewer: actions stay hidden; the page's own load shows the error.
      },
    );
    return () => {
      live = false;
    };
  }, []);
  return viewer;
}
