/**
 * Reusable `<RemyAppShell>` for EVERY Remy app (Web + iOS + Android).
 *
 * Provides:
 * - Stuck frosted-glass Top Bar (respecting `env(safe-area-inset-top)`)
 * - Stuck frosted-glass Bottom Tab Bar on mobile (<768px, respecting `env(safe-area-inset-bottom)`)
 * - Clean Sidebar on desktop (>=768px)
 * - Scrollable inner `#page` container (`h-svh` + `overflow-x-clip`)
 */
import type { ComponentType, ReactNode } from "react";

export interface ShellTab {
  id: string;
  label: string;
  icon: ComponentType<{ size?: number }>;
}

export interface RemyAppShellProps {
  appName: string;
  tabs: ReadonlyArray<ShellTab>;
  activeTab: string;
  onSelectTab: (id: string) => void;
  topRight?: ReactNode;
  banner?: ReactNode;
  showNav?: boolean;
  children: ReactNode;
}

export function RemyAppShell({
  appName,
  tabs,
  activeTab,
  onSelectTab,
  topRight,
  banner,
  showNav = true,
  children,
}: RemyAppShellProps) {
  return (
    <div className="remy-shell">
      {showNav ? (
        <aside className="remy-sidebar" aria-label="Navigation">
          <div className="remy-sidebar-brand">{appName}</div>
          <nav className="remy-sidebar-nav">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              return (
                <button
                  key={tab.id}
                  type="button"
                  className={`remy-nav-item${activeTab === tab.id ? " active" : ""}`}
                  onClick={() => onSelectTab(tab.id)}
                >
                  <Icon size={18} />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </nav>
        </aside>
      ) : null}

      <div className="remy-main">
        <header className="remy-topbar">
          <h1 className="remy-topbar-title">{appName}</h1>
          {topRight ? <div className="remy-topbar-actions">{topRight}</div> : null}
        </header>

        <main id="page" className="remy-page">
          <div className="remy-container">
            {banner}
            {children}
          </div>
        </main>
      </div>

      {showNav ? (
        <nav className="remy-tabbar" aria-label="Tabs">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                className={`remy-tab${activeTab === tab.id ? " active" : ""}`}
                onClick={() => onSelectTab(tab.id)}
              >
                <Icon size={20} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </nav>
      ) : null}
    </div>
  );
}
