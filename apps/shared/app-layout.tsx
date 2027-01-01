import { randomUUID } from "node:crypto";
import * as React from "react";
import type { Metadata } from "next";
import type { AbstractIntlMessages } from "next-intl";
import { NextIntlClientProvider, createTranslator } from "next-intl";
import {
  AuthGate,
  PageContainer,
  hasCapability,
  resolveCapabilitySet,
  localizeNavigation,
} from "@masarx/ui";
import {
  ErrorBoundary,
  ErrorReload,
  QueryProvider,
  ThemeProvider,
  UiNavigationProvider,
  ToastHost,
} from "./app-providers";
import { createUiServerClient } from "@masarx/api/server";
import {
  normalizeNavigation,
  type UiMe,
  type UiNavigation,
} from "@masarx/api";
import { getVerifiedAccessToken } from "@masarx/auth";
import { getPublicConfig, getUiDefaults } from "@masarx/config";
import { MissingEnvNotice } from "./missing-env";
import { resolveLocaleDir } from "./i18n/direction";
import { UiTelemetryReporter } from "./ui-telemetry";
import { loadUiContextCached } from "./ui-context-cache";
import { appFontClassName } from "./fonts";
import { resolveSafeAppBasePath } from "../../packages/ui/src/url-guard";
import { resolveAppBasePath } from "./app-base-path";
import { pointAppHomeNavigationAt, resolveAppLandingHref } from "../../packages/ui/src/app-landing";
import { resolveTenantBranding } from "@masarx/config/tenant-branding";
import type { ShellBranding } from "../../packages/ui/src/shell-brand";

export type AppKey = "console" | "portal";
export type AppAuthMode = "required" | "optional";
export type LoadMessages = (locale: string) => Promise<AbstractIntlMessages>;
/** The language this person chose, or null for the deployment's own. */
export type ReadLocale = () => Promise<string | null>;
type AppTranslator = ReturnType<typeof createTranslator<any>>;

function decodeJwtSubject(token: string | null) {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  const payload = parts[1];
  if (!payload) return null;
  try {
    const decoded = Buffer.from(payload, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as { sub?: unknown };
    return typeof parsed.sub === "string" && parsed.sub.trim() ? parsed.sub.trim() : null;
  } catch {
    return null;
  }
}

type AppContext = {
  appKey: AppKey;
  appBasePath: string;
  appName: string;
  config: ReturnType<typeof getPublicConfig> | null;
  configError: string | null;
  locale: string;
  isRtl: boolean;
  messages: AbstractIntlMessages;
  t: AppTranslator;
};

export type DefaultPageProps = {
  params?: unknown;
  searchParams?: unknown;
};

type DynamicPageProps<P> = {
  [K in keyof P]: K extends "params" | "searchParams" ? Promise<P[K]> : P[K];
};

export type AppContextWithConfig = AppContext & {
  config: NonNullable<AppContext["config"]>;
};

export type AppViewContextWithConfig = AppContextWithConfig & {
  me: UiMe | null;
  navigation: UiNavigation;
  contextError: unknown | null;
  hasSession: boolean;
  accessToken: string | null;
  sessionUserId: string | null;
  safeBasePath: string | null;
  scopeRequestHref: string | null;
  scopeRequestId: string | null;
  signOutHref: string | null;
  signOutRequestId: string | null;
  uiDefaults: ReturnType<typeof getUiDefaults>;
  landingHref: string | null;
  tenantBranding: ShellBranding | undefined;
};

export type AppGate = React.ComponentType<React.ComponentProps<typeof AuthGate>>;

/** An app's own frame around every page, signed in or not. Providers, telemetry and the gate stay in the root layout. */
export type AppFrame = React.ComponentType<{
  context: AppViewContextWithConfig;
  children: React.ReactNode;
}>;

function isThenable<T = unknown>(value: unknown): value is Promise<T> {
  if (!value) return false;
  const type = typeof value;
  if (type !== "object" && type !== "function") return false;
  return typeof (value as { then?: unknown }).then === "function";
}

async function unwrapDynamicPageProps<P>(props: DynamicPageProps<P>): Promise<P> {
  if (!props || typeof props !== "object") return props as P;
  const candidate = props as DefaultPageProps;
  const shouldUnwrapParams = isThenable(candidate.params);
  const shouldUnwrapSearchParams = isThenable(candidate.searchParams);
  if (!shouldUnwrapParams && !shouldUnwrapSearchParams) return props as P;

  const resolvedParams = shouldUnwrapParams ? await candidate.params : candidate.params;
  const resolvedSearchParams = shouldUnwrapSearchParams
    ? await candidate.searchParams
    : candidate.searchParams;

  return {
    ...(props as any),
    params: resolvedParams,
    searchParams: resolvedSearchParams,
  } as P;
}

export function createConfigGuardedPage<P = DefaultPageProps>({
  loadContext,
  render,
  authMode = "optional",
  testIdPrefix,
  gate: Gate = AuthGate,
}: {
  loadContext: () => Promise<AppContext | AppViewContextWithConfig>;
  render: (
    context: AppContextWithConfig,
    props: P
  ) => React.ReactNode | Promise<React.ReactNode>;
  authMode?: AppAuthMode;
  testIdPrefix?: string;
  gate?: AppGate;
}) {
  return async function ConfigGuardedPage(props: DynamicPageProps<P>) {
    const context = await loadContext();
    if (!context.config) {
      return null;
    }
    const resolvedProps = await unwrapDynamicPageProps(props);
    if (authMode === "required") {
      const viewContext = context as Partial<AppViewContextWithConfig>;
      const safeBasePath = viewContext.safeBasePath ?? null;
      const callbackPath = safeBasePath
        ? `${safeBasePath}/auth/callback`
        : "/auth/callback";
      if (!viewContext.hasSession) {
        return (
          <Gate
            appLabel={context.appName}
            contextError={viewContext.contextError}
            testIdPrefix={testIdPrefix ?? context.appKey}
            authMethods={context.config.authMethods}
            callbackPath={callbackPath}
            appBasePath={safeBasePath ?? undefined}
            forceAuth={!viewContext.contextError}
          >
            <></>
          </Gate>
        );
      }
    }
    return render(context as AppContextWithConfig, resolvedProps);
  };
}

export async function createAppContext({
  appKey,
  appBasePath,
  loadMessages,
  readLocale,
}: {
  appKey: AppKey;
  appBasePath: string;
  loadMessages: LoadMessages;
  readLocale?: ReadLocale;
}): Promise<AppContext> {
  let config: ReturnType<typeof getPublicConfig> | null = null;
  let configError: string | null = null;

  try {
    config = getPublicConfig();
  } catch (error) {
    configError = error instanceof Error ? error.message : null;
  }

  const locale = (await readLocale?.()) ?? config?.locale ?? "en";
  const isRtl = resolveLocaleDir(locale, getUiDefaults().rtlLocales) === "rtl";
  const messages = await loadMessages(locale);
  const t = createTranslator<any>({ locale, messages: messages as any });
  const appName = config?.appName ?? t("app.title");

  return {
    appKey,
    appBasePath,
    appName,
    config,
    configError,
    locale,
    isRtl,
    messages,
    t,
  };
}

export async function createAppMetadata({
  appKey,
  appBasePath,
  loadMessages,
  readLocale,
}: {
  appKey: AppKey;
  appBasePath: string;
  loadMessages: LoadMessages;
  readLocale?: ReadLocale;
}): Promise<Metadata> {
  const { appName, t } = await createAppContext({
    appKey,
    appBasePath,
    loadMessages,
    readLocale,
  });
  const safeBasePath = resolveSafeAppBasePath(appBasePath);
  const iconHref = safeBasePath ? `${safeBasePath}/icon.svg` : "/icon.svg";
  return {
    title: appName,
    description: t("app.subtitle"),
    icons: {
      icon: [{ url: iconHref, type: "image/svg+xml" }],
      shortcut: [{ url: iconHref, type: "image/svg+xml" }],
      apple: [{ url: iconHref, type: "image/svg+xml" }],
    },
  };
}

function createServerRequestId() {
  return randomUUID();
}

export async function createAppViewContext({
  appKey,
  appBasePath,
  loadMessages,
  readLocale,
}: {
  appKey: AppKey;
  appBasePath: string;
  loadMessages: LoadMessages;
  readLocale?: ReadLocale;
}): Promise<AppContext | AppViewContextWithConfig> {
  const baseContext = await createAppContext({
    appKey,
    appBasePath,
    loadMessages,
    readLocale,
  });
  if (!baseContext.config) {
    return baseContext;
  }

  const uiDefaults = getUiDefaults();
  const ui = createUiServerClient();
  let me: UiMe | null = null;
  let navigation: UiNavigation = { app: null, sections: [] };
  let contextError: unknown = null;
  let hasSession = false;
  let accessToken: string | null = null;
  let sessionUserId: string | null = null;
  let landingHref: string | null = null;

  try {
    const { user, accessToken: verifiedAccessToken, error } =
      await getVerifiedAccessToken({ allowCookieSet: false });
    hasSession = Boolean(user && verifiedAccessToken);
    accessToken = verifiedAccessToken ?? null;
    sessionUserId = decodeJwtSubject(accessToken);
    contextError =
      !user &&
      !verifiedAccessToken &&
      error instanceof Error &&
      error.message === "verified_access_token_required"
        ? null
        : error;
  } catch (error) {
    hasSession = false;
    accessToken = null;
    sessionUserId = null;
    contextError = error;
  }

  if (hasSession) {
    try {
      const context = accessToken
        ? await loadUiContextCached({
            appKey,
            accessToken,
            load: () => ui.context(appKey),
          })
        : await ui.context(appKey);
      me = context.me;
      navigation = localizeNavigation(normalizeNavigation(context.navigation), baseContext.locale);
      if (appKey === "portal" && me?.user?.user_type) {
        const dashboardConfig = await ui.dashboardConfig().catch(() => null);
        landingHref = resolveAppLandingHref(dashboardConfig, {
          appKey,
          appBasePath,
          userType: me.user.user_type,
          dashboardPath: "/overview",
        });
        if (landingHref) {
          navigation = pointAppHomeNavigationAt(navigation, {
            appBasePath,
            dashboardPath: "/overview",
          });
        }
      }
    } catch (error) {
      contextError = error;
    }
  }

  const capabilities = Array.isArray(me?.capabilities) ? me.capabilities : [];
  const capabilitySet = resolveCapabilitySet(capabilities);
  const organizationId = me?.org?.id?.trim();
  let tenantBranding: ShellBranding | undefined;
  if (organizationId) {
    const fallback = { organizationId, orgName: me?.org?.name || baseContext.appName, locale: baseContext.locale };
    // Branding is optional. A refused or missing row must never block the page.
    const row = hasCapability(capabilitySet, "organizations.read")
      ? await ui.getResource("organizations", organizationId).catch(() => null)
      : null;
    if (row?.id === organizationId) {
      const settings = row.default_settings;
      const brand = settings && typeof settings === "object" && "branding" in settings ? settings.branding : null;
      tenantBranding = resolveTenantBranding({
        ...(brand && typeof brand === "object" && !Array.isArray(brand) ? brand : {}),
        organizationId,
        orgName: row.name ?? fallback.orgName,
      }, fallback);
      // The default registry projection omits default_settings. The profile
      // endpoint supplies saved colors and logo metadata to editors only.
      const scope = me?.access_scope?.scope_type;
      if (me?.user?.id && (scope === "tenant" || scope === "platform") && hasCapability(capabilitySet, "organizations.write")) {
        tenantBranding.profileUserId = me.user.id;
      }
    } else {
      tenantBranding = resolveTenantBranding(null, fallback);
    }
  }
  const canRequestScope = hasCapability(capabilitySet, "access_policy.request");
  const isSuperAdmin = me?.user?.user_type === "super_admin";
  const safeBasePath = resolveSafeAppBasePath(appBasePath);
  const resolveWithBasePath = (path: string) =>
    safeBasePath ? `${safeBasePath}${path}` : path;
  const scopeRequestHref =
    hasSession && canRequestScope && !isSuperAdmin
      ? resolveWithBasePath("/access-policy/request")
      : null;
  const signOutHref = hasSession ? resolveWithBasePath("/auth/sign-out") : null;

  return {
    ...baseContext,
    config: baseContext.config,
    me,
    navigation,
    contextError,
    hasSession,
    accessToken,
    sessionUserId,
    safeBasePath,
    scopeRequestHref,
    scopeRequestId: scopeRequestHref ? createServerRequestId() : null,
    signOutHref,
    signOutRequestId: signOutHref ? createServerRequestId() : null,
    uiDefaults,
    landingHref,
    tenantBranding,
  };
}

type RootLayoutParams = {
  appKey: AppKey;
  appBasePath: string;
  loadMessages: LoadMessages;
  readLocale?: ReadLocale;
  loadViewContext?: () => Promise<AppContext | AppViewContextWithConfig>;
  testIdPrefix?: string;
  authMode?: AppAuthMode;
  frame: AppFrame;
  gate?: AppGate;
  /** Loads the client text itself. Without one, all of it travels inside every page. */
  messagesProvider?: React.ComponentType<{ locale: string; children: React.ReactNode }>;
};

export function createRootLayout({
  appKey,
  appBasePath,
  loadMessages,
  readLocale,
  loadViewContext,
  testIdPrefix = appKey,
  authMode = "required",
  frame: Frame,
  gate: Gate = AuthGate,
  messagesProvider: MessagesProvider,
}: RootLayoutParams) {
  const Messages: React.ComponentType<{ locale: string; messages?: AbstractIntlMessages; children: React.ReactNode }> =
    MessagesProvider ?? NextIntlClientProvider;
  return async function RootLayout({
    children,
  }: {
    children: React.ReactNode;
  }) {
    const context = loadViewContext
      ? await loadViewContext()
      : await createAppViewContext({
          appKey,
          appBasePath,
          loadMessages,
          readLocale,
        });

    if (!context.config) {
      const errorMessage =
        context.configError ?? context.t("app.configMissing.errorFallback");
      return (
        <MissingEnvNotice
          locale={context.locale}
          appName={context.t("app.title")}
          title={context.t("app.configMissing.title")}
          description={context.t("app.configMissing.description")}
          required={context.t("app.configMissing.required")}
          optional={context.t("app.configMissing.optional")}
          errorLabel={context.t("app.configMissing.errorLabel", { error: errorMessage })}
          testIdPrefix={testIdPrefix}
        />
      );
    }
    const viewContext = context as AppViewContextWithConfig;
    const navBasePath = viewContext.safeBasePath ?? undefined;
    const page = (
      <Gate
        appLabel={viewContext.config.appName}
        contextError={viewContext.contextError}
        testIdPrefix={testIdPrefix}
        authMethods={viewContext.config.authMethods}
        callbackPath={
          viewContext.safeBasePath
            ? `${viewContext.safeBasePath}/auth/callback`
            : "/auth/callback"
        }
        appBasePath={viewContext.safeBasePath ?? undefined}
        forceAuth={
          authMode === "required" &&
          !viewContext.hasSession &&
          !viewContext.contextError
        }
      >
        <ErrorBoundary
          fallback={
            <PageContainer className="space-y-6">
              <ErrorReload />
            </PageContainer>
          }
        >
          {children}
        </ErrorBoundary>
      </Gate>
    );

    return (
      <html
        lang={context.locale}
        dir={context.isRtl ? "rtl" : "ltr"}
        data-ui-locale={readLocale ? context.locale : undefined}
        className={appFontClassName}
      >
        <body>
          <Messages locale={context.locale} {...(MessagesProvider ? {} : { messages: context.messages })}>
            <ThemeProvider dir={context.isRtl ? "rtl" : "ltr"}>
              <QueryProvider
                userId={viewContext.me?.user?.id ?? viewContext.sessionUserId}
                organizationId={viewContext.me?.org?.id ?? null}
              >
                <ToastHost>
                  <UiTelemetryReporter appBasePath={viewContext.safeBasePath ?? ""} />
                  <UiNavigationProvider
                    sections={viewContext.navigation.sections}
                    basePath={navBasePath}
                  >
                    <Frame context={viewContext}>{page}</Frame>
                  </UiNavigationProvider>
                </ToastHost>
              </QueryProvider>
            </ThemeProvider>
          </Messages>
        </body>
      </html>
    );
  };
}
