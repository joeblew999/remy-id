// Single source of truth for Remy ID admin console navigation links.
import { KeyRound, ScrollText, ShieldCheck, Users, Wrench } from "lucide-react";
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
}

export function AdminNav({ current }: AdminNavProps) {
  return (
    <nav className="flex flex-wrap items-center gap-1.5" aria-label="Admin console">
      {ADMIN_LINKS.map((link) => {
        const Icon = link.icon;
        const isCurrent = current === link.href;
        return (
          <a
            key={link.href}
            href={link.href}
            className={buttonVariants({
              variant: isCurrent ? "default" : "ghost",
              size: "sm",
            })}
            aria-current={isCurrent ? "page" : undefined}
          >
            <Icon className="h-3.5 w-3.5" />
            {link.label}
          </a>
        );
      })}
    </nav>
  );
}
