// Mobile V2 More screen — driver "More" tab per AGENTS.md mobile policy
// contract. Surfaces: sync/outbox state, display preferences (theme +
// locale + density + direction), access context (role + capabilities),
// diagnostics entry, sign-out. All row-driven via props so the screen
// stays render-pure.

import * as React from "react";
import { Pressable, ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { StatusAnnouncer, StatusText, statusAnnouncementProps } from "./mobile-status-announcement";
import {
  formatFieldOpsDateTime,
  formatFieldOpsTemplate,
  getStrings,
  isolateFieldOpsValue,
  resolveDirectionForLocale,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { formatRelativeAge } from "./mobile-outbox-aging";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxIcon } from "./mobile-v2-icon";
import { FxButton, FxCard, FxChip, FxCol, FxRow, FxSectionHead, FxStatusDot } from "./mobile-v2-primitives";
import {
  resolveMobileV2MoreSupportActions,
  type MobileV2MoreSupportActionId,
} from "./mobile-v2-more-actions";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
  type MobileV2ThemeKey,
} from "./mobile-v2-themes";
import { getMobileV2SessionMessage, type MobileV2SessionMessageCode } from "./mobile-v2-session-messages";
import { formatMobileV2Bay } from "./mobile-v2-ops-helpers";

const Text = createFieldOpsText(NativeText);

export interface MobileV2MoreOutboxEntry {
  readonly id: string;
  readonly label: string;
  readonly status: "queued" | "in-flight" | "failed";
  readonly ageMin: number;
}

export interface MobileV2DriverShiftPanel {
  readonly activeOpsSessionId: string | null;
  readonly openedAt: string | null;
  readonly canStart: boolean;
  readonly isMutating: boolean;
  // null: the More screen shows the catalog device readiness for canStart.
  readonly readinessLabel: string | null;
  // Set after a refused start or end; shown in the active language instead of readinessLabel.
  readonly errorCode?: MobileV2SessionMessageCode | null;
  readonly deviceRegistrationFailed?: boolean;
  readonly onStartShift?: () => void;
  readonly onEndShift?: () => void;
}

export interface MobileV2LoaderSessionPanel {
  readonly activeOpsSessionId: string | null;
  readonly bay: string | null;
  readonly waveLabel: string | null;
  readonly routeLabel: string | null;
  readonly cutOff: string | null;
  readonly canStart: boolean;
  readonly isMutating: boolean;
  readonly readinessLabel: string;
  readonly errorCode?: MobileV2SessionMessageCode | null;
  readonly onStartSession?: () => void;
}

export interface MobileV2MoreScreenProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  /** Organization time zone (`me.timezone` from ui_me_v1) for the shift start time and for dates from 7 days on; UTC when null. */
  readonly timeZone: string | null;
  readonly activeThemeKey: MobileV2ThemeKey;
  readonly availableThemeKeys: ReadonlyArray<MobileV2ThemeKey>;
  readonly onSelectTheme: (key: MobileV2ThemeKey) => void;
  readonly activeRole: string;
  readonly availableRoles: ReadonlyArray<string>;
  readonly onSelectRole: (role: string) => void;
  readonly capabilities: ReadonlyArray<string>;
  readonly online: boolean;
  readonly outbox: ReadonlyArray<MobileV2MoreOutboxEntry>;
  readonly onSyncNow?: () => void;
  /** #2200: set while the outbox holds non-retriable entries; shows "Clear dead", which confirms before clearing. */
  readonly onClearDead?: () => void;
  /** #2200: true while a clear runs. */
  readonly clearingDead?: boolean;
  readonly onOpenIncident?: () => void;
  readonly onOpenDiagnostics?: () => void;
  readonly onSignOut?: () => void;
  readonly driverShift?: MobileV2DriverShiftPanel;
  readonly loaderSession?: MobileV2LoaderSessionPanel;
  readonly userName: string;
  readonly userBadge: string;
  /** #600: set while the live profile read loads or has failed; the card shows it instead of an identity. */
  readonly identityState?: MobileV2MoreIdentityState;
  /** #600: set when the shell gave no device state; sync and outbox show it instead of values. */
  readonly deviceStateUnknownLabel?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export type MobileV2MoreIdentityState =
  | { readonly kind: "loading"; readonly label: string }
  | { readonly kind: "error"; readonly message: string; readonly retryLabel: string; readonly onRetry: () => void };

/** #600: the drawer header shows the profile read's loading or error state, never a stale or demo name. */
export function resolveMobileV2DrawerIdentity(
  name: string,
  badge: string,
  state: MobileV2MoreIdentityState | undefined,
): { readonly name: string; readonly employeeId?: string } {
  if (state === undefined) return { name, employeeId: badge };
  return { name: state.kind === "loading" ? state.label : state.message };
}

/** Resolve a canonical FieldOps role key to its active-catalog display label, falling back safely to the raw value. */
export function resolveMobileV2RoleLabel(role: string, strings: FieldOpsStrings): string {
  const key = role.trim().toLowerCase();
  if (Object.hasOwn(strings.header.roles, key)) {
    return strings.header.roles[key as keyof FieldOpsStrings["header"]["roles"]];
  }
  return role;
}

const SECTION_HEAD_STYLE = {
  fontSize: 10,
  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
  letterSpacing: 0.8,
  textTransform: "uppercase" as const,
  fontFamily: MOBILE_V2_FONT_SANS,
  paddingHorizontal: MOBILE_V2_SPACING.xs,
};

export function MobileV2MoreScreen(props: MobileV2MoreScreenProps): React.ReactElement {
  const { theme } = props;
  const locale = resolveLocaleCode(props.locale);
  const displayLocale = props.locale ?? locale;
  const strings = getStrings(locale);
  const t = strings.more;
  const activeRoleLabel = resolveMobileV2RoleLabel(props.activeRole, strings);
  const readinessText = (status: string, errorCode?: MobileV2SessionMessageCode | null): string => {
    const shown = errorCode != null ? getMobileV2SessionMessage(t, errorCode) : status;
    return t.readiness.replace("{status}", () => shown);
  };
  const queuedCount = props.outbox.filter((o) => o.status === "queued").length;
  const inFlightCount = props.outbox.filter((o) => o.status === "in-flight").length;
  const failedCount = props.outbox.filter((o) => o.status === "failed").length;
  const outboxSegments = [
    queuedCount > 0 ? formatFieldOpsTemplate(t.outboxQueued, { count: formatMobileV2Number(queuedCount, props.locale) }, props.locale) : null,
    inFlightCount > 0 ? formatFieldOpsTemplate(t.outboxInFlight, { count: formatMobileV2Number(inFlightCount, props.locale) }, props.locale) : null,
    failedCount > 0 ? formatFieldOpsTemplate(t.outboxFailed, { count: formatMobileV2Number(failedCount, props.locale) }, props.locale) : null,
  ].filter((segment): segment is string => segment !== null);
  const outboxLabel = props.deviceStateUnknownLabel
    ?? (outboxSegments.length > 0 ? outboxSegments.join(" · ") : t.outboxClear);
  const syncLabel = props.deviceStateUnknownLabel ?? (props.online ? strings.shell.online : strings.shell.offline);
  const statusDot = props.deviceStateUnknownLabel !== undefined ? "pending" : props.online ? "current" : "failed";
  const supportActionHandlers: Readonly<Record<MobileV2MoreSupportActionId, (() => void) | undefined>> = {
    "report-incident": props.onOpenIncident,
    diagnostics: props.onOpenDiagnostics,
    "sign-out": props.onSignOut,
  };
  const shiftOpenedAt = props.driverShift?.openedAt ?? null;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["3xl"],
          rowGap: MOBILE_V2_SPACING["2xl"],
          paddingBottom: 96,
        }}
      >
        {/* Identity */}
        <FxCard theme={theme} padding={14}>
          <FxRow gap={MOBILE_V2_SPACING.md} align="center">
            <View
              style={{
                width: 44,
                height: 44,
                borderRadius: 22,
                backgroundColor: theme.accentSoft,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  color: theme.accent,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  fontSize: 14,
                }}
              >
                {props.userName.split(" ").map((p) => p[0]).join("").slice(0, 2).toUpperCase()}
              </Text>
            </View>
            {props.identityState !== undefined ? (
              <FxCol gap={MOBILE_V2_SPACING.md} style={{ flex: 1, minWidth: 0, alignItems: "flex-start" }}>
                <StatusText
                  politeness={props.identityState.kind === "error" ? "assertive" : "polite"}
                  style={{ fontSize: 13, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS, textAlign: "auto" }}
                >
                  {props.identityState.kind === "loading" ? props.identityState.label : props.identityState.message}
                </StatusText>
                {props.identityState.kind === "error" ? (
                  <FxButton
                    theme={theme}
                    variant="soft"
                    size="sm"
                    onPress={props.identityState.onRetry}
                    accessibilityLabel={props.identityState.retryLabel}
                  >
                    {props.identityState.retryLabel}
                  </FxButton>
                ) : null}
              </FxCol>
            ) : (
            <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
              <Text
                style={{
                  fontSize: 15,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
                numberOfLines={1}
              >
                {props.userName}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_MONO,
                }}
              >
                {isolateFieldOpsValue(props.userBadge, displayLocale)} · {activeRoleLabel}
              </Text>
            </FxCol>
            )}
            <FxStatusDot theme={theme} kind={statusDot} size={10} />
          </FxRow>
        </FxCard>

        {/* Sync / outbox */}
        <FxCol gap={MOBILE_V2_SPACING.md}>
          <Text style={[SECTION_HEAD_STYLE, { color: theme.muted }]}>
            {t.syncHeading.replace("{status}", () => syncLabel)}
          </Text>
          <FxCard theme={theme} padding={14}>
            <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.md}>
              <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {t.outboxHeading.replace("{status}", () => outboxLabel)}
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {props.outbox.length === 0
                    ? t.outboxInSync
                    : inFlightCount > 0
                      ? t.outboxSyncing
                      : t.outboxWaiting}
                </Text>
              </FxCol>
              <FxButton
                theme={theme}
                variant="soft"
                size="sm"
                icon="cloud-up"
                onPress={props.onSyncNow}
                accessibilityLabel={strings.shell.syncNow}
              >
                {strings.shell.syncNow}
              </FxButton>
            </FxRow>
            {props.outbox.slice(0, 3).map((o) => (
              <FxRow
                key={o.id}
                justify="space-between"
                align="center"
                style={{
                  paddingTop: MOBILE_V2_SPACING.md,
                  borderTopColor: theme.border,
                  borderTopWidth: 1,
                  marginTop: MOBILE_V2_SPACING.md,
                }}
              >
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 12,
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                    numberOfLines={1}
                  >
                    {o.label}
                  </Text>
                  <Text
                    style={{
                      fontSize: 10.5,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_MONO,
                    }}
                  >
                    {formatRelativeAge(o.ageMin * 60_000, props.locale, props.timeZone)}
                  </Text>
                </FxCol>
                <FxChip
                  theme={theme}
                  tone={o.status === "failed" ? "danger" : o.status === "in-flight" ? "info" : "neutral"}
                  dense
                >
                  {t.outboxStatus[o.status === "in-flight" ? "inFlight" : o.status]}
                </FxChip>
              </FxRow>
            ))}
            {props.onClearDead !== undefined ? (
              <FxButton
                theme={theme}
                variant="outline-danger"
                size="md"
                full
                icon="x"
                onPress={props.onClearDead}
                disabled={props.clearingDead === true}
                accessibilityLabel={strings.outbox.clearDead}
                testID="mobile-v2-more-outbox-clear-dead"
                style={{ marginTop: MOBILE_V2_SPACING.md }}
              >
                {strings.outbox.clearDead}
              </FxButton>
            ) : null}
          </FxCard>
        </FxCol>

        {props.driverShift !== undefined ? (
          <FxCol gap={MOBILE_V2_SPACING.md}>
            <Text style={[SECTION_HEAD_STYLE, { color: theme.muted }]}>{t.driverShift}</Text>
            <FxCard theme={theme} padding={14}>
              <FxCol gap={MOBILE_V2_SPACING.md}>
                <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.md}>
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                      }}
                    >
                      {props.driverShift.activeOpsSessionId !== null
                        ? shiftOpenedAt
                          ? t.shiftActiveSince.replace("{time}", () => formatFieldOpsDateTime(shiftOpenedAt, props.locale ?? locale, props.timeZone))
                          : t.activeShift
                        : t.noActiveShift}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_SANS,
                      }}
                    >
                      {readinessText(
                        props.driverShift.readinessLabel ??
                          (props.driverShift.canStart ? t.readinessDeviceReady : t.readinessRegisterDevice),
                        props.driverShift.errorCode,
                      )}
                    </Text>
                  </FxCol>
                  <FxStatusDot
                    theme={theme}
                    kind={props.driverShift.activeOpsSessionId !== null ? "done" : props.driverShift.canStart ? "current" : "pending"}
                    size={10}
                  />
                </FxRow>
                {props.driverShift.deviceRegistrationFailed ? (
                  <FxCard
                    theme={theme}
                    padding={MOBILE_V2_SPACING.md}
                    style={{ backgroundColor: theme.dangerSoft, borderColor: theme.danger }}
                  >
                    <FxRow gap={MOBILE_V2_SPACING.md} align="center">
                      <FxIcon name="alert" size={16} color={theme.danger} />
                      <Text
                        testID="mobile-v2-more-device-registration-refusal"
                        {...statusAnnouncementProps("assertive")}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          color: theme.ink,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          fontSize: MOBILE_V2_TYPE_SIZES.body,
                          writingDirection: resolveDirectionForLocale(locale),
                        }}
                      >
                        {getStrings(locale).more.deviceRegistrationFailed}
                      </Text>
                      <StatusAnnouncer message={getStrings(locale).more.deviceRegistrationFailed} />
                    </FxRow>
                  </FxCard>
                ) : null}
                {props.driverShift.activeOpsSessionId !== null ? (
                  <FxChip theme={theme} tone="success" dense mono>
                    {props.driverShift.activeOpsSessionId}
                  </FxChip>
                ) : null}
                <FxRow gap={MOBILE_V2_SPACING.sm} wrap>
                  <FxButton
                    theme={theme}
                    variant="primary"
                    size="sm"
                    icon="check"
                    onPress={props.driverShift.onStartShift}
                    disabled={
                      props.driverShift.activeOpsSessionId !== null ||
                      !props.driverShift.canStart ||
                      props.driverShift.isMutating
                    }
                    accessibilityLabel={t.startShift}
                    testID="mobile-v2-start-driver-shift"
                  >
                    {props.driverShift.isMutating && props.driverShift.activeOpsSessionId === null
                      ? t.starting
                      : t.startShift}
                  </FxButton>
                  <FxButton
                    theme={theme}
                    variant="soft"
                    size="sm"
                    icon="x"
                    onPress={props.driverShift.onEndShift}
                    disabled={
                      props.driverShift.activeOpsSessionId === null ||
                      props.driverShift.isMutating
                    }
                    accessibilityLabel={t.endShift}
                    testID="mobile-v2-end-driver-shift"
                  >
                    {props.driverShift.isMutating && props.driverShift.activeOpsSessionId !== null
                      ? t.ending
                      : t.endShift}
                  </FxButton>
                </FxRow>
              </FxCol>
            </FxCard>
          </FxCol>
        ) : null}

        {props.loaderSession !== undefined ? (
          <FxCol gap={MOBILE_V2_SPACING.md}>
            <Text style={[SECTION_HEAD_STYLE, { color: theme.muted }]}>{t.loaderSession}</Text>
            <FxCard theme={theme} padding={14}>
              <FxCol gap={MOBILE_V2_SPACING.md}>
                <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.md}>
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                      }}
                    >
                      {props.loaderSession.activeOpsSessionId !== null
                        ? t.loaderSessionActive
                        : t.loaderSessionNone}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_SANS,
                      }}
                    >
                      {readinessText(props.loaderSession.readinessLabel, props.loaderSession.errorCode)}
                    </Text>
                  </FxCol>
                  <FxStatusDot
                    theme={theme}
                    kind={props.loaderSession.activeOpsSessionId !== null ? "done" : props.loaderSession.canStart ? "current" : "pending"}
                    size={10}
                  />
                </FxRow>
                <FxRow gap={MOBILE_V2_SPACING.sm} wrap>
                  {props.loaderSession.bay !== null ? (
                    <FxChip theme={theme} tone="info" dense mono>
                      {strings.loaderScan.bay.replace("{bay}", () => formatMobileV2Bay(props.loaderSession!.bay ?? "", props.locale))}
                    </FxChip>
                  ) : null}
                  {props.loaderSession.waveLabel !== null ? (
                    <FxChip theme={theme} tone="neutral" dense mono>
                      {props.loaderSession.waveLabel}
                    </FxChip>
                  ) : null}
                  {props.loaderSession.routeLabel !== null ? (
                    <FxChip theme={theme} tone="neutral" dense mono>
                      {props.loaderSession.routeLabel}
                    </FxChip>
                  ) : null}
                  {props.loaderSession.cutOff !== null ? (
                    <FxChip theme={theme} tone="warning" dense mono>
                      {t.cutOff.replace("{time}", () => props.loaderSession!.cutOff ?? "")}
                    </FxChip>
                  ) : null}
                </FxRow>
                {props.loaderSession.activeOpsSessionId !== null ? (
                  <FxChip theme={theme} tone="success" dense mono>
                    {props.loaderSession.activeOpsSessionId}
                  </FxChip>
                ) : null}
                <FxButton
                  theme={theme}
                  variant="primary"
                  size="sm"
                  icon="scan"
                  onPress={props.loaderSession.onStartSession}
                  disabled={
                    props.loaderSession.activeOpsSessionId !== null ||
                    !props.loaderSession.canStart ||
                    props.loaderSession.isMutating
                  }
                  accessibilityLabel={t.startLoaderSessionA11y}
                  testID="mobile-v2-start-loader-session"
                >
                  {props.loaderSession.isMutating && props.loaderSession.activeOpsSessionId === null
                    ? t.starting
                    : t.startLoaderSession}
                </FxButton>
              </FxCol>
            </FxCard>
          </FxCol>
        ) : null}

        {/* Display preferences */}
        <FxCol gap={MOBILE_V2_SPACING.md}>
          <Text style={[SECTION_HEAD_STYLE, { color: theme.muted }]}>{t.display}</Text>
          <FxCard theme={theme} padding={14}>
            <FxCol gap={MOBILE_V2_SPACING.md}>
              <FxCol gap={MOBILE_V2_SPACING.xs}>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    letterSpacing: 0.4,
                    textTransform: "uppercase",
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {t.theme}
                </Text>
                <FxRow gap={MOBILE_V2_SPACING.sm} wrap>
                  {props.availableThemeKeys.map((key) => {
                    const on = props.activeThemeKey === key;
                    return (
                      <Pressable
                        key={key}
                        testID={`mobile-v2-theme-option-${key}`}
                        onPress={() => props.onSelectTheme(key)}
                        accessibilityRole="button"
                        accessibilityLabel={t.themeA11y.replace("{theme}", () => t.themeNames[key])}
                        accessibilityState={{ selected: on }}
                        style={{
                          backgroundColor: on ? theme.accentSoft : theme.surfaceAlt,
                          borderColor: on ? theme.accent : theme.border,
                          borderWidth: 1,
                          borderRadius: 999,
                          paddingHorizontal: 12,
                          paddingVertical: 6,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            color: on ? theme.accent : theme.ink,
                            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                            fontFamily: MOBILE_V2_FONT_SANS,
                            textTransform: "capitalize",
                          }}
                        >
                          {t.themeNames[key]}
                        </Text>
                      </Pressable>
                    );
                  })}
                </FxRow>
              </FxCol>
            </FxCol>
          </FxCard>
        </FxCol>

        {/* Role + access */}
        <FxCol gap={MOBILE_V2_SPACING.md}>
          <Text style={[SECTION_HEAD_STYLE, { color: theme.muted }]}>{t.activeRole}</Text>
          <FxCard theme={theme} padding={14}>
            <FxCol gap={MOBILE_V2_SPACING.md}>
              <FxRow gap={MOBILE_V2_SPACING.sm} wrap>
                {props.availableRoles.map((r) => {
                  const on = props.activeRole === r;
                  const roleLabel = resolveMobileV2RoleLabel(r, strings);
                  return (
                    <Pressable
                      key={r}
                      onPress={() => props.onSelectRole(r)}
                      accessibilityRole="button"
                      accessibilityLabel={t.switchRole.replace("{role}", () => roleLabel)}
                      accessibilityState={{ selected: on }}
                      style={{
                        backgroundColor: on ? theme.accentSoft : theme.surfaceAlt,
                        borderColor: on ? theme.accent : theme.border,
                        borderWidth: 1,
                        borderRadius: 999,
                        paddingHorizontal: 12,
                        paddingVertical: 6,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          color: on ? theme.accent : theme.ink,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          textTransform: "capitalize",
                        }}
                      >
                        {roleLabel}
                      </Text>
                    </Pressable>
                  );
                })}
              </FxRow>
              <FxCol gap={MOBILE_V2_SPACING.xs}>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    letterSpacing: 0.4,
                    textTransform: "uppercase",
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {t.capabilities.replace("{count}", formatMobileV2Number(props.capabilities.length, props.locale))}
                </Text>
                <FxRow gap={6} wrap>
                  {props.capabilities.map((c) => (
                    <FxChip key={c} theme={theme} tone="neutral" dense mono>
                      {c}
                    </FxChip>
                  ))}
                </FxRow>
              </FxCol>
            </FxCol>
          </FxCard>
        </FxCol>

        {/* Support actions */}
        <FxCol gap={MOBILE_V2_SPACING.md}>
          <Text style={[SECTION_HEAD_STYLE, { color: theme.muted }]}>{t.support}</Text>
          {resolveMobileV2MoreSupportActions(strings).map((action) => {
            const handler = supportActionHandlers[action.id];
            if (handler === undefined) {
              return null;
            }

            return (
              <FxButton
                key={action.id}
                theme={theme}
                variant="ghost"
                full
                icon={action.icon}
                onPress={handler}
                accessibilityLabel={action.accessibilityLabel}
                testID={action.id === "sign-out" ? "mobile-v2-more-sign-out" : undefined}
              >
                {action.label}
              </FxButton>
            );
          })}
        </FxCol>
      </ScrollView>
    </View>
  );
}
