import type { CSSProperties } from "react";
import type { AppFrame } from "../../../shared/app-layout";
import { SkipLink } from "@masarx/ui";
import { resolvePortalAppName } from "./app-name";
import { Frame } from "./frame";
import { BrandMark } from "./brand";
import { LanguageSwitch } from "./language-switch";
import { ThemeMenu } from "./theme-menu";
import { DEFAULT_TENANT_BRANDING } from "@masarx/config/tenant-branding";

const signedLink = (href: string | null, requestId: string | null) => (href ? { href, requestId } : null);

export const PortalFrame: AppFrame = ({ context, children }) => {
  const { me, config, locale, messages, t } = context;
  const appName = resolvePortalAppName({
    locale,
    configuredName: config.appName,
    localizedTitle: t("app.title"),
  });
  const skipLink = <SkipLink locale={locale} messages={messages} />;
  const branding = context.tenantBranding ?? DEFAULT_TENANT_BRANDING;

  if (!context.hasSession) {
    return (
      <div className="flex min-h-dvh flex-col bg-ui-paper text-ui-ink" style={{ "--action": branding.primaryColor, "--action-ink": branding.primaryInk, "--accent": branding.accentColor, "--accent-ink": branding.accentInk } as CSSProperties} data-testid="portal-signed-out-frame">
        {skipLink}
        <header className="ui-chrome-surface flex h-14 shrink-0 items-center justify-between gap-3 border-b border-ui-border px-4 lg:h-[52px]">
          <span className="flex min-w-0 items-center gap-2 text-[15px] font-semibold">
            <BrandMark branding={branding} />
            <bdi className="truncate">{appName}</bdi>
          </span>
          <span className="flex shrink-0 items-center gap-1">
            <LanguageSwitch />
            <ThemeMenu />
          </span>
        </header>
        <main id="main-content" tabIndex={-1} className="flex min-w-0 flex-1 flex-col px-4 py-8 focus:outline-none">
          {children}
        </main>
      </div>
    );
  }

  const capabilities = Array.isArray(me?.capabilities) ? me.capabilities : [];
  const scope = me?.access_scope ?? null;
  const details = [
    { key: "userId", value: me?.user?.id },
    { key: "orgId", value: me?.org?.id },
    { key: "scopeType", value: scope?.scope_type },
    { key: "scopeId", value: scope?.scope_id },
    { key: "settingsId", value: me?.settings_resolution_id },
    { key: "permissions", value: capabilities.includes("*") ? "*" : String(new Set(capabilities).size) },
  ].flatMap(({ key, value }) => (value ? [{ key, value }] : []));

  return (
    <Frame
      appName={appName}
      locale={locale}
      basePath={context.safeBasePath ?? ""}
      sections={context.navigation.sections}
      capabilities={capabilities}
      organizationId={me?.org?.id ?? null}
      account={{
        id: me?.user?.id ?? context.sessionUserId,
        name: (me?.user as { name?: string | null } | undefined)?.name?.trim() || null,
        email: me?.user?.email ?? null,
        organization: me?.org?.name ?? null,
        scopeType: scope?.scope_type ?? null,
        scopeId: scope?.scope_id ?? null,
        scopeName: scope?.scope_label ?? null,
        signOut: signedLink(context.signOutHref, context.signOutRequestId),
        requestAccess: signedLink(context.scopeRequestHref, context.scopeRequestId),
        details,
      }}
      skipLink={skipLink}
      branding={branding}
    >
      {children}
    </Frame>
  );
};
