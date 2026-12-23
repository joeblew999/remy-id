import "./app.css";

import type { ReactNode } from "react";

export function BrandMark() {
  return (
    <svg className="h-6 w-6 shrink-0" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="4" fill="#1f1b16" />
      <text
        x="15"
        y="23"
        textAnchor="middle"
        fill="#faf8f4"
        fontFamily="Georgia, 'Times New Roman', serif"
        fontSize="22"
      >
        R
      </text>
      <circle cx="25" cy="23" r="3" fill="#c2410c" />
    </svg>
  );
}

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="flex h-16 items-center justify-between gap-4 border-b border-border px-4 sm:px-8">
        <a href="/" className="inline-flex items-center gap-2.5 text-foreground no-underline">
          <BrandMark />
          <span className="font-serif text-2xl leading-none">Remy ID</span>
        </a>
        <nav className="flex items-center gap-4 text-xs" aria-label="Primary">
          <a href="/account" className="font-medium text-muted-foreground hover:text-foreground">
            Account
          </a>
          <span className="hidden font-mono text-muted-foreground sm:inline">Identity · OIDC</span>
        </nav>
      </header>
      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-6 px-4 py-10 sm:px-6 sm:py-14">
        {children}
      </main>
      <footer className="flex flex-col gap-3 border-t border-border px-4 py-5 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-8">
        <span>Shared sign-in for Remy apps</span>
        <nav className="flex gap-4" aria-label="Footer">
          <a href="/sign-in" className="hover:text-foreground hover:underline underline-offset-4">
            Sign in
          </a>
          <a href="/account" className="hover:text-foreground hover:underline underline-offset-4">
            Account
          </a>
          <a
            href="/brand/tokens.css"
            className="hover:text-foreground hover:underline underline-offset-4"
          >
            Tokens
          </a>
        </nav>
      </footer>
    </div>
  );
}
