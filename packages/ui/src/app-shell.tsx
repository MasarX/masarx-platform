"use client";

import * as React from "react";
import { usePathname } from "next/navigation";
import { getUiDefaults } from "@masarx/config";
import { Drawer, DrawerClose, DrawerContent, DrawerTitle, DrawerTrigger } from "./drawer";
import { createUiTranslator } from "./i18n";
import { KeyboardShortcutsHelp } from "./keyboard-shortcuts-help";
import { useKeyboardShortcuts, type ShortcutDef } from "./hooks/use-keyboard-shortcuts";
import { formatReferenceValue } from "./resource-utils";
import {
  buildLegacyNavigationStorageKey,
  buildNavigationStorageKey,
  NavigationStateProvider,
  useNavigationState,
} from "./navigation-preferences";
import { isActivePath, type NavigationItem, type NavigationSection } from "./navigation";
import { useUiNavigation } from "./ui-navigation-context";
import { normalizePath } from "./navigation-paths";
import { reportUiEvent } from "./reporting";
import { clearFormDrafts } from "./use-form-draft";
import { cn } from "./utils";
import { resolveSafeAppBasePath, resolveSafeHref, isTrustedUrl } from "./url-guard";

const uiDefaults = getUiDefaults();

type AppShellLayout = "full" | "contained";

type AppShellAccountMenu = {
  label?: string | null;
  content: React.ReactNode;
};

type AppShellProps = {
  appName: string;
  children: React.ReactNode;
  sidebar?: React.ReactNode;
  accountMenu?: AppShellAccountMenu | null;
  layout?: AppShellLayout;
  layoutMaxWidth?: string;
  appKey?: string;
  userId?: string | null;
};

type AppShellLayoutProps = Omit<
  AppShellProps,
  "userId" | "layout" | "layoutMaxWidth"
> & {
  layout: AppShellLayout;
  layoutMaxWidth: string;
};

type BreadcrumbMatch = {
  section: NavigationSection;
  trail: NavigationItem[];
  tail: Array<{ label: string; href: string | null }>;
} | null;

function buildBreadcrumbTrail({
  sections,
  pathname,
  basePath,
}: {
  sections: NavigationSection[];
  pathname: string;
  basePath?: string;
}): BreadcrumbMatch {
  const safeBasePath = resolveSafeAppBasePath(basePath ?? "");
  const matches: Array<{ score: number; section: NavigationSection; trail: NavigationItem[]; path: string }> = [];
  const normalizedBasePath = safeBasePath ?? undefined;
  const normalizedPathname = normalizePath(pathname, normalizedBasePath);

  const walk = ({
    section,
    items,
    trail,
  }: {
    section: NavigationSection;
    items: NavigationItem[];
    trail: NavigationItem[];
  }) => {
    for (const item of items) {
      const hasLabel = Boolean(item.label?.trim());
      const nextTrail = hasLabel ? [...trail, item] : trail;
      if (
        item.href &&
        isActivePath(normalizedPathname, item.href, normalizedBasePath)
      ) {
        const path = normalizePath(item.href, normalizedBasePath);
        matches.push({ score: path.length, section, trail: nextTrail, path });
      }
      if (Array.isArray(item.items) && item.items.length > 0) {
        walk({ section, items: item.items, trail: nextTrail });
      }
    }
  };

  for (const section of sections) {
    walk({ section, items: section.items, trail: [] });
  }

  const best = matches.sort((left, right) => right.score - left.score)[0];
  if (!best) return null;
  const parts = normalizedPathname.startsWith(best.path + "/")
    ? normalizedPathname.slice(best.path.length + 1).split("/").filter(Boolean)
    : [];
  let path = best.path;
  const tail = parts.map((part, index) => {
    path += "/" + part;
    let label = part;
    try { label = decodeURIComponent(part); } catch { /* Keep malformed route text escaped. */ }
    return {
      label: formatReferenceValue(label),
      href: index === parts.length - 1 ? null : resolveSafeHref(normalizedBasePath ?? "", path),
    };
  });
  return { section: best.section, trail: best.trail, tail };
}

function AppShellBreadcrumbs() {
  const t = createUiTranslator("ui.appShell");
  const navigation = useUiNavigation();
  const pathname = usePathname();

  const sections = navigation?.sections ?? [];
  const basePath = navigation?.basePath;
  const match = React.useMemo<BreadcrumbMatch>(() => {
    if (!pathname || sections.length === 0) return null;
    return buildBreadcrumbTrail({ sections, pathname, basePath });
  }, [basePath, pathname, sections]);

  if (!match) return null;
  if (match.trail.length === 0) return null;

  const crumbs = match.trail.filter((item) => item.label?.trim());
  if (crumbs.length === 0) return null;

  return (
    <nav aria-label={t("breadcrumb")} data-testid="app-shell-breadcrumbs">
      <ol className="flex flex-wrap items-center gap-1 text-xs font-medium text-ui-muted">
        <li className="truncate">{match.section.label}</li>
        {crumbs.map((crumb, index) => {
          const isLast = index === crumbs.length - 1 && match.tail.length === 0;
          const separator = (
            <span className="px-1 text-ui-muted/60" aria-hidden>
              /
            </span>
          );
          const content = isLast ? (
            <span className="truncate text-ui-ink">{crumb.label}</span>
          ) : crumb.href && isTrustedUrl(crumb.href) ? (
            <a
              href={crumb.href}
              className="truncate transition hover:text-ui-ink"
            >
              {crumb.label}
            </a>
          ) : (
            <span className="truncate">{crumb.label}</span>
          );

          return (
            <React.Fragment key={crumb.id}>
              <li aria-hidden>{separator}</li>
              <li className="max-w-[220px]">{content}</li>
            </React.Fragment>
          );
        })}
        {match.tail.map((segment, index) => (
          <li key={index} className="max-w-[220px] truncate">
            <span className="px-1 text-ui-muted/60" aria-hidden>/</span>
            {segment.href ? <a href={segment.href}>{segment.label}</a> : <span aria-current="page">{segment.label}</span>}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function AppShellAccountMenuButton({
  accountMenu,
  testIdPrefix,
}: {
  accountMenu: AppShellAccountMenu;
  testIdPrefix: string;
}) {
  const t = createUiTranslator("ui.appShell.userMenu");
  const label = accountMenu.label?.trim() || null;
  return (
    <Drawer>
      <DrawerTrigger asChild>
        <button
          type="button"
          className="inline-flex min-h-[44px] min-w-0 max-w-[14rem] items-center rounded-lg border border-ui-border/60 bg-ui-highlight/50 px-3 text-xs font-medium text-ui-ink transition hover:bg-ui-highlight lg:min-h-0 lg:py-1.5"
          aria-label={label ? t("open", { user: label }) : t("title")}
          data-testid={`${testIdPrefix}-app-shell-account-open`}
        >
          {label ? (
            <span className="truncate" data-evidence-mask="context-identity">
              {label}
            </span>
          ) : (
            <span className="truncate">{t("title")}</span>
          )}
        </button>
      </DrawerTrigger>
      <DrawerContent
        side="end"
        className="max-w-sm"
        aria-describedby={undefined}
        data-testid={`${testIdPrefix}-app-shell-account-menu`}
      >
        <div className="mb-4 flex items-center justify-between gap-3">
          <DrawerTitle>{t("title")}</DrawerTitle>
          <DrawerClose asChild>
            <button
              type="button"
              className="rounded-md border border-ui-border px-3 py-1.5 text-xs font-medium text-ui-muted transition hover:text-ui-ink"
            >
              {t("close")}
            </button>
          </DrawerClose>
        </div>
        {accountMenu.content}
      </DrawerContent>
    </Drawer>
  );
}

function AppShellLayout({
  appName,
  children,
  sidebar,
  accountMenu,
  layout,
  layoutMaxWidth,
  appKey,
}: AppShellLayoutProps) {
  const t = createUiTranslator("ui.appShell");
  const navT = createUiTranslator("ui.navigation");
  const [shortcutHelpOpen, setShortcutHelpOpen] = React.useState(false);
  const shellShortcuts: ShortcutDef[] = [{
    combo: "?",
    action: () => setShortcutHelpOpen((open) => !open),
    description: t("shortcuts.showKeyboardShortcuts"),
  }];
  useKeyboardShortcuts(shellShortcuts);
  const {
    sidebarCollapsed,
    toggleSidebarCollapsed,
    hydrated,
    layoutMode,
    toggleLayoutMode,
  } =
    useNavigationState();
  const layoutModeOptions = Array.isArray(uiDefaults.layout.modeOptions)
    ? uiDefaults.layout.modeOptions
    : [];
  const resolvedLayoutOptions =
    layoutModeOptions.length > 0 ? layoutModeOptions : ["full", "contained"];
  const activeLayout = resolvedLayoutOptions.includes(layoutMode ?? layout)
    ? (layoutMode ?? layout)
    : resolvedLayoutOptions[0] ?? layout;
  const canToggleLayout = resolvedLayoutOptions.length > 1;
  const telemetryContext = appKey ?? appName;
  const testIdPrefix = appKey ?? "app";
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);
  const layoutStyle = {
    "--ui-layout-max-width":
      activeLayout === "contained" ? layoutMaxWidth : "100%",
  } as React.CSSProperties;
  const navToggleLabel = sidebarCollapsed
    ? navT("expandLabel")
    : navT("collapseLabel");
  const navToggleAria = sidebarCollapsed
    ? navT("expandAria")
    : navT("collapseAria");
  const layoutToggleLabel =
    activeLayout === "contained"
      ? t("layoutFullLabel")
      : t("layoutContainedLabel");
  const layoutToggleAria =
    activeLayout === "contained"
      ? t("layoutFullAria")
      : t("layoutContainedAria");
  const handleSidebarToggle = React.useCallback(() => {
    const nextState = sidebarCollapsed ? "expanded" : "collapsed";
    toggleSidebarCollapsed();
    reportUiEvent({
      type: "ui.navigation.sidebar.toggle",
      timestamp: new Date().toISOString(),
      context: telemetryContext,
      name: nextState,
    });
  }, [sidebarCollapsed, telemetryContext, toggleSidebarCollapsed]);
  const handleLayoutToggle = React.useCallback(() => {
    if (!canToggleLayout) return;
    const nextLayout = activeLayout === "contained" ? "full" : "contained";
    toggleLayoutMode();
    reportUiEvent({
      type: "ui.layout.mode.toggle",
      timestamp: new Date().toISOString(),
      context: telemetryContext,
      name: nextLayout,
    });
  }, [activeLayout, canToggleLayout, telemetryContext, toggleLayoutMode]);
  const sidebarContent = sidebar ? (
    sidebar
  ) : (
    <>
      <div className="text-lg font-semibold">{appName}</div>
      <div className="mt-3 text-sm text-ui-muted">{t("sidebarHint")}</div>
    </>
  );

  const showMainToggles = canToggleLayout || Boolean(sidebarContent);

  return (
    <div
      className="relative min-h-screen bg-ui-paper text-ui-ink lg:h-screen lg:overflow-hidden"
      style={layoutStyle}
    >
      <nav aria-label={t("skipToContent")}>
        <a
          href="#main-content"
          className="sr-only focus:fixed focus:start-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-ui-surface focus:px-3 focus:py-2 focus:text-sm focus:text-ui-ink focus:shadow-soft focus:outline-none"
        >
          {t("skipToContent")}
        </a>
      </nav>
      <KeyboardShortcutsHelp open={shortcutHelpOpen} onOpenChange={setShortcutHelpOpen} shortcuts={shellShortcuts} />
      <Drawer open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <DrawerContent side="left" className="max-w-xs">
          <div className="flex items-center justify-between gap-3">
            <div className="text-base font-semibold text-ui-ink">{appName}</div>
            <DrawerClose asChild>
              <button
                type="button"
                className="rounded-md border border-ui-border px-3 py-1.5 text-xs font-medium text-ui-muted transition hover:text-ui-ink"
                aria-label={navT("closeMobileAria")}
                data-testid={`${testIdPrefix}-app-shell-mobile-close`}
              >
                {navT("closeMobileLabel")}
              </button>
            </DrawerClose>
          </div>
          <div className="mt-4 space-y-4">{sidebarContent}</div>
        </DrawerContent>
      </Drawer>
      <div
        className={cn(
          // Below lg the document scrolls and the page gets the width; lg keeps the fixed frame (#433).
          "relative mx-auto flex w-full flex-col gap-3 px-3 py-3 sm:gap-6 sm:px-4 sm:py-6 lg:h-full lg:flex-row lg:gap-0 lg:px-0 lg:py-0",
          activeLayout === "contained"
            ? "max-w-[var(--ui-layout-max-width)]"
            : "max-w-none"
        )}
      >
        <div className="flex items-center justify-between gap-3 lg:hidden">
          <div className="text-sm font-semibold text-ui-ink">{appName}</div>
          <button
            type="button"
            className="min-h-[44px] rounded-lg border border-ui-border/60 bg-ui-highlight/50 px-3 text-xs font-medium text-ui-muted transition hover:bg-ui-highlight hover:text-ui-ink"
            onClick={() => setMobileNavOpen(true)}
            aria-label={navT("openMobileAria")}
            data-testid={`${testIdPrefix}-app-shell-mobile-open`}
          >
            {navT("openMobileLabel")}
          </button>
        </div>
        <aside
          aria-labelledby={`${testIdPrefix}-app-shell-name`}
          className={cn(
            "hidden shrink-0 bg-ui-paper lg:block lg:transition-all",
            sidebarCollapsed
              ? "lg:w-0 lg:overflow-hidden lg:opacity-0 lg:pointer-events-none"
              : "lg:w-72 lg:border-e lg:border-ui-border/70"
          )}
          aria-hidden={sidebarCollapsed || undefined}
          data-testid={`${testIdPrefix}-app-shell-sidebar`}
        >
          <div
            className={cn(
              "lg:h-full lg:overflow-y-auto motion-safe:animate-fade-in",
              !hydrated && "opacity-0"
            )}
          >
            <div className="flex items-center justify-between gap-3 border-b border-ui-accent/20 bg-ui-highlight/30 px-4 py-4">
              <div
                id={`${testIdPrefix}-app-shell-name`}
                className="text-sm font-semibold text-ui-ink"
              >
                {appName}
              </div>
              <div className="flex items-center gap-2">
                {canToggleLayout ? (
                  <button
                    type="button"
                    className="rounded-md border border-ui-border/60 bg-ui-highlight/40 px-2 py-1 text-xs font-medium text-ui-muted transition hover:bg-ui-highlight hover:text-ui-ink"
                    onClick={handleLayoutToggle}
                    aria-label={layoutToggleAria}
                    data-testid={`${testIdPrefix}-app-shell-layout-toggle`}
                  >
                    {layoutToggleLabel}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="rounded-md border border-ui-border px-2 py-1 text-xs font-medium text-ui-muted transition hover:text-ui-ink"
                  onClick={handleSidebarToggle}
                  aria-label={navToggleAria}
                  data-testid={`${testIdPrefix}-app-shell-sidebar-toggle`}
                >
                  {navToggleLabel}
                </button>
              </div>
            </div>
            <div className="space-y-4 px-4 py-4">{sidebarContent}</div>
          </div>
        </aside>
        <main
          id="main-content"
          tabIndex={-1}
          className={cn(
            "flex-1 min-w-0 min-h-0 flex flex-col motion-safe:animate-fade-up sm:rounded-xl sm:bg-ui-surface sm:p-6 sm:shadow-soft lg:rounded-none lg:shadow-none lg:p-10 lg:pb-0"
          )}
        >
          <div
            className={cn(
              "mb-4 shrink-0 items-center justify-between gap-3 rounded-lg bg-ui-highlight/30 border-b border-b-ui-accent/20 px-3 pb-3 pt-2 has-[nav]:flex",
              accountMenu ? "flex" : "hidden",
              showMainToggles && "lg:flex"
            )}
            data-testid={`${testIdPrefix}-app-shell-toolbar`}
          >
            <AppShellBreadcrumbs />
            <div className="ms-auto flex min-w-0 items-center gap-2">
              {showMainToggles ? (
                <div className="hidden items-center gap-2 lg:flex">
                  <button
                    type="button"
                    className="rounded-lg border border-ui-border/60 bg-ui-highlight/50 px-3 py-1.5 text-xs font-medium text-ui-muted transition hover:bg-ui-highlight hover:text-ui-ink"
                    onClick={handleSidebarToggle}
                    aria-label={navToggleAria}
                    data-testid={`${testIdPrefix}-app-shell-sidebar-toggle-main`}
                  >
                    {navToggleLabel}
                  </button>
                  {canToggleLayout ? (
                    <button
                      type="button"
                      className="rounded-lg border border-ui-border/60 bg-ui-highlight/50 px-3 py-1.5 text-xs font-medium text-ui-muted transition hover:bg-ui-highlight hover:text-ui-ink"
                      onClick={handleLayoutToggle}
                      aria-label={layoutToggleAria}
                      data-testid={`${testIdPrefix}-app-shell-layout-toggle-main`}
                    >
                      {layoutToggleLabel}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {accountMenu ? (
                <AppShellAccountMenuButton accountMenu={accountMenu} testIdPrefix={testIdPrefix} />
              ) : null}
            </div>
          </div>
          {/* At lg the scroll area runs to the window edge, so content is never clipped above it. */}
          <div
            className="flex-1 min-w-0 min-h-0 overflow-x-clip lg:overflow-x-hidden lg:overflow-y-auto lg:pb-10"
            data-testid={`${testIdPrefix}-app-shell-content`}
          >
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}

/**
 * Application shell with sidebar, skip link, and layout-aware content container.
 */
export function AppShell({
  appName,
  children,
  sidebar,
  accountMenu,
  layout,
  layoutMaxWidth,
  appKey = "app",
  userId,
}: AppShellProps) {
  const navigationDefaults = uiDefaults.navigation;
  const resolvedLayout = layout ?? uiDefaults.layout.mode;
  const resolvedLayoutMaxWidth = layoutMaxWidth ?? uiDefaults.layout.maxWidth;
  const resolvedLayoutOptions = Array.isArray(uiDefaults.layout.modeOptions)
    ? uiDefaults.layout.modeOptions
    : [];
  const storageKey = buildNavigationStorageKey(appKey, userId);
  React.useEffect(() => {
    // A signed-out shell (explicit null user) drops drafts left by the previous session.
    if (userId === null) clearFormDrafts();
  }, [userId]);
  const legacyStorageKey = buildLegacyNavigationStorageKey(appKey, userId);
  return (
    <NavigationStateProvider
      storageKey={storageKey}
      legacyStorageKey={legacyStorageKey}
      maxFavorites={navigationDefaults.maxFavorites}
      maxRecents={navigationDefaults.maxRecents}
      defaultSidebarCollapsed={navigationDefaults.sidebarCollapsed}
      defaultCollapsedSections={navigationDefaults.collapsedSections}
      defaultLayoutMode={resolvedLayout}
      layoutModeOptions={
        resolvedLayoutOptions.length > 0
          ? resolvedLayoutOptions
          : [resolvedLayout]
      }
    >
      <AppShellLayout
        appName={appName}
        children={children}
        sidebar={sidebar}
        accountMenu={accountMenu}
        layout={resolvedLayout}
        layoutMaxWidth={resolvedLayoutMaxWidth}
        appKey={appKey}
      />
    </NavigationStateProvider>
  );
}
