import "./app.css";

import type { ReactNode } from "react";

export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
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
    <div className="auth-shell">
      <header className="auth-head">
        <a href="/" className="brand">
          <BrandMark />
          <span className="brand-name">Remy ID</span>
        </a>
        <nav className="head-nav" aria-label="Primary">
          <a href="/account">Account</a>
          <span className="auth-head-meta">Identity · OIDC</span>
        </nav>
      </header>
      <main className="auth-main">{children}</main>
      <footer className="auth-foot">
        <span>Shared sign-in for Remy apps</span>
        <nav className="auth-foot-links" aria-label="Footer">
          <a href="/sign-in">Sign in</a>
          <a href="/account">Account</a>
          <a href="/brand/tokens.css">Tokens</a>
        </nav>
      </footer>
    </div>
  );
}
