// CI-only iOS Simulator accessibility audit harness (#1277).
// Never active in EAS or profile builds; mounted only when the iOS Simulator
// XCUITest workflow sets EXPO_PUBLIC_FIELDOPS_IOS_A11Y_HARNESS=1.
// Renders the real FieldOps alert components on deterministic fixtures so
// XCUIApplication.performAccessibilityAudit() and announcement checks can run
// without external secrets or network calls.

import * as React from "react";
import { AccessibilityInfo, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import type { MobileStorageAdapter } from "@masarx/auth/mobile";

import { getStrings, resolveLocaleCode } from "./i18n";
import { StatusText } from "./mobile-status-announcement";
import {
  MobileV2CodLedgerScreen,
  projectMobileV2CodLedgerTotals,
  type MobileV2CodLedgerStop,
} from "./mobile-v2-cod-ledger-screen";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  type MobileV2DisplayPrefs,
} from "./mobile-v2-display-prefs";
import { MobileV2MoreScreen } from "./mobile-v2-more-screen";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "./mobile-v2-pod-policy";
import { MobileV2PodScreen } from "./mobile-v2-pod-screen";
import { SyncBanner, ToastHost } from "./mobile-v2-shell";
import { MobileV2StopDetailStateView } from "./mobile-v2-stop-detail-state-view";
import { MobileV2StopParcelScanSheet } from "./mobile-v2-stop-parcel-scan-sheet";
import { MobileV2ThemeProvider } from "./mobile-v2-theme-context";
import { MOBILE_V2_SPACING, MOBILE_V2_THEMES, MOBILE_V2_TYPE_SIZES, MOBILE_V2_TYPE_WEIGHTS } from "./mobile-v2-themes";

export const FIELDOPS_IOS_A11Y_SCENARIOS = [
  "status_errors",
  "toast_warning",
  "toast_danger",
  "sync_banner",
  "cod_ledger",
  "more_device_refusal",
  "stop_refresh_error",
  "scan_reasons_error",
  "scan_submit_error",
  "pod_capture_error",
] as const;

export type FieldOpsIosA11yScenario = (typeof FIELDOPS_IOS_A11Y_SCENARIOS)[number];

const HARNESS_LOCALE = "en-SA";
const HARNESS_THEME = MOBILE_V2_THEMES.light;
const NOOP = () => undefined;
const ASYNC_NOOP = async () => undefined;
const MEMORY_STORAGE: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};
const HARNESS_INITIAL_PREFS: MobileV2DisplayPrefs = Object.freeze({
  ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  theme: "light",
  locale: HARNESS_LOCALE,
  direction: "ltr",
});

// Build-time refusal for EAS_BUILD and FIELDOPS_BUILD_PROFILE is enforced in
// apps/fieldops/app.config.ts because Expo only inlines EXPO_PUBLIC_* variables
// into Hermes client bundles. The runtime check below is defense in depth for
// Node/Jest and local environments.
export function isFieldOpsIosA11yHarnessEnabled(): boolean {
  if (Platform.OS !== "ios") return false;
  if (process.env.EAS_BUILD === "true" || Boolean(process.env.FIELDOPS_BUILD_PROFILE?.trim())) {
    return false;
  }
  return process.env.EXPO_PUBLIC_FIELDOPS_IOS_A11Y_HARNESS === "1";
}

function useRecordedIosAnnouncements(): {
  readonly announcements: ReadonlyArray<string>;
  readonly ready: boolean;
} {
  const [announcements, setAnnouncements] = React.useState<ReadonlyArray<string>>([]);
  const [ready, setReady] = React.useState(false);

  React.useLayoutEffect(() => {
    const target = AccessibilityInfo as {
      announceForAccessibility?: (announcement: string) => void;
    };
    const original = target.announceForAccessibility;
    const intercepted = (message: string) => {
      if (typeof message === "string" && message.length > 0) {
        setAnnouncements((previous) => [...previous, message]);
      }
      if (typeof original === "function") {
        original.call(AccessibilityInfo, message);
      }
    };
    target.announceForAccessibility = intercepted;
    setReady(true);
    return () => {
      target.announceForAccessibility = original;
    };
  }, []);

  return { announcements, ready };
}

export function MobileIosA11yHarness(): React.ReactElement {
  const strings = React.useMemo(() => getStrings(resolveLocaleCode(HARNESS_LOCALE)), []);
  const { announcements, ready: recorderReady } = useRecordedIosAnnouncements();
  const [scenarioIndex, setScenarioIndex] = React.useState(0);
  const [sheetDismissed, setSheetDismissed] = React.useState(false);

  const scenario: FieldOpsIosA11yScenario =
    FIELDOPS_IOS_A11Y_SCENARIOS[scenarioIndex] ?? FIELDOPS_IOS_A11Y_SCENARIOS[0];

  const handleNext = React.useCallback(() => {
    setSheetDismissed(false);
    setScenarioIndex((current) => (current + 1) % FIELDOPS_IOS_A11Y_SCENARIOS.length);
  }, []);

  const announcementSummary = announcements.join(" | ");

  const renderScenario = (): React.ReactElement => {
    switch (scenario) {
      case "status_errors":
        return (
          <ScrollView contentContainerStyle={styles.cardColumn}>
            <View style={styles.alertCard}>
              <StatusText
                politeness="assertive"
                testID="fieldops-ios-a11y-composer-error"
                style={styles.alertText}
              >
                {strings.actionAccessibility.requiredInput}
              </StatusText>
            </View>
            <View style={styles.alertCard}>
              <StatusText
                politeness="assertive"
                testID="fieldops-ios-a11y-route-load-error"
                style={styles.alertText}
              >
                {strings.routeLoad.queueFailed}
              </StatusText>
            </View>
          </ScrollView>
        );
      case "toast_warning":
        return (
          <View style={styles.stageFill}>
            <ToastHost
              theme={HARNESS_THEME}
              toast={{
                id: "ios-a11y-warning-toast",
                kind: "warning",
                message: strings.stopScan.notConfirmed,
                durationMs: 60000,
              }}
              onDismiss={NOOP}
            />
          </View>
        );
      case "toast_danger":
        return (
          <View style={styles.stageFill}>
            <ToastHost
              theme={HARNESS_THEME}
              toast={{
                id: "ios-a11y-danger-toast",
                kind: "danger",
                message: strings.liveReads.stopLoadFailed,
                durationMs: 60000,
              }}
              onDismiss={NOOP}
            />
          </View>
        );
      case "sync_banner":
        return (
          <View style={styles.stageFill}>
            <SyncBanner
              theme={HARNESS_THEME}
              online={false}
              syncing={false}
              queueCount={2}
              onPress={NOOP}
            />
          </View>
        );
      case "cod_ledger": {
        const codStops: ReadonlyArray<MobileV2CodLedgerStop> = [
          { id: "stop-sar", seq: 1, customer: strings.pod.theRecipient, amount: 150, currency: "SAR", state: "paid" },
          { id: "stop-aed", seq: 2, customer: strings.pod.theRecipient, amount: 100, currency: "AED", state: "pending" },
        ];
        return (
          <MobileV2CodLedgerScreen
            theme={HARNESS_THEME}
            locale={HARNESS_LOCALE}
            timeZone="UTC"
            collected={150}
            expected={250}
            currency="SAR"
            codTotals={projectMobileV2CodLedgerTotals(codStops, "SAR")}
            stops={codStops}
            onHandOver={NOOP}
          />
        );
      }
      case "more_device_refusal":
        return (
          <MobileV2MoreScreen
            theme={HARNESS_THEME}
            locale={HARNESS_LOCALE}
            timeZone="UTC"
            activeThemeKey="light"
            availableThemeKeys={["light"]}
            onSelectTheme={NOOP}
            activeRole="driver"
            availableRoles={["driver"]}
            onSelectRole={NOOP}
            capabilities={[]}
            online={false}
            outbox={[]}
            userName={strings.shell.appName}
            userBadge="CI-01"
            driverShift={{
              activeOpsSessionId: null,
              openedAt: null,
              canStart: false,
              isMutating: false,
              readinessLabel: null,
              deviceRegistrationFailed: true,
              onStartShift: NOOP,
              onEndShift: NOOP,
            }}
          />
        );
      case "stop_refresh_error":
        return (
          <MobileV2StopDetailStateView
            theme={HARNESS_THEME}
            locale={HARNESS_LOCALE}
            rpc={{
              isLoading: false,
              isError: true,
              data: { id: "stop-1" },
              refetch: ASYNC_NOOP,
            }}
            strings={strings.liveReads}
            errorMessage={strings.liveReads.stopLoadFailed}
            onOpenRoute={NOOP}
          >
            <View style={styles.cardColumn}>
              <Text style={styles.bodyText}>{strings.shell.screenTitles.liveRoute}</Text>
            </View>
          </MobileV2StopDetailStateView>
        );
      case "scan_reasons_error":
        return (
          <View style={styles.stageFill}>
            <MobileV2StopParcelScanSheet
              key="scan_reasons_error"
              theme={HARNESS_THEME}
              visible={!sheetDismissed}
              locale={HARNESS_LOCALE}
              platform="ios"
              modes={["manual_entry"]}
              busy={false}
              status={null}
              reasons={[]}
              reasonsState="error"
              onRetryReasons={NOOP}
              onBarcode={NOOP}
              onClose={() => setSheetDismissed(true)}
            />
          </View>
        );
      case "scan_submit_error":
        return (
          <View style={styles.stageFill}>
            <MobileV2StopParcelScanSheet
              key="scan_submit_error"
              theme={HARNESS_THEME}
              visible={!sheetDismissed}
              locale={HARNESS_LOCALE}
              platform="ios"
              modes={["manual_entry"]}
              busy={false}
              status={{ tone: "error", text: strings.stopScan.manualRefused }}
              reasons={[{ code: "barcode_unreadable", label: strings.stopScan.reasons.barcode_unreadable }]}
              reasonsState="ready"
              onRetryReasons={NOOP}
              onBarcode={NOOP}
              onClose={() => setSheetDismissed(true)}
            />
          </View>
        );
      case "pod_capture_error":
        return (
          <MobileV2PodScreen
            theme={HARNESS_THEME}
            policy={{ ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["photo"] }}
            locale={HARNESS_LOCALE}
            failSheetOpen={false}
            onCloseFailSheet={NOOP}
            onExit={NOOP}
            onCommit={NOOP}
            onSubmitFail={NOOP}
          />
        );
    }
  };

  return (
    <SafeAreaProvider>
      <MobileV2ThemeProvider storage={MEMORY_STORAGE} initialPrefs={HARNESS_INITIAL_PREFS}>
        <View style={styles.root}>
          <View style={styles.toolbar}>
            <View style={styles.toolbarInfo}>
              <Text
                testID="fieldops-ios-a11y-scenario"
                accessibilityLabel={scenario}
                style={styles.scenarioText}
              >
                {scenario}
              </Text>
              <Text
                testID="fieldops-ios-a11y-announcement-log"
                accessibilityLabel={strings.shell.appName}
                accessibilityValue={{ text: announcementSummary }}
                aria-valuetext={announcementSummary}
                style={styles.logText}
              >
                {formatMobileV2Number(announcements.length, HARNESS_LOCALE)}
              </Text>
            </View>
            <Pressable
              testID="fieldops-ios-a11y-next"
              accessibilityRole="button"
              accessibilityLabel={strings.stopScan.done}
              onPress={handleNext}
              style={styles.nextButton}
            >
              <Text style={styles.nextButtonText}>{strings.stopScan.done}</Text>
            </Pressable>
          </View>
          <View style={styles.stageFill}>{recorderReady ? renderScenario() : null}</View>
        </View>
      </MobileV2ThemeProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: HARNESS_THEME.bg,
    paddingTop: 56,
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: MOBILE_V2_SPACING["4xl"],
    paddingVertical: MOBILE_V2_SPACING.lg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: HARNESS_THEME.border,
    backgroundColor: HARNESS_THEME.surface,
    columnGap: MOBILE_V2_SPACING.lg,
  },
  toolbarInfo: {
    flex: 1,
    minWidth: 0,
    rowGap: 4,
  },
  scenarioText: {
    color: HARNESS_THEME.ink,
    fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
  },
  logText: {
    color: HARNESS_THEME.inkSoft,
    fontSize: MOBILE_V2_TYPE_SIZES.body,
  },
  nextButton: {
    minWidth: 64,
    minHeight: 48,
    paddingHorizontal: MOBILE_V2_SPACING["3xl"],
    borderRadius: 8,
    backgroundColor: HARNESS_THEME.chrome,
    alignItems: "center",
    justifyContent: "center",
  },
  nextButtonText: {
    color: HARNESS_THEME.onChrome,
    fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
  },
  stageFill: {
    flex: 1,
  },
  cardColumn: {
    padding: MOBILE_V2_SPACING["4xl"],
    rowGap: MOBILE_V2_SPACING["2xl"],
  },
  alertCard: {
    padding: MOBILE_V2_SPACING["3xl"],
    borderRadius: 8,
    borderWidth: 1,
    borderColor: HARNESS_THEME.danger,
    backgroundColor: HARNESS_THEME.dangerSoft,
  },
  alertText: {
    color: HARNESS_THEME.danger,
    fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
  },
  bodyText: {
    color: HARNESS_THEME.ink,
    fontSize: MOBILE_V2_TYPE_SIZES.body,
  },
});
