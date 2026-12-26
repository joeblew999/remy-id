// Admin console navigation. Labels, hrefs and order come from ADMIN_AREAS (the SSOT the CLI and
// MCP also use), so the Web nav cannot drift from them; only the icons and caching live here.
// Each tab is a Void `Link`: a client navigation that runs the page's loader, prefetched on hover
// and kept for `cacheFor` (Void's guide/pages-routing/overview.md "Prefetching"), so going back to
// a tab reuses what was loaded. Every tab is a read page; changes are rpc.*() calls on the page.
import type { ComponentProps } from "react";
import { Link } from "@void/react";
import { KeyRound, ScrollText, ShieldCheck, Smartphone, Users, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ADMIN_AREAS } from "../lib/admin/admin-catalog";
import type { AdminAreaId, AdminPage } from "../lib/admin/admin-catalog";
import { cn } from "../lib/shared/utils";
import { buttonVariants } from "./ui/button";

const AREA_ICONS: Record<AdminAreaId, LucideIcon> = {
  setup: Wrench,
  apps: Smartphone,
  clients: KeyRound,
  users: Users,
  audit: ScrollText,
  keys: ShieldCheck,
};

/**
 * How long a prefetched tab is reused: fresh, then shown while it refreshes. Lists for 30 seconds
 * (up to 5 minutes stale), the audit log for 5 seconds, setup only by the next visit (its checks
 * are live).
 */
const AREA_CACHE: Record<AdminAreaId, ComponentProps<typeof Link>["cacheFor"]> = {
  setup: 0,
  apps: ["30s", "5m"],
  clients: ["30s", "5m"],
  users: ["30s", "5m"],
  audit: ["5s", "5m"],
  keys: ["30s", "5m"],
};

export const ADMIN_LINKS = ADMIN_AREAS.map((area) => ({
  href: area.page,
  label: area.label,
  icon: AREA_ICONS[area.id],
  cacheFor: AREA_CACHE[area.id],
}));

export type AdminPath = AdminPage;

interface AdminNavProps {
  current?: AdminPath;
  orientation?: "horizontal" | "vertical";
}

export function AdminNav({ current, orientation = "horizontal" }: AdminNavProps) {
  const navRef = useRef<HTMLElement>(null);
  const horizontal = orientation === "horizontal";

  const [edges, setEdges] = useState({ start: false, end: false });

  // On narrow screens the horizontal strip scrolls sideways instead of wrapping onto two rows.
  // Keep the current tab centred in view, and fade whichever edge has more tabs behind it so
  // it is obvious the strip scrolls.
  useEffect(() => {
    const nav = navRef.current;
    if (!horizontal || !nav) {
      return;
    }
    const updateEdges = () => {
      const max = nav.scrollWidth - nav.clientWidth;
      setEdges({ start: nav.scrollLeft > 1, end: nav.scrollLeft < max - 1 });
    };
    const centreCurrent = () => {
      const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (active && nav.scrollWidth > nav.clientWidth) {
        nav.scrollLeft = active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2;
      }
      updateEdges();
    };
    // Fires once on observe, and again whenever the strip is shown, hidden or resized.
    const observer = new ResizeObserver(centreCurrent);
    observer.observe(nav);
    nav.addEventListener("scroll", updateEdges, { passive: true });
    return () => {
      observer.disconnect();
      nav.removeEventListener("scroll", updateEdges);
    };
  }, [current, horizontal]);

  const fade = 24;
  const mask =
    horizontal && (edges.start || edges.end)
      ? `linear-gradient(to right, ${edges.start ? `transparent, #000 ${fade}px` : "#000"}, ${
          edges.end ? `#000 calc(100% - ${fade}px), transparent` : "#000"
        })`
      : undefined;

  return (
    <nav
      ref={navRef}
      className={cn(
        horizontal
          ? "relative flex items-center gap-1 overflow-x-auto [scrollbar-width:none]"
          : "flex flex-col gap-1",
      )}
      style={mask ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
      aria-label="Administration"
    >
      {ADMIN_LINKS.map((link) => {
        const Icon = link.icon;
        const isCurrent = current === link.href;
        return (
          <Link
            key={link.href}
            href={link.href}
            prefetch="hover"
            cacheFor={link.cacheFor}
            className={cn(
              buttonVariants({
                variant: isCurrent ? "secondary" : "ghost",
                size: "sm",
              }),
              horizontal ? "shrink-0" : "w-full justify-start",
              isCurrent ? "font-semibold text-foreground" : "text-muted-foreground",
            )}
            aria-current={isCurrent ? "page" : undefined}
          >
            <Icon className={cn("h-4 w-4 shrink-0", horizontal && "hidden sm:block")} />
            {link.label}
          </Link>
        );
      })}
    </nav>
  );
}
