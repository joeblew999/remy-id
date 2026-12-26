// Standard shadcn/ui sidebar + content shell shared by every /admin/* page.
// Guarantees the nav, page title, description, and action buttons stay in the
// exact same pixel positions when switching tabs or while data loads. The footer names the version
// and commit this Worker was built from (src/lib/version.ts), as /health does.
import type { ReactNode } from "react";
import { REMY_ID_COMMIT, REMY_ID_VERSION } from "../lib/setup/version";
import { AdminNav } from "./AdminNav";
import type { AdminPath } from "./AdminNav";

interface AdminLayoutProps {
  current: AdminPath;
  title: string;
  description: string;
  actions?: ReactNode;
  children: ReactNode;
}

export function AdminLayout({ current, title, description, actions, children }: AdminLayoutProps) {
  return (
    <div className="flex w-full flex-col gap-6 md:flex-row md:items-start md:gap-8">
      <aside className="w-full shrink-0 border-b border-border pb-3 md:sticky md:top-20 md:w-52 md:border-b-0 md:border-r md:pb-0 md:pr-6">
        <div className="md:hidden">
          <AdminNav current={current} orientation="horizontal" />
        </div>
        <div className="hidden md:block">
          <AdminNav current={current} orientation="vertical" />
        </div>
      </aside>

      <div className="min-w-0 flex-1 space-y-6">
        {/* Title + description on the left; actions on the right, spanning both rows so the
            header keeps its height whether or not they have loaded (below the text on phones). */}
        <header className="grid gap-x-6 gap-y-1 sm:grid-cols-[minmax(0,1fr)_auto]">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="max-w-2xl text-sm text-muted-foreground sm:col-start-1">{description}</p>
          {actions ? (
            <div className="mt-2 flex flex-wrap items-center gap-2 sm:col-start-2 sm:row-span-2 sm:row-start-1 sm:mt-0 sm:justify-end">
              {actions}
            </div>
          ) : null}
        </header>

        <div className="space-y-6">{children}</div>

        <footer className="border-t border-border pt-3 text-xs text-muted-foreground">
          Remy ID {REMY_ID_VERSION}
          {REMY_ID_COMMIT ? ` (${REMY_ID_COMMIT})` : null}
        </footer>
      </div>
    </div>
  );
}
