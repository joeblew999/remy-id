/**
 * Reusable Remy App Shell (`@joeblew999/remy-id-client/ui`).
 *
 * One responsive shell for Web (Void) and Mobile (Capacitor 9):
 * - Outer `h-svh overflow-hidden` frame so the chrome never scrolls or pans sideways
 * - Stuck frosted 56px top bar with safe-area-inset-top, optional back button, and iOS Large Title
 *   handover on scroll (`<RemyPageTitle>`)
 * - Desktop (`>=768px`): collapsible icon-rail sidebar (RTL-friendly logical borders)
 * - Compact (`<768px`): stuck frosted 56px bottom tab bar (`useCoversTabBar` hides it when needed)
 * - Automatically mounts `useNativeFeel()`, `useBackShortcuts()`, `<RemyConfirmHost />`, and
 *   `<RemyToastHost />`
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import { ChevronLeft, PanelLeft } from "lucide-react";
import { RemyConfirmHost } from "./confirm";
import { useNativeFeel } from "./native-feel";
import { useBackShortcuts } from "./overlays";
import { RemyToastHost } from "./toast";

export interface ShellTab {
  id: string;
  label: string;
  icon: ComponentType<{ size?: number; strokeWidth?: number }>;
}

interface LargeTitleState {
  text: string;
  setText: (value: string) => void;
  shown: boolean;
  setShown: (value: boolean) => void;
}

const LargeTitleContext = createContext<LargeTitleState | null>(null);
const TabBarCoverContext = createContext<((covered: boolean) => void) | null>(null);

/** Hides the mobile bottom tab bar while `covered` is true (e.g. full-screen viewer). */
export function useCoversTabBar(covered: boolean): void {
  const setCovered = useContext(TabBarCoverContext);
  useEffect(() => {
    if (!setCovered || !covered) {
      return undefined;
    }
    setCovered(true);
    return () => setCovered(false);
  }, [covered, setCovered]);
}

/**
 * iOS-style Large Title (`<h1>`) at the top of a page. While it is visible in the viewport, the
 * topbar hides its own small title (`aria-hidden` for VoiceOver) and drops its bottom border; once
 * it scrolls away, the topbar smoothly displays the title.
 */
export function RemyPageTitle({ children }: { children: string }) {
  const ctx = useContext(LargeTitleContext);
  const setText = ctx?.setText;
  const setShown = ctx?.setShown;
  const ref = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    setText?.(children);
    return () => {
      setText?.("");
      setShown?.(false);
    };
  }, [children, setShown, setText]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !setShown) {
      return undefined;
    }
    setShown(true);
    const observer = new IntersectionObserver(
      ([entry]) => {
        setShown(Boolean(entry?.isIntersecting));
      },
      { threshold: 0.1 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [setShown]);

  return (
    <h1 ref={ref} className="remy-large-title">
      {children}
    </h1>
  );
}

export interface RemyAppShellProps {
  appName: string;
  tabs: ReadonlyArray<ShellTab>;
  activeTab: string;
  onSelectTab: (id: string) => void;
  onBack?: () => void;
  topRight?: ReactNode;
  banner?: ReactNode;
  sidebarFooter?: ReactNode;
  showNav?: boolean;
  children: ReactNode;
}

export function RemyAppShell({
  appName,
  tabs,
  activeTab,
  onSelectTab,
  onBack,
  topRight,
  banner,
  sidebarFooter,
  showNav = true,
  children,
}: RemyAppShellProps) {
  useNativeFeel();
  useBackShortcuts(onBack);

  const [collapsed, setCollapsed] = useState(false);
  const [tabBarCovered, setTabBarCovered] = useState(false);
  const [largeText, setLargeText] = useState("");
  const [largeShown, setLargeShown] = useState(false);

  const largeCtx = useMemo<LargeTitleState>(
    () => ({ text: largeText, setText: setLargeText, shown: largeShown, setShown: setLargeShown }),
    [largeShown, largeText],
  );

  const activeNav = showNav && tabs.length > 0 && !tabBarCovered;
  const barTitle = largeText || appName;

  return (
    <LargeTitleContext.Provider value={largeCtx}>
      <TabBarCoverContext.Provider value={setTabBarCovered}>
        <div
          className="remy-shell"
          data-nav={activeNav ? "on" : "off"}
          data-sidebar={collapsed ? "collapsed" : "expanded"}
        >
          {showNav && tabs.length > 0 ? (
            <aside className="remy-sidebar" aria-label={appName}>
              <div className="remy-sidebar-brand">{collapsed ? appName.slice(0, 1) : appName}</div>
              <nav className="remy-sidebar-nav">
                {tabs.map((tab) => {
                  const Icon = tab.icon;
                  const active = tab.id === activeTab;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      className={`remy-nav-item${active ? " active" : ""}`}
                      aria-current={active ? "page" : undefined}
                      title={collapsed ? tab.label : undefined}
                      onClick={() => onSelectTab(tab.id)}
                    >
                      <Icon size={18} strokeWidth={active ? 2.25 : 1.75} />
                      <span className="remy-nav-label">{tab.label}</span>
                    </button>
                  );
                })}
              </nav>
              {sidebarFooter && !collapsed ? (
                <div className="remy-sidebar-footer">{sidebarFooter}</div>
              ) : null}
            </aside>
          ) : null}

          <div className="remy-main">
            <header className={`remy-topbar${largeShown ? " quiet" : ""}`}>
              <div className="remy-topbar-left">
                {showNav && tabs.length > 0 ? (
                  <button
                    type="button"
                    className="remy-btn small ghost remy-sidebar-toggle"
                    aria-label="Toggle navigation"
                    onClick={() => setCollapsed((c) => !c)}
                  >
                    <PanelLeft size={16} />
                  </button>
                ) : null}
                {onBack ? (
                  <button
                    type="button"
                    className="remy-btn small ghost"
                    aria-label="Back"
                    onClick={onBack}
                  >
                    <ChevronLeft size={18} />
                  </button>
                ) : null}
                <span
                  className={`remy-topbar-title${largeShown ? " hidden-title" : ""}`}
                  aria-hidden={largeShown || undefined}
                >
                  {barTitle}
                </span>
              </div>
              {topRight ? <div className="remy-topbar-actions">{topRight}</div> : null}
            </header>

            <main id="page" className="remy-page">
              <div className="remy-page-inner">
                {banner}
                {children}
              </div>
            </main>
          </div>

          {activeNav ? (
            <nav className="remy-bottom-tabs" aria-label="Primary navigation">
              {tabs.map((tab) => {
                const Icon = tab.icon;
                const active = tab.id === activeTab;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    className={`remy-tab-btn${active ? " active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => onSelectTab(tab.id)}
                  >
                    <Icon size={20} strokeWidth={active ? 2.25 : 1.75} />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </nav>
          ) : null}

          <RemyConfirmHost />
          <RemyToastHost />
        </div>
      </TabBarCoverContext.Provider>
    </LargeTitleContext.Provider>
  );
}
