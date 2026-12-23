// Single source of truth for Remy ID admin console navigation links.
import { buttonVariants } from "./ui/button";

export const ADMIN_LINKS = [
  { href: "/admin/setup", label: "Setup guide" },
  { href: "/admin/clients", label: "OAuth clients" },
  { href: "/admin/users", label: "Users" },
  { href: "/admin/audit", label: "Audit log" },
  { href: "/admin/keys", label: "Signing keys" },
] as const;

export type AdminPath = (typeof ADMIN_LINKS)[number]["href"];

interface AdminNavProps {
  current?: AdminPath;
}

export function AdminNav({ current }: AdminNavProps) {
  return (
    <nav className="flex flex-wrap items-center gap-2" aria-label="Admin console">
      {ADMIN_LINKS.map((link) => {
        const isCurrent = current === link.href;
        return (
          <a
            key={link.href}
            href={link.href}
            className={buttonVariants({
              variant: isCurrent ? "default" : "outline",
              size: "sm",
            })}
            aria-current={isCurrent ? "page" : undefined}
          >
            {link.label}
          </a>
        );
      })}
    </nav>
  );
}
