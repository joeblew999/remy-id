import "./app.css";

import type { ReactNode } from "react";

export function BrandMark() {
  return (
    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary text-xs font-semibold text-primary-foreground">
      R
    </div>
  );
}

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="sticky top-0 z-10 flex h-14 items-center justify-between gap-4 border-b border-border bg-background/95 px-4 backdrop-blur sm:px-6">
        <a href="/" className="inline-flex items-center gap-2.5 text-foreground no-underline">
          <BrandMark />
          <span className="text-sm font-semibold tracking-tight">Remy ID</span>
        </a>
        <nav className="flex items-center gap-4 text-sm" aria-label="Primary">
          <a
            href="/account"
            className="text-muted-foreground transition-colors hover:text-foreground"
          >
            Account
          </a>
          <a
            href="/admin/setup"
            className="hidden text-muted-foreground transition-colors hover:text-foreground sm:inline"
          >
            Admin
          </a>
        </nav>
      </header>
      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-4 py-8 sm:px-6 sm:py-10">
        {children}
      </main>
      <footer className="flex flex-col gap-2 border-t border-border px-4 py-4 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <span>Remy ID · Shared OIDC sign-in</span>
        <nav className="flex gap-4" aria-label="Footer">
          <a href="/sign-in" className="hover:text-foreground">
            Sign in
          </a>
          <a href="/account" className="hover:text-foreground">
            Account
          </a>
        </nav>
      </footer>
    </div>
  );
}
