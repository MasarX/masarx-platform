// More: who is signed in, saved work, shift, look, role and help. Every value
// and action comes from props, so the screen holds no state.

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { StatusAnnouncer, StatusText, statusAnnouncementProps } from "./mobile-status-announcement";
import {
  formatFieldOpsDateTime,
  formatFieldOpsTemplate,
  getStrings,
  isolateFieldOpsValue,
  resolveDirectionForLocale,
  resolveFieldOpsWorkRoleLabel,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { renderMobileV2DisplayChoices } from "./mobile-v2-display-choices";
import type { MobileV2DensityMode } from "./mobile-v2-display-prefs";
import { FxIcon } from "./mobile-v2-icon";
import { FxAvatar, FxButton, FxCard, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import { AK_SCREEN, AkGroup, AkLabel, AkPills, AkRow, AkTile, akText, type AkTone } from "./mobile-v2-account-kit";
import {
  resolveMobileV2MoreSupportActions,
  type MobileV2MoreSupportActionId,
} from "./mobile-v2-more-actions";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  type MobileV2Theme,
  type MobileV2ThemeKey,
} from "./mobile-v2-themes";
import { getMobileV2SessionMessage, type MobileV2SessionMessageCode } from "./mobile-v2-session-messages";
import { formatMobileV2Bay } from "./mobile-v2-ops-helpers";
import { resolveFxAvatarInitials } from "./mobile-v2-primitives-styles";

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
  readonly density?: MobileV2DensityMode;
  readonly onSelectDensity?: (density: MobileV2DensityMode) => void;
  readonly activeRole: string;
  readonly availableRoles: ReadonlyArray<string>;
  readonly onSelectRole: (role: string) => void;
  readonly online: boolean;
  readonly outbox: ReadonlyArray<MobileV2MoreOutboxEntry>;
  readonly onSyncNow?: () => void;
  readonly onOpenProfile?: () => void;
  readonly onOpenSettings?: () => void;
  /** The break row while a shift is open. */
  readonly breakEntry?: React.ReactNode;
  /** Null hides the dispatch actions from users the server does not allow. */
  readonly inbox?: { readonly unreadCount: number; readonly open: () => void; readonly messageDispatch: () => void } | null;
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

const SUPPORT_TONES: Readonly<Partial<Record<MobileV2MoreSupportActionId, AkTone>>> = {
  "message-dispatch": "info",
  "report-incident": "danger",
};

export function MobileV2MoreScreen(props: MobileV2MoreScreenProps): React.ReactElement {
  const { theme } = props;
  const locale = resolveLocaleCode(props.locale);
  const displayLocale = props.locale ?? locale;
  const strings = getStrings(locale);
  const t = strings.more;
  const activeRoleLabel = resolveFieldOpsWorkRoleLabel(props.activeRole, locale);
  const readinessText = (status: string, errorCode?: MobileV2SessionMessageCode | null): string => {
    const shown = errorCode != null ? getMobileV2SessionMessage(t, errorCode) : status;
    return t.readiness.replace("{status}", () => shown);
  };
  const direction = resolveDirectionForLocale(locale);
  const text = akText(theme, direction);
  const unsentCount = props.outbox.length;
  const inFlightCount = props.outbox.filter((o) => o.status === "in-flight").length;
  const failedCount = props.outbox.filter((o) => o.status === "failed").length;
  const counted = (template: string, count: number): string =>
    formatFieldOpsTemplate(template, { count: formatMobileV2Number(count, props.locale) }, props.locale);
  const outboxTitle = props.deviceStateUnknownLabel
    ?? counted(selectFieldOpsPluralForm(t, "outboxToSend", displayLocale, unsentCount), unsentCount);
  const outboxSub = props.deviceStateUnknownLabel !== undefined
    ? undefined
    : failedCount > 0
      ? counted(selectFieldOpsPluralForm(t, "outboxFailed", displayLocale, failedCount), failedCount)
      : unsentCount === 0 ? t.outboxInSync : inFlightCount > 0 && props.online ? t.outboxSyncing : t.outboxWaiting;
  const supportActionHandlers: Readonly<Record<MobileV2MoreSupportActionId, (() => void) | undefined>> = {
    inbox: props.inbox?.open,
    "message-dispatch": props.inbox?.messageDispatch,
    "report-incident": props.onOpenIncident,
    diagnostics: props.onOpenDiagnostics,
    "sign-out": props.onSignOut,
  };
  // While the profile read loads or has failed, the card holds its own retry button instead.
  const supportActions = resolveMobileV2MoreSupportActions(strings)
    .filter((action) => supportActionHandlers[action.id] !== undefined);
  const onOpenProfile = props.identityState === undefined ? props.onOpenProfile : undefined;
  const shiftOpenedAt = props.driverShift?.openedAt ?? null;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={AK_SCREEN}>
        <AkGroup theme={theme}>
          {props.identityState !== undefined ? (
            <FxRow gap={12} align="center" style={{ padding: 14 }}>
              <FxAvatar theme={theme} name={props.userName} size={44} />
              <FxCol gap={8} style={{ flex: 1, minWidth: 0, alignItems: "flex-start" }}>
                <StatusText
                  politeness={props.identityState.kind === "error" ? "assertive" : "polite"}
                  style={{ ...akText(theme).sub, textAlign: "auto" }}
                >
                  {props.identityState.kind === "loading" ? props.identityState.label : props.identityState.message}
                </StatusText>
                {props.identityState.kind === "error" ? (
                  <FxButton
                    theme={theme}
                    variant="soft"
                    size="md"
                    onPress={props.identityState.onRetry}
                    accessibilityLabel={props.identityState.retryLabel}
                  >
                    {props.identityState.retryLabel}
                  </FxButton>
                ) : null}
              </FxCol>
            </FxRow>
          ) : (
            <AkRow
              theme={theme}
              dir={direction}
              leading={<FxAvatar theme={theme} name={props.userName} size={44} />}
              title={props.userName}
              titleLines={1}
              sub={`${isolateFieldOpsValue(props.userBadge, displayLocale)} · ${activeRoleLabel}`}
              onPress={onOpenProfile}
              accessibilityLabel={`${resolveFxAvatarInitials(props.userName)}${props.userName}${isolateFieldOpsValue(props.userBadge, displayLocale)} · ${activeRoleLabel}: ${t.openProfile}`}
              testID="mobile-v2-more-open-profile"
            />
          )}
        </AkGroup>

        <AkGroup theme={theme}>
          <AkRow
            theme={theme}
            dir={direction}
            leading={(
              <AkTile
                theme={theme}
                icon={unsentCount === 0 ? "cloud-check" : "cloud-up"}
                tone={props.deviceStateUnknownLabel !== undefined ? "neutral" : failedCount > 0 ? "danger" : unsentCount > 0 ? "warning" : "success"}
              />
            )}
            title={outboxTitle}
            sub={outboxSub}
            right={(
              <FxButton
                theme={theme}
                variant="soft"
                size="md"
                onPress={props.onSyncNow}
                accessibilityLabel={strings.shell.syncNow}
                style={{ borderWidth: 1, borderColor: theme.borderStrong }}
              >
                {strings.shell.syncNow}
              </FxButton>
            )}
          />
        </AkGroup>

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
          >
            {strings.outbox.clearDead}
          </FxButton>
        ) : null}

        {props.breakEntry}

        {props.driverShift !== undefined ? (
          <FxCol gap={8}>
            <AkLabel theme={theme} dir={direction}>{t.driverShift}</AkLabel>
            <FxCard theme={theme} padding={14} style={{ borderColor: theme.borderStrong }}>
              <FxCol gap={12}>
                <AkRow
                  theme={theme}
                  dir={direction}
                  icon="clock"
                  tone={props.driverShift.activeOpsSessionId !== null ? "success" : "neutral"}
                  title={props.driverShift.activeOpsSessionId !== null
                    ? shiftOpenedAt
                      ? t.shiftActiveSince.replace("{time}", () => formatFieldOpsDateTime(shiftOpenedAt, props.locale ?? locale, props.timeZone))
                      : t.activeShift
                    : t.noActiveShift}
                  sub={readinessText(
                    props.driverShift.readinessLabel ??
                      (props.driverShift.canStart ? t.readinessDeviceReady : t.readinessRegisterDevice),
                    props.driverShift.errorCode,
                  )}
                  style={{ paddingHorizontal: 0, paddingVertical: 0, minHeight: 0 }}
                />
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
                  <Text style={{ ...text.sub, fontSize: 12 }}>
                    {isolateFieldOpsValue(props.driverShift.activeOpsSessionId, displayLocale)}
                  </Text>
                ) : null}
                <FxRow gap={8}>
                  <FxButton
                    theme={theme}
                    variant="primary"
                    size="md"
                    style={{ flex: 1 }}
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
                    size="md"
                    style={{ flex: 1 }}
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
          <FxCol gap={8}>
            <AkLabel theme={theme} dir={direction}>{t.loaderSession}</AkLabel>
            <FxCard theme={theme} padding={14} style={{ borderColor: theme.borderStrong }}>
              <FxCol gap={12}>
                <AkRow
                  theme={theme}
                  dir={direction}
                  icon="package"
                  tone={props.loaderSession.activeOpsSessionId !== null ? "success" : "neutral"}
                  title={props.loaderSession.activeOpsSessionId !== null ? t.loaderSessionActive : t.loaderSessionNone}
                  sub={readinessText(props.loaderSession.readinessLabel, props.loaderSession.errorCode)}
                  style={{ paddingHorizontal: 0, paddingVertical: 0, minHeight: 0 }}
                />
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
                  <Text style={{ ...text.sub, fontSize: 12 }}>
                    {isolateFieldOpsValue(props.loaderSession.activeOpsSessionId, displayLocale)}
                  </Text>
                ) : null}
                <FxButton
                  theme={theme}
                  variant="primary"
                  size="md"
                  full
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

        <AkLabel theme={theme} dir={direction}>{t.display}</AkLabel>
        {renderMobileV2DisplayChoices(props)}

        <AkLabel theme={theme} dir={direction}>{t.activeRole}</AkLabel>
        <AkPills
          theme={theme}
          activeKey={props.activeRole}
          onSelect={props.onSelectRole}
          pills={props.availableRoles.map((role) => {
            const roleLabel = resolveFieldOpsWorkRoleLabel(role, locale);
            return { key: role, label: roleLabel, accessibilityLabel: t.switchRole.replace("{role}", () => roleLabel) };
          })}
        />

        <AkLabel theme={theme} dir={direction}>{t.support}</AkLabel>
        <AkGroup theme={theme}>
          {supportActions.filter((action) => action.id !== "sign-out").map((action) => {
            const unread = action.id === "inbox" ? props.inbox?.unreadCount ?? 0 : 0;
            const unreadText = formatMobileV2Number(unread, props.locale);
            return (
              <AkRow
                key={action.id}
                theme={theme}
                dir={direction}
                leading={<AkTile theme={theme} size={36} icon={action.icon} tone={SUPPORT_TONES[action.id]} />}
                title={action.label}
                right={unread > 0 ? <FxChip theme={theme} tone="accent" mono>{unreadText}</FxChip> : undefined}
                onPress={supportActionHandlers[action.id]}
                accessibilityLabel={unread > 0
                  ? formatFieldOpsTemplate(strings.inboxScreen.openUnreadA11y, { count: unreadText }, props.locale)
                  : action.accessibilityLabel}
              />
            );
          })}
          {props.onOpenSettings !== undefined ? (
            <AkRow
              theme={theme}
              dir={direction}
              leading={<AkTile theme={theme} size={36} icon="settings" />}
              title={t.settings}
              onPress={props.onOpenSettings}
              testID="mobile-v2-more-open-settings"
            />
          ) : null}
        </AkGroup>
        {supportActions.filter((action) => action.id === "sign-out").map((action) => (
          <FxButton
            key={action.id}
            theme={theme}
            variant="outline-danger"
            full
            icon={action.icon}
            onPress={props.onSignOut}
            accessibilityLabel={action.accessibilityLabel}
            testID="mobile-v2-more-sign-out"
          >
            {action.label}
          </FxButton>
        ))}
      </ScrollView>
    </View>
  );
}
