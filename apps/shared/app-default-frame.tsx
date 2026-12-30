import * as React from "react";
import {
  AppShell,
  ContextStrip,
  NavigationNext,
  PageContainer,
  SkipLink,
  resolveCapabilitySet,
} from "@masarx/ui";
import { normalizeUiScope } from "@masarx/api";
import type { AppFrame } from "./app-layout";
import { ErrorBoundary, ErrorReload, ThemeToggle } from "./app-providers";

/** The shared shell. An app passes it to its root layout, so an app with its own frame does not load this one. */
export const DefaultAppFrame: AppFrame = ({ context, children }) => {
  // Signed out: brand, theme and the page only; no navigation, search or layout controls.
  if (!context.hasSession) {
    return (
      <div
        className="min-h-screen bg-ui-paper text-ui-ink"
        style={{ "--ui-layout-max-width": context.uiDefaults.layout.maxWidth } as React.CSSProperties}
        data-testid={`${context.appKey}-signed-out-frame`}
      >
        <SkipLink locale={context.locale} messages={context.messages} />
        <header className="border-b border-ui-border/70">
          <PageContainer
            maxWidth="layout"
            className="flex items-center justify-between gap-3 px-4 py-3"
          >
            <div className="text-sm font-semibold text-ui-ink">
              {context.config.appName}
            </div>
            <ThemeToggle className="w-44" />
          </PageContainer>
        </header>
        <main id="main-content" tabIndex={-1}>
          <PageContainer maxWidth="layout" className="px-4 py-6 lg:py-10">
            {children}
          </PageContainer>
        </main>
      </div>
    );
  }

  const contextDetails = [];
  if (context.me?.user?.id) {
    contextDetails.push({
      labelKey: "details.userId",
      value: context.me.user.id,
      copyValue: context.me.user.id,
      monospace: true,
    });
  }
  if (context.me?.org?.id) {
    contextDetails.push({
      labelKey: "details.orgId",
      value: context.me.org.id,
      copyValue: context.me.org.id,
      monospace: true,
    });
  }
  if (context.me?.access_scope?.scope_type) {
    const rawScopeType = context.me.access_scope.scope_type;
    const normalizedScopeType =
      normalizeUiScope({
        scopeType: rawScopeType,
        scopeId: context.me.access_scope?.scope_id ?? null,
      }).scopeType ?? rawScopeType;
    const scopeTypeDetailValue =
      rawScopeType && normalizedScopeType && rawScopeType !== normalizedScopeType
        ? `${normalizedScopeType} (raw: ${rawScopeType})`
        : normalizedScopeType;
    contextDetails.push({
      labelKey: "details.scopeType",
      value: scopeTypeDetailValue,
    });
  }
  if (context.me?.access_scope?.scope_id) {
    contextDetails.push({
      labelKey: "details.scopeId",
      value: context.me.access_scope.scope_id,
      copyValue: context.me.access_scope.scope_id,
      monospace: true,
    });
  }
  if (context.me?.settings_resolution_id) {
    contextDetails.push({
      labelKey: "details.settingsResolutionId",
      value: context.me.settings_resolution_id,
      copyValue: context.me.settings_resolution_id,
      monospace: true,
    });
  }

  const capabilities = Array.isArray(context.me?.capabilities)
    ? context.me.capabilities
    : [];
  const capabilitySet = resolveCapabilitySet(capabilities);
  const isSuperAdmin = context.me?.user?.user_type === "super_admin";
  const navBasePath = context.safeBasePath ?? undefined;

  const accessScope = context.me?.access_scope ?? null;
  const normalizedScope = normalizeUiScope({
    scopeType: accessScope?.scope_type ?? null,
    scopeId: accessScope?.scope_id ?? null,
  });
  const normalizedScopeLabel =
    accessScope?.scope_label ?? normalizedScope.scopeId ?? null;
  const normalizedScopeDisplay = normalizedScope.scopeType
    ? normalizedScope.scopeType === "global" && !normalizedScopeLabel
      ? normalizedScope.scopeType
      : [normalizedScope.scopeType, normalizedScopeLabel]
          .filter(Boolean)
          .join(" ")
    : null;
  const scopeSwitcherMode = isSuperAdmin ? "details" : "inline";
  const userLabel = context.me?.user?.email ?? context.me?.user?.id ?? null;
  const sessionUserId = context.me?.user?.id ?? context.sessionUserId ?? null;

  return (
    <AppShell
      appName={context.config.appName}
      branding={context.tenantBranding}
      appKey={context.appKey}
      userId={sessionUserId}
      layout={context.uiDefaults.layout.mode}
      layoutMaxWidth={context.uiDefaults.layout.maxWidth}
      accountMenu={{
        label: context.me?.user?.email ?? null,
        content: (
          <ContextStrip
            organizationId={context.me?.org?.id ?? null}
            userId={sessionUserId}
            userLabel={userLabel}
            orgLabel={context.me?.org?.name ?? context.me?.org?.id ?? null}
            scopeLabel={normalizedScopeDisplay}
            scopeType={normalizedScope.scopeType ?? null}
            scopeId={normalizedScope.scopeId ?? null}
            scopeSwitcherMode={scopeSwitcherMode}
            scopeRequestHref={context.scopeRequestHref}
            scopeRequestId={context.scopeRequestId}
            capabilityCount={capabilitySet.has("*") ? "*" : capabilitySet.size}
            settingsResolutionId={context.me?.settings_resolution_id ?? null}
            details={contextDetails}
            signOutHref={context.signOutHref}
            signOutRequestId={context.signOutRequestId}
          />
        ),
      }}
      sidebar={
        <ErrorBoundary
          fallback={
            <div className="rounded-xl border border-ui-border bg-ui-surface/70 p-4">
              <ErrorReload />
            </div>
          }
        >
          <div className="space-y-4">
            <NavigationNext
              organizationId={context.me?.org?.id ?? null}
              appKey={context.appKey}
              basePath={navBasePath}
              userId={sessionUserId}
              sections={context.navigation.sections}
              capabilities={context.me?.capabilities ?? null}
              scopeType={context.me?.access_scope?.scope_type ?? null}
              scopeId={context.me?.access_scope?.scope_id ?? null}
            />
            <ThemeToggle />
          </div>
        </ErrorBoundary>
      }
    >
      {children}
    </AppShell>
  );
};
