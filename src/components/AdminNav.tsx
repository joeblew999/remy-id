// Single source of truth for Remy ID admin console navigation links.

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
    <div className="row-actions" role="navigation" aria-label="Admin console">
      {ADMIN_LINKS.map((link) => {
        const isCurrent = current === link.href;
        return (
          <a
            key={link.href}
            href={link.href}
            className={isCurrent ? "btn sm primary" : "btn sm"}
            aria-current={isCurrent ? "page" : undefined}
          >
            {link.label}
          </a>
        );
      })}
    </div>
  );
}
