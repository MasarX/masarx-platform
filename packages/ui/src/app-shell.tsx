"use client";

import * as React from "react";
import { getUiDefaults } from "@masarx/config";
import { Breadcrumbs } from "./breadcrumbs";
import { Drawer, DrawerClose, DrawerContent, DrawerTitle, DrawerTrigger } from "./drawer";
import { createUiTranslator } from "./i18n";
import { KeyboardShortcutsHelp } from "./keyboard-shortcuts-help";
import { SkipLink } from "./skip-link";
import { useHydrated } from "./hooks/use-hydrated";
import { useKeyboardShortcuts, type ShortcutDef } from "./hooks/use-keyboard-shortcuts";
import {
  buildLegacyNavigationStorageKey,
  buildNavigationStorageKey,
  NavigationStateProvider,
  useNavigationState,
} from "./navigation-preferences";
import { reportUiEvent } from "./reporting";
import { clearFormDrafts } from "./use-form-draft";
import { cn } from "./utils";
import type { TenantBrandingConfig } from "@masarx/config/tenant-branding";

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
  branding?: TenantBrandingConfig;
};

type AppShellLayoutProps = Omit<
  AppShellProps,
  "userId" | "layout" | "layoutMaxWidth"
> & {
  layout: AppShellLayout;
  layoutMaxWidth: string;
};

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
          className="inline-flex min-h-[44px] min-w-0 max-w-[14rem] items-center rounded-lg border border-ui-border/60 bg-ui-highlight/50 px-3 text-xs font-medium text-ui-ink transition hover:bg-ui-highlight disabled:opacity-100 lg:min-h-0 lg:py-1.5"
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
  branding,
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
  const clientHydrated = useHydrated();
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);
  const layoutStyle = {
    "--ui-layout-max-width":
      activeLayout === "contained" ? layoutMaxWidth : "100%",
    "--action": branding?.primaryColor,
    "--action-ink": branding?.primaryInk,
    "--accent": branding?.accentColor,
    "--accent-ink": branding?.accentInk,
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
      <div className="flex items-center gap-2 text-lg font-semibold"><ShellBrandMark branding={branding} />{appName}</div>
      <div className="mt-3 text-sm text-ui-muted">{t("sidebarHint")}</div>
    </>
  );

  const showMainToggles = canToggleLayout || Boolean(sidebarContent);

  return (
    <div
      className="relative min-h-screen bg-ui-paper text-ui-ink lg:h-screen lg:overflow-hidden"
      style={layoutStyle}
    >
      <SkipLink />
      <KeyboardShortcutsHelp open={shortcutHelpOpen} onOpenChange={setShortcutHelpOpen} shortcuts={shellShortcuts} />
      <Drawer open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
        <DrawerContent side="left" className="max-w-xs">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-base font-semibold text-ui-ink"><ShellBrandMark branding={branding} />{appName}</div>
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
        <div className="ui-chrome-surface flex items-center justify-between gap-3 rounded-lg px-3 py-1 lg:hidden">
          <div className="flex items-center gap-2 text-sm font-semibold text-ui-ink"><ShellBrandMark branding={branding} />{appName}</div>
          <button
            type="button"
            disabled={!clientHydrated}
            aria-busy={!clientHydrated || undefined}
            className="min-h-[44px] rounded-lg border border-ui-border/60 bg-ui-highlight/50 px-3 text-xs font-medium text-ui-muted transition hover:bg-ui-highlight hover:text-ui-ink disabled:opacity-100"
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
            "ui-chrome-surface hidden shrink-0 lg:block lg:transition-all",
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
            <div className="flex items-center justify-between gap-3 border-b border-ui-border px-4 py-4">
              <div
                id={`${testIdPrefix}-app-shell-name`}
                className="text-sm font-semibold text-ui-ink"
              >
                <span className="flex items-center gap-2"><ShellBrandMark branding={branding} />{appName}</span>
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
              "ui-chrome-surface mb-4 shrink-0 items-center justify-between gap-3 rounded-lg px-3 py-2 has-[nav]:flex lg:-mx-10 lg:-mt-10 lg:mb-6 lg:min-h-[56px] lg:rounded-none lg:px-10",
              accountMenu ? "flex" : "hidden",
              showMainToggles && "lg:flex"
            )}
            data-testid={`${testIdPrefix}-app-shell-toolbar`}
          >
            <Breadcrumbs />
            <div className="ms-auto flex min-w-0 items-center gap-2">
              {showMainToggles ? (
                <div className="hidden items-center gap-2 lg:flex">
                  <button
                    type="button"
                    disabled={!clientHydrated}
                    aria-busy={!clientHydrated || undefined}
                    className="rounded-lg border border-ui-border/60 bg-ui-highlight/50 px-3 py-1.5 text-xs font-medium text-ui-muted transition hover:bg-ui-highlight hover:text-ui-ink disabled:opacity-100"
                    onClick={handleSidebarToggle}
                    aria-label={navToggleAria}
                    data-testid={`${testIdPrefix}-app-shell-sidebar-toggle-main`}
                  >
                    {navToggleLabel}
                  </button>
                  {canToggleLayout ? (
                    <button
                      type="button"
                      disabled={!clientHydrated}
                      aria-busy={!clientHydrated || undefined}
                      className="rounded-lg border border-ui-border/60 bg-ui-highlight/50 px-3 py-1.5 text-xs font-medium text-ui-muted transition hover:bg-ui-highlight hover:text-ui-ink disabled:opacity-100"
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
  branding,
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
        branding={branding}
      />
    </NavigationStateProvider>
  );
}

function ShellBrandMark({ branding, size = 24 }: { branding?: TenantBrandingConfig; size?: number }) {
  return branding?.logoUrl ? <img src={branding.logoUrl} alt="" width={size} height={size} className="shrink-0 rounded-[5px] object-contain" /> : <svg aria-hidden="true" viewBox="0 0 20 20" width={size} height={size} className="shrink-0"><rect width="20" height="20" rx="5.5" fill="var(--action, #2563eb)" /><path d="M5 14.5V6.5l5 5 5-5v8" fill="none" stroke="var(--action-ink, #fff)" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}
