import "./app.css";

import { useRouter, useShared } from "@void/react";
import type { ReactNode } from "react";
import { LanguagePicker } from "../components/LanguagePicker";
import { m } from "../lib/shared/i18n";
import type { Locale } from "../lib/shared/locale";
import type { PageShared } from "../lib/shared/page-shared";
import { rpc } from "../lib/shared/rpc-client";
import { cn } from "../lib/shared/utils";

export function BrandMark() {
  return (
    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary text-xs font-semibold text-primary-foreground">
      R
    </div>
  );
}

// "unknown" (no viewer from the page's loader) falls back to showing every link rather than
// hiding any.
type Viewer = "unknown" | "signed-out" | "member" | "admin";

/** Who is looking, from the page's loader (shared data, src/lib/page-shared.ts): in the first HTML. */
function useViewer(): Viewer {
  const viewer = useShared<PageShared | undefined>()?.viewer;
  if (!viewer) {
    return "unknown";
  }
  if (!viewer.signedIn) {
    return "signed-out";
  }
  return viewer.isAdmin ? "admin" : "member";
}

function NavLink({
  href,
  current,
  children,
}: {
  href: string;
  current: boolean;
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      aria-current={current ? "page" : undefined}
      className={cn(
        "inline-flex h-8 items-center rounded-md px-2.5 text-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        current && "font-medium text-foreground",
      )}
    >
      {children}
    </a>
  );
}

/** Signed in, a language picked here becomes the account's too (the `locale` claim apps get). */
async function saveAccountLocale(locale: Locale): Promise<void> {
  await rpc.account.setLocale({ locale });
}

export default function Layout({ children }: { children: ReactNode }) {
  const viewer = useViewer();
  // The router's path: the same on the server and in the browser, and it follows client navigation.
  const path = useRouter().path;
  const showSignIn = viewer === "signed-out" && path !== "/sign-in";
  const showAccount = viewer === "member" || viewer === "admin" || viewer === "unknown";
  const showAdmin = viewer === "admin" || viewer === "unknown";
  // Staff pages stay in English (plans/languages.md), so no picker there; /sign-in and /account
  // have their own.
  const showPicker = !(
    path === "/admin" ||
    path.startsWith("/admin/") ||
    path === "/sign-in" ||
    path === "/account"
  );
  const signedIn = viewer === "member" || viewer === "admin";

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <header className="sticky top-0 z-10 flex h-14 items-center justify-between gap-4 border-b border-border bg-background/95 px-4 backdrop-blur sm:px-6">
        <a
          href="/"
          className="inline-flex items-center gap-2.5 rounded-md text-foreground no-underline outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <BrandMark />
          <span className="text-sm font-semibold tracking-tight">Remy ID</span>
        </a>
        <div className="flex min-w-0 items-center gap-1">
          {showPicker ? (
            <LanguagePicker
              variant="compact"
              save={signedIn ? saveAccountLocale : undefined}
              className="hidden sm:inline-flex"
            />
          ) : null}
          <nav className="flex items-center gap-1" aria-label={m.nav_main()}>
            {showSignIn ? (
              <NavLink href="/sign-in" current={false}>
                {m.sign_in()}
              </NavLink>
            ) : null}
            {showAccount ? (
              <NavLink href="/account" current={path === "/account"}>
                {m.nav_account()}
              </NavLink>
            ) : null}
            {showAdmin ? (
              <NavLink href="/admin/setup" current={path.startsWith("/admin")}>
                {m.nav_admin()}
              </NavLink>
            ) : null}
          </nav>
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-6 px-4 py-8 sm:px-6 sm:py-10">
        {children}
      </main>
      <footer className="border-t border-border px-4 py-4 text-xs text-muted-foreground sm:px-6">
        Remy ID · {m.footer_tagline()}
      </footer>
    </div>
  );
}
