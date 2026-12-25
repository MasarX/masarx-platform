// Profile and Settings in the live shell, reached from More. The shell passes the
// reads and actions it already has; this file maps them to the two screens and
// owns the Language and Permissions sheets they open.

import * as React from "react";
import { Platform } from "react-native";
import Constants from "expo-constants";

import { EN_STRINGS, formatFieldOpsTemplate, getStrings, isolateFieldOpsValue, resolveDirectionForLocale, resolveFieldOpsWorkRoleLabel, resolveLocaleCode } from "./i18n";
import { renderMobileV2DisplayChoices } from "./mobile-v2-display-choices";
import type { MobileV2LocaleCode } from "./mobile-v2-display-prefs";
import {
  listMobileV2DevicePermissions,
  useMobileV2DevicePermissions,
  type MobileV2DevicePermissionId,
} from "./mobile-v2-device-permissions";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import type { MobileV2KycDocSpec } from "./mobile-v2-kyc-docs-screen";
import { MobileV2ListStateView } from "./mobile-v2-list-state-view";
import type { MobileV2MoreIdentityState } from "./mobile-v2-more-screen";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { MobileV2ProfileScreen, type MobileV2ProfileDocument } from "./mobile-v2-profile-screen";
import type {
  MobileV2OnboardingReadbackEnvelope,
  MobileV2ProfileEnvelope,
  MobileV2Role,
} from "./mobile-v2-rpc-hooks";
import { MobileV2SettingsScreen } from "./mobile-v2-settings-screen";
import { MobileV2PermissionsSheet, type MobileV2PermissionItem } from "./mobile-v2-sheet-permissions";
import { MobileV2SwitchLangSheet, type MobileV2LangOption } from "./mobile-v2-sheet-switch-lang";
import { useMobileV2Theme } from "./mobile-v2-theme-context";
import { MOBILE_V2_THEME_KEYS } from "./mobile-v2-themes";

export const MOBILE_V2_PROFILE_TAB = "mobile-profile";
export const MOBILE_V2_SETTINGS_TAB = "mobile-settings";

export function isMobileV2AccountTab(tabId: string): boolean {
  return tabId === MOBILE_V2_PROFILE_TAB || tabId === MOBILE_V2_SETTINGS_TAB;
}

export function mobileV2AccountHeader(tabId: string, displayLocale: string, role: MobileV2Role): { readonly title: string; readonly sub: string } {
  const strings = getStrings(resolveLocaleCode(displayLocale));
  if (tabId === MOBILE_V2_PROFILE_TAB) {
    return { title: strings.profileScreen.title, sub: resolveFieldOpsWorkRoleLabel(role, resolveLocaleCode(displayLocale)) };
  };
  const version = Constants.expoConfig?.version;
  return {
    title: strings.settingsScreen.title,
    sub: version ? formatFieldOpsTemplate(strings.settingsScreen.version, { version }, displayLocale) : "",
  };
}

// The app has English and Arabic text; the Urdu display code has none, so it is not offered.
const LANGUAGES: ReadonlyArray<MobileV2LangOption & { readonly id: MobileV2LocaleCode }> = [
  { id: "en-SA", label: EN_STRINGS.more.english, nativeLabel: EN_STRINGS.more.locale_en, dir: "ltr" },
  { id: "ar-SA", label: EN_STRINGS.more.arabic, nativeLabel: EN_STRINGS.more.locale_ar, dir: "rtl" },
];

// ---------------------------------------------------------------------------
// Back navigation
// ---------------------------------------------------------------------------

/** Screens the profile opens; the way back is kept while the driver stays inside them. */
const ACCOUNT_FLOW_TABS: ReadonlySet<string> = new Set([
  MOBILE_V2_PROFILE_TAB,
  MOBILE_V2_SETTINGS_TAB,
  "mobile-route",
  "mobile-wallet",
  "mobile-cash-drop",
  "mobile-kyc-id",
  "mobile-kyc-vehicle",
  "mobile-kyc-vehicle-photos",
]);

interface AccountStep {
  readonly from: string;
  readonly to: string;
}

const NO_STEPS: ReadonlyArray<AccountStep> = [];

/** Back from a screen opened here returns to the screen it was opened from, not to its usual parent. */
export function useMobileV2AccountNav(activeTabId: string, setActiveTabId: (tabId: string) => void): {
  readonly open: (tabId: string) => void;
  readonly back: (() => void) | undefined;
} {
  const [steps, setSteps] = React.useState(NO_STEPS);
  if (steps.length > 0 && !ACCOUNT_FLOW_TABS.has(activeTabId)) setSteps(NO_STEPS);
  const last = steps[steps.length - 1];
  const open = (tabId: string): void => {
    setSteps((prev) => [...prev, { from: activeTabId, to: tabId }]);
    setActiveTabId(tabId);
  };
  if (last !== undefined && last.to === activeTabId) {
    return {
      open,
      back: () => {
        setSteps((prev) => prev.slice(0, -1));
        setActiveTabId(last.from);
      },
    };
  }
  return { open, back: isMobileV2AccountTab(activeTabId) ? () => setActiveTabId("mobile-more") : undefined };
}

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------

export interface MobileV2AccountSurfaceProps {
  readonly tabId: string;
  readonly role: MobileV2Role;
  readonly profile: MobileV2ProfileEnvelope;
  readonly identityState?: MobileV2MoreIdentityState;
  /** Undefined until the read has data. */
  readonly onboarding?: Pick<MobileV2OnboardingReadbackEnvelope, "latestVehicle" | "latestVehiclePhotos">;
  readonly onboardingError?: { readonly message: string; readonly onRetry: () => void };
  readonly documents: ReadonlyArray<MobileV2KycDocSpec>;
  /** The current route's result; undefined until the server returns a route. */
  readonly route?: { readonly delivered: number; readonly failed: number; readonly total: number };
  readonly waitingToSend: number | null;
  readonly canOpenTab: (tabId: string) => boolean;
  readonly onOpenTab: (tabId: string) => void;
  readonly onOpenIncident: () => void;
  readonly onSyncNow: () => void;
  readonly onSignOut: () => void;
  readonly onNotice: (message: string) => void;
  readonly onNotificationsAllowed?: () => void;
}

const DRIVING_ROLES: ReadonlySet<MobileV2Role> = new Set(["driver", "rider"]);

function vehiclePhotosStatus(state: string | undefined): MobileV2ProfileDocument["status"] {
  if (state === undefined) return "pending";
  if (["approved", "verified", "cleared"].includes(state)) return "approved";
  return state === "rejected" ? "rejected" : "uploaded";
}

export function MobileV2AccountSurface(props: MobileV2AccountSurfaceProps): React.ReactElement {
  const ctx = useMobileV2Theme();
  const { theme, locale } = ctx;
  const localeCode = resolveLocaleCode(locale);
  const strings = getStrings(localeCode);
  const [sheet, setSheet] = React.useState<"language" | "permissions" | null>(null);
  const closeSheet = (): void => setSheet(null);

  const permissions = useMobileV2DevicePermissions({
    onSettingsUnavailable: () => {
      setSheet(null);
      props.onNotice(strings.permissionsSheet.settingsUnavailable);
    },
    onNotificationsAllowed: props.onNotificationsAllowed,
  });
  const permissionIds = listMobileV2DevicePermissions(Platform.OS);
  const permissionText: Readonly<Record<MobileV2DevicePermissionId, readonly [MobileV2IconName, string, string]>> = {
    camera: ["camera", strings.permissionsSheet.cameraLabel, strings.permissionsSheet.cameraSub],
    location: ["pin", strings.permissionsSheet.locationLabel, strings.permissionsSheet.locationSub],
    notifications: ["bell", strings.permissionsSheet.notificationsLabel, strings.permissionsSheet.notificationsSub],
  };
  const permissionItems: ReadonlyArray<MobileV2PermissionItem> = permissionIds.map((id) => ({
    id,
    icon: permissionText[id][0],
    label: permissionText[id][1],
    description: permissionText[id][2],
    status: permissions.statuses[id] ?? "unknown",
    required: id !== "notifications",
  }));
  const permissionsKnown = permissionItems.every((item) => item.status !== "unknown");
  const grantedCount = permissionItems.filter((item) => item.status === "granted").length;

  const language = LANGUAGES.find((option) => resolveLocaleCode(option.id) === localeCode) ?? LANGUAGES[0]!;
  const selectLanguage = (id: string): void => {
    const next = LANGUAGES.find((option) => option.id === id);
    setSheet(null);
    if (next === undefined || next.id === locale) return;
    const turnsLayout = next.dir !== ctx.direction;
    ctx.setLocale(next.id);
    if (turnsLayout && Platform.OS !== "web") {
      props.onNotice(getStrings(resolveLocaleCode(next.id)).switchLangSheet.restartHint);
    }
  };

  const openTab = (tabId: string): (() => void) | undefined =>
    props.canOpenTab(tabId) ? () => props.onOpenTab(tabId) : undefined;

  const renderScreen = (): React.ReactElement => {
    if (props.tabId === MOBILE_V2_SETTINGS_TAB) {
      return (
        <MobileV2SettingsScreen
          theme={theme}
          locale={locale}
          language={{ id: language.id, label: language.nativeLabel, direction: language.dir }}
          permissions={permissionsKnown ? { grantedCount, totalCount: permissionItems.length } : undefined}
          display={renderMobileV2DisplayChoices({
            theme,
            locale,
            activeThemeKey: ctx.themeKey,
            availableThemeKeys: ctx.availableThemeKeys ?? MOBILE_V2_THEME_KEYS,
            onSelectTheme: ctx.setTheme,
            density: ctx.density,
            onSelectDensity: ctx.setDensity,
          })}
          waitingToSend={props.waitingToSend}
          account={{ employeeId: props.profile.badge }}
          onOpenLanguage={() => setSheet("language")}
          onOpenPermissions={() => setSheet("permissions")}
          onOpenCashDrop={openTab("mobile-cash-drop")}
          onOpenIncident={props.onOpenIncident}
          onSyncNow={props.onSyncNow}
          onSignOut={props.onSignOut}
        />
      );
    }

    const drives = DRIVING_ROLES.has(props.role);
    const { onboarding, route } = props;
    const vehicle = onboarding?.latestVehicle ?? null;
    const documents: ReadonlyArray<MobileV2ProfileDocument> = !drives || onboarding === undefined ? [] : [
      ...props.documents.map((doc) => ({
        id: doc.key,
        icon: doc.icon,
        label: doc.title,
        sub: doc.sub,
        status: doc.status,
        expiryIso: null,
      })),
      {
        id: "vehiclePhotos",
        icon: "camera" as const,
        label: strings.profileScreen.vehiclePhotosLabel,
        sub: strings.profileScreen.vehiclePhotosSub,
        status: vehiclePhotosStatus(onboarding.latestVehiclePhotos?.state),
        expiryIso: null,
      },
    ];
    const identityState = props.identityState;
    return (
      <MobileV2ListStateView
        theme={theme}
        locale={locale}
        isLoading={identityState?.kind === "loading"}
        isError={identityState?.kind === "error"}
        errorMessage={identityState?.kind === "error" ? identityState.message : undefined}
        retryLabel={identityState?.kind === "error" ? identityState.retryLabel : undefined}
        onRetry={identityState?.kind === "error" ? identityState.onRetry : undefined}
      >
        <MobileV2ProfileScreen
          theme={theme}
          locale={locale}
          role={props.role}
          identity={{
            name: props.profile.name,
            employeeId: props.profile.badge,
            ...(drives && onboarding !== undefined
              ? {
                  vehicle: vehicle !== null ? isolateFieldOpsValue(vehicle.plate, locale) : strings.profileScreen.notAdded,
                  ...(vehicle !== null && vehicle.model.trim().length > 0 ? { vehicleModel: vehicle.model } : {}),
                }
              : {}),
          }}
          kycVerified={drives && onboarding !== undefined && props.documents.length > 0
            && props.documents.every((doc) => doc.status === "approved")}
          stats={drives && route !== undefined && route.total > 0
            ? { deliveredToday: route.delivered, failedToday: route.failed }
            : {}}
          statsHeading={strings.profileScreen.routeHeading}
          openShiftLabel={strings.profileScreen.openRoute}
          openShiftA11y={strings.profileScreen.openRouteA11y}
          documents={documents}
          documentsError={drives && onboarding === undefined ? props.onboardingError : undefined}
          appStatus={{
            languageLabel: language.nativeLabel,
            languageSub: resolveDirectionForLocale(localeCode) === "rtl"
              ? strings.profileScreen.directionRtl
              : strings.profileScreen.directionLtr,
            appearanceLabel: strings.more.themeNames[ctx.themeKey],
            permissionsLabel: permissionsKnown
              ? formatFieldOpsTemplate(strings.settingsScreen.permissionsCount, {
                  granted: formatMobileV2Number(grantedCount, locale),
                  total: formatMobileV2Number(permissionItems.length, locale),
                }, locale)
              : strings.settingsScreen.permissionsSub,
          }}
          onOpenShift={openTab("mobile-route")}
          onSelectDocument={(id) => props.onOpenTab(id === "vehiclePhotos" ? "mobile-kyc-vehicle-photos" : "mobile-kyc-id")}
          onOpenVehicle={() => props.onOpenTab("mobile-kyc-vehicle")}
          onOpenWallet={openTab("mobile-wallet")}
          onOpenLanguage={() => setSheet("language")}
          onOpenAppearance={() => props.onOpenTab(MOBILE_V2_SETTINGS_TAB)}
          onOpenPermissions={() => setSheet("permissions")}
          onSignOut={props.onSignOut}
        />
      </MobileV2ListStateView>
    );
  };

  return (
    <>
      {renderScreen()}
      <MobileV2SwitchLangSheet
        theme={theme}
        locale={locale}
        visible={sheet === "language"}
        onClose={closeSheet}
        currentLangId={language.id}
        languages={LANGUAGES}
        onSelect={selectLanguage}
      />
      <MobileV2PermissionsSheet
        theme={theme}
        locale={locale}
        visible={sheet === "permissions"}
        onClose={closeSheet}
        items={permissionItems}
        onRequest={(id) => { void permissions.request(id as MobileV2DevicePermissionId); }}
      />
    </>
  );
}
