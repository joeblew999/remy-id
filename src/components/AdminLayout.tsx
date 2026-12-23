// Standard shadcn/ui sidebar + content shell shared by every /admin/* page.
// Guarantees the nav, page title, description, and action buttons stay in the
// exact same pixel positions when switching tabs or while data loads.
import type { ReactNode } from "react";
import { AdminNav, type AdminPath } from "./AdminNav";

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
      <aside className="w-full shrink-0 border-b border-border pb-4 md:sticky md:top-20 md:w-52 md:border-b-0 md:border-r md:pb-0 md:pr-6">
        <p className="mb-2 hidden px-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground md:block">
          Admin
        </p>
        <div className="md:hidden">
          <AdminNav current={current} orientation="horizontal" />
        </div>
        <div className="hidden md:block">
          <AdminNav current={current} orientation="vertical" />
        </div>
      </aside>

      <div className="min-w-0 flex-1 space-y-6">
        <header className="flex flex-col gap-3 border-b border-border pb-5 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
            <p className="text-sm text-muted-foreground">{description}</p>
          </div>
          {actions ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
          ) : null}
        </header>

        <div className="space-y-6">{children}</div>
      </div>
    </div>
  );
}
