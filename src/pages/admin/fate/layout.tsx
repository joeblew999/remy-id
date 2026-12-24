// The fate client for the pages under /admin/fate (plans/fate-gui.md): one per request on the
// server, one per tab in the browser. In a full fate GUI this moves to src/pages/layout.tsx with the
// signed-in user's id (`userId`), so a sign-in as someone else gets a fresh client and cache.
import type { ReactNode } from "react";
import { VoidFateClient } from "void-fate/react";

export default function FateLayout({ children }: { children: ReactNode }) {
  return <VoidFateClient>{children}</VoidFateClient>;
}
