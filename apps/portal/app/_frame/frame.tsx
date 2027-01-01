"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { canWriteOperations, createUiClient, type UiNavigationSection, type UiNotification } from "@masarx/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getUiDefaults } from "@masarx/config";
import { cn, reportUiEvent, resolveCapabilitySet } from "@masarx/ui/client";
import { Drawer, DrawerContent, DrawerTitle } from "../../../../packages/ui/src/drawer";
import { KeyboardShortcutsHelp } from "../../../../packages/ui/src/keyboard-shortcuts-help";
import { isEditableTarget, matchesShortcut } from "../../../../packages/ui/src/keyboard-shortcuts";
import {
  buildLegacyNavigationStorageKey,
  buildNavigationStorageKey,
  NavigationStateProvider,
  useNavigationState,
} from "../../../../packages/ui/src/navigation-preferences";
import { useReadRegistry } from "../../../../packages/ui/src/read-registry-client";
import { useHydrated } from "../../../../packages/ui/src/hooks/use-hydrated";
import { normalizePath } from "../../../../packages/ui/src/navigation-paths";
import { billingScope, type BillingAccess } from "../billing/decision";
import { BillingContext, PortalRecovery, useBillingAccess } from "../billing/recovery";
import { Icon, isIconName } from "../_kit";
import { AccountMenu, useScopeName, type Account } from "./account-menu";
import { BrandMark } from "./brand";
import { activeItemId, hasGroups, splitMenu, type MenuSection } from "./menu";
import { barButton, ThemeMenu } from "./theme-menu";
import { NotificationCenter, type Notification } from "../../../../packages/ui/src/notification-center";

const loadSearch = () => import("./search").then((mod) => ({ default: mod.Search }));
const Search = React.lazy(loadSearch);

const { navigation: defaults, layout } = getUiDefaults();

export type FrameProps = {
  billing?: BillingAccess;
  appName: string;
  locale: string;
  basePath: string;
  sections: UiNavigationSection[];
  capabilities: string[];
  organizationId: string | null;
  account: Account;
  /** The skip link, rendered on the server so it is there before scripts load. */
  skipLink: React.ReactNode;
  children: React.ReactNode;
};

/** The Portal's own frame: one dark bar, the menu at the side (a drawer below lg) and the page. */
export function Frame(props: FrameProps) {
  const userId = props.account.id;
  return (
    <NavigationStateProvider
      storageKey={buildNavigationStorageKey("portal", userId)}
      legacyStorageKey={buildLegacyNavigationStorageKey("portal", userId)}
      maxFavorites={defaults.maxFavorites}
      maxRecents={defaults.maxRecents}
      defaultSidebarCollapsed={defaults.sidebarCollapsed}
      defaultCollapsedSections={defaults.collapsedSections}
      defaultLayoutMode={layout.mode}
      layoutModeOptions={[...layout.modeOptions]}
    >
      {props.billing ? <CheckedFrame {...props} billing={props.billing} /> : <FrameBody {...props} />}
    </NavigationStateProvider>
  );
}

function CheckedFrame(props: FrameProps & { billing: BillingAccess }) {
  const { billing, account, organizationId } = props;
  const scope = billingScope(account.id, organizationId, account.scopeType, account.scopeId);
  const access = useBillingAccess(billing, scope, account.id, organizationId);
  return <FrameBody {...props} billing={access} />;
}

function FrameBody({ billing, appName, locale, basePath, sections, capabilities, organizationId, account, skipLink, children }: Omit<FrameProps, "billing"> & { billing?: BillingAccess | null }) {
  const t = useTranslations("portal.frame");
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const blocked = billing !== undefined && !canWriteOperations(billing?.state);
  const isBilling = normalizePath(pathname, basePath) === "/billing";
  const queryClient = useQueryClient();
  const hydrated = useHydrated();
  const scopeName = useScopeName();
  const { recents, recordRecent, sidebarCollapsed: collapsed, toggleSidebarCollapsed } = useNavigationState();
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [shortcutsOpen, setShortcutsOpen] = React.useState(false);
  const content = React.useRef<HTMLDivElement>(null);
  const { id: userId, scopeType, scopeId } = account;
  const notificationClient = React.useMemo(() => createUiClient(), []);
  const notificationsQuery = useQuery({
    queryKey: ["portal-notifications", userId, organizationId, scopeType, scopeId],
    queryFn: () => notificationClient.listNotifications(50),
    enabled: Boolean(userId) && !blocked,
    staleTime: 30_000,
  });

  const { data: registry, isError } = useReadRegistry({ userId, scopeType, scopeId, organizationId, enabled: Boolean(userId), staleTime: 60_000 });
  const allowed = React.useMemo(() => resolveCapabilitySet(capabilities), [capabilities]);
  const { menu, searchOnly } = React.useMemo(
    () => splitMenu(sections, { capabilities: allowed, scopeType, scopeId, organizationId, registry }, basePath),
    [sections, allowed, scopeType, scopeId, organizationId, registry, basePath]
  );
  const active = activeItemId(menu, pathname, basePath);
  const notifications = React.useMemo<Notification[]>(
    () => (notificationsQuery.data?.items ?? []).map((row: UiNotification) => ({
      id: row.id,
      type: row.type,
      title: row.title,
      titleAr: row.title_ar,
      body: row.body,
      bodyAr: row.body_ar,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
      readAt: row.read_at,
      createdAt: row.created_at,
      route: row.route_portal,
    })),
    [notificationsQuery.data?.items],
  );
  const markNotificationRead = React.useCallback((id: string) => {
    void notificationClient.markNotificationRead(id).then(() => queryClient.invalidateQueries({ queryKey: ["portal-notifications"] }));
  }, [notificationClient, queryClient]);
  const markAllNotificationsRead = React.useCallback(() => {
    void notificationClient.markAllNotificationsRead().then(() => queryClient.invalidateQueries({ queryKey: ["portal-notifications"] }));
  }, [notificationClient, queryClient]);

  const toggleMenu = React.useCallback(() => {
    toggleSidebarCollapsed();
    reportUiEvent({ type: "ui.navigation.sidebar.toggle", timestamp: new Date().toISOString(), context: "portal", name: collapsed ? "expanded" : "collapsed" });
  }, [collapsed, toggleSidebarCollapsed]);

  const shortcuts = React.useMemo(
    () => [
      { combo: defaults.commandPaletteShortcut, action: () => setSearchOpen(true), description: t("palette.title"), group: t("shortcuts.group") },
      { combo: defaults.toggleShortcut, action: toggleMenu, description: t("shortcuts.menu"), group: t("shortcuts.group") },
      { combo: "?", action: () => setShortcutsOpen((open) => !open), description: t("shortcuts.help"), group: t("shortcuts.group") },
    ],
    [t, toggleMenu]
  );
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (blocked || event.defaultPrevented || event.repeat || isEditableTarget(event.target)) return;
      const shortcut = shortcuts.find(({ combo }) => matchesShortcut(event, combo));
      if (!shortcut) return;
      event.preventDefault();
      shortcut.action();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [blocked, shortcuts]);

  // At lg the page scrolls in its own box, which the browser does not reset between pages.
  React.useEffect(() => {
    if (!window.location.hash) content.current?.scrollTo?.({ top: 0 });
  }, [pathname]);

  const where = scopeName(account.scopeType, account.scopeName) || account.organization;
  const place = account.scopeName ?? account.organization ?? where;
  const menuProps = {
    menu,
    active,
    onOpen: (id: string) => {
      recordRecent(id);
      setMenuOpen(false);
    },
  };

  return (
    <div className="flex min-h-dvh flex-col bg-ui-paper text-ui-ink lg:h-dvh lg:overflow-hidden print:h-auto print:overflow-visible">
      {skipLink}
      <header className="ui-chrome-surface print:hidden sticky top-0 z-40 flex h-14 shrink-0 items-center gap-1 border-b border-ui-border px-1 lg:static lg:h-[52px] lg:gap-2 lg:px-4" data-testid="portal-app-shell-toolbar">
        <button type="button" className={cn(barButton, "lg:hidden")} aria-label={t("menu.open")} disabled={!hydrated} aria-busy={!hydrated || undefined} onClick={() => setMenuOpen(true)} data-testid="portal-app-shell-mobile-open">
          <Icon name="menu" size={20} />
        </button>
        <Link href="/" className="flex min-h-[44px] min-w-0 items-center gap-2 rounded-lg px-1 text-[15px] font-semibold text-ui-ink no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent">
          <BrandMark />
          <bdi className={cn("truncate", place && "max-lg:hidden")}>{appName}</bdi>
          {place ? (
            // One element for every width: a hidden copy of the name could not be checked and masked in screenshots.
            <bdi className="truncate lg:ms-1 lg:min-w-0 lg:border-s lg:border-ui-border lg:ps-3 lg:text-[13px] lg:font-normal lg:text-ui-muted" title={where ?? undefined} data-evidence-mask="context-identity">
              {place}
            </bdi>
          ) : null}
          <span className="sr-only">{t("home")}</span>
        </Link>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => setSearchOpen(true)}
          onPointerEnter={() => void loadSearch()}
          onFocus={() => void loadSearch()}
          disabled={!hydrated || blocked}
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center gap-2 rounded-[var(--ui-radius-control)] text-[13px] text-ui-ink hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent lg:h-[34px] lg:w-80 lg:justify-start lg:border lg:border-ui-border lg:bg-ui-highlight lg:px-3 lg:text-ui-muted"
          data-testid="portal-navigation-command-palette"
        >
          <Icon name="search" className="max-lg:h-5 max-lg:w-5" />
          <span className="truncate max-lg:sr-only">{t(allowed.has("*") || allowed.has("shipments.read") ? "palette.placeholder" : "palette.placeholderPages")}</span>
          <kbd className="ms-auto rounded bg-ui-paper px-1.5 font-mono text-xs max-lg:hidden">
            <bdi>{hydrated && /mac|iphone|ipad/i.test(navigator.platform) ? t("palette.keysMac") : t("palette.keys")}</bdi>
          </kbd>
        </button>
        <ThemeMenu className="max-sm:hidden" />
        <AccountMenu showBilling={billing?.canRead && !isBilling} account={account} capabilities={capabilities} scopes={registry?.scopes ?? []} onShortcuts={() => setShortcutsOpen(true)} />
        {!blocked && <NotificationCenter
          notifications={notifications}
          unreadCount={notificationsQuery.data?.unread_count ?? 0}
          onMarkRead={markNotificationRead}
          onMarkAllRead={markAllNotificationsRead}
          locale={locale}
          onNotificationClick={(notification) => {
            if (notification.route) router.push(notification.route);
          }}
          timeZone={account.details.find((detail) => /time.?zone/i.test(detail.key))?.value || "UTC"}
        />}
      </header>

      <Drawer open={menuOpen} onOpenChange={setMenuOpen}>
        <DrawerContent side="start" className="flex max-w-[300px] flex-col gap-2 p-2" aria-describedby={undefined}>
          <div className="flex items-center gap-2 ps-3">
            <DrawerTitle className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ui-ink">
              <bdi>{appName}</bdi>
            </DrawerTitle>
            <button type="button" className={barButton} aria-label={t("menu.close")} onClick={() => setMenuOpen(false)} data-testid="portal-app-shell-mobile-close">
              <Icon name="x" size={18} />
            </button>
          </div>
          <Menu {...menuProps} />
          <div className="mt-auto flex items-center justify-between border-t border-ui-border ps-3 pt-2 text-ui-muted sm:hidden">
            {t("theme.label")}
            <ThemeMenu />
          </div>
        </DrawerContent>
      </Drawer>

      <div className="flex min-h-0 flex-1">
        <aside
          className={cn("hidden shrink-0 flex-col border-e border-ui-border bg-ui-paper lg:flex print:hidden", collapsed ? "w-14" : "w-[216px]")}
          data-collapsed={collapsed}
          data-testid="portal-app-shell-sidebar"
          data-navigation-registry-state={isError ? "error" : registry ? "ready" : "loading"}
        >
          <div className="min-h-0 flex-1 overflow-y-auto p-2 pb-5 [mask-image:linear-gradient(to_bottom,black_calc(100%-20px),transparent)]">
            <Menu {...menuProps} collapsed={collapsed} />
          </div>
          <button
            type="button"
            onClick={toggleMenu}
            disabled={!hydrated}
            aria-label={collapsed ? t("menu.expand") : t("menu.collapse")}
            title={collapsed ? t("menu.expand") : t("menu.collapse")}
            aria-expanded={!collapsed}
            className="m-2 inline-flex h-9 w-9 items-center justify-center self-end rounded-[var(--ui-radius-control)] text-ui-muted hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
            data-testid="portal-app-shell-sidebar-toggle-main"
          >
            <Icon name="panel" className="ltr:-scale-x-100" />
          </button>
        </aside>
        <main id="main-content" tabIndex={-1} className="flex min-w-0 flex-1 flex-col focus:outline-none">
          <div ref={content} className="min-w-0 flex-1 overflow-x-clip px-4 pb-8 pt-4 lg:min-h-0 lg:overflow-y-auto lg:overflow-x-hidden lg:px-6 print:overflow-visible print:p-0" data-testid="portal-app-shell-content">
            {billing === undefined ? children : billing === null ? (
              <div role="status" aria-busy="true">{t("states.loading")}</div>
            ) : isBilling && billing.state ? (
              <BillingContext.Provider value={billing}>{children}</BillingContext.Provider>
            ) : <PortalRecovery access={billing}>{children}</PortalRecovery>}
          </div>
        </main>
      </div>

      <KeyboardShortcutsHelp open={shortcutsOpen} onOpenChange={setShortcutsOpen} shortcuts={shortcuts} title={t("shortcuts.title")} />
      {searchOpen && !blocked ? (
        <React.Suspense fallback={null}>
          <Search
            onClose={() => setSearchOpen(false)}
            menu={menu}
            searchOnly={searchOnly}
            recents={recents}
            onRecordRecent={recordRecent}
            capabilities={allowed}
            registry={registry}
            basePath={basePath}
          />
        </React.Suspense>
      ) : null}
    </div>
  );
}

function Menu({ menu, active, collapsed, onOpen }: { menu: MenuSection[]; active: string | null; collapsed?: boolean; onOpen: (id: string) => void }) {
  const t = useTranslations("portal.frame.menu");
  const id = React.useId();
  const grouped = hasGroups(menu);
  const list = React.useRef<HTMLElement>(null);
  // A long menu keeps the open page in sight.
  React.useEffect(() => {
    list.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  return (
    <nav ref={list} aria-label={t("label")} data-testid="navigation-list">
      {menu.map((section, index) => {
        const titled = grouped && section.items.length > 1;
        const titleId = `${id}-${section.id}`;
        return (
          <div key={section.id} className={cn(grouped && index > 0 && (collapsed || !titled) && "mt-1.5 border-t border-ui-border pt-1.5")}>
            {titled ? (
              <div id={titleId} className={cn("px-2.5 pb-0.5 pt-2 text-xs font-semibold text-ui-subtle", collapsed && "sr-only")}>
                {section.label}
              </div>
            ) : null}
            <ul aria-labelledby={titled ? titleId : undefined} data-testid={`navigation-section-items-${section.id}`}>
              {section.items.map((item) => {
                const current = item.id === active;
                return (
                  <li key={item.id} data-testid={`navigation-item-${item.id}`}>
                    <Link
                      href={item.href ?? "/"}
                      aria-current={current ? "page" : undefined}
                      title={collapsed ? item.label : undefined}
                      onClick={() => onOpen(item.id)}
                      className={cn(
                        "flex min-h-[44px] items-center gap-2.5 rounded-lg px-2.5 text-sm no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent",
                        grouped ? "lg:min-h-[30px]" : "lg:min-h-[36px]",
                        collapsed && "justify-center",
                        current ? "bg-ui-action font-semibold text-ui-action-ink" : "text-ui-ink hover:bg-ui-highlight"
                      )}
                    >
                      <Icon name={isIconName(item.icon) ? item.icon : "list"} />
                      <span className={cn("truncate", collapsed && "sr-only")}>{item.label}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}
