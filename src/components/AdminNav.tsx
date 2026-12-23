// Single source of truth for Remy ID admin console navigation links.
import { KeyRound, ScrollText, ShieldCheck, Users, Wrench } from "lucide-react";
import { cn } from "../lib/utils";
import { buttonVariants } from "./ui/button";

export const ADMIN_LINKS = [
  { href: "/admin/setup", label: "Setup guide", icon: Wrench },
  { href: "/admin/clients", label: "OAuth clients", icon: KeyRound },
  { href: "/admin/users", label: "Users", icon: Users },
  { href: "/admin/audit", label: "Audit log", icon: ScrollText },
  { href: "/admin/keys", label: "Signing keys", icon: ShieldCheck },
] as const;

export type AdminPath = (typeof ADMIN_LINKS)[number]["href"];

interface AdminNavProps {
  current?: AdminPath;
  orientation?: "horizontal" | "vertical";
}

export function AdminNav({ current, orientation = "horizontal" }: AdminNavProps) {
  return (
    <nav
      className={cn(
        orientation === "vertical" ? "flex flex-col gap-1" : "flex flex-wrap items-center gap-1.5",
      )}
      aria-label="Admin console"
    >
      {ADMIN_LINKS.map((link) => {
        const Icon = link.icon;
        const isCurrent = current === link.href;
        return (
          <a
            key={link.href}
            href={link.href}
            className={cn(
              buttonVariants({
                variant: isCurrent ? "secondary" : "ghost",
                size: "sm",
              }),
              orientation === "vertical" && "w-full justify-start",
              isCurrent && "font-semibold text-foreground",
            )}
            aria-current={isCurrent ? "page" : undefined}
          >
            <Icon className="h-4 w-4 shrink-0" />
            {link.label}
          </a>
        );
      })}
    </nav>
  );
}
