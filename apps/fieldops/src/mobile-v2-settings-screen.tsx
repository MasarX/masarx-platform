// Settings: language, permissions, look, shift and help. A row shows only when
// the host passes its callback, so a control without support never appears.

import * as React from "react";
import { ScrollView, View, type StyleProp, type ViewStyle } from "react-native";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { AK_SCREEN, AkGroup, AkLabel, AkRow, AkTile, akText } from "./mobile-v2-account-kit";
import { FxButton, FxLtrText } from "./mobile-v2-primitives";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import type { MobileV2Theme } from "./mobile-v2-themes";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";

export interface MobileV2SettingsLanguage {
  /** Display label, e.g. "العربية" / "English". */
  readonly label: string;
  /** Canonical id, e.g. "ar-SA" / "en-US". */
  readonly id: string;
  /** Direction tag; informs the row sub. */
  readonly direction: "ltr" | "rtl";
}

export interface MobileV2SettingsNotificationPrefs {
  readonly onCount: number;
  readonly totalCount: number;
}

export interface MobileV2SettingsShiftStatus {
  readonly breakDurationMin?: number;
  readonly cashCollectedDisplay?: string;
}

export interface MobileV2SettingsAccount {
  readonly employeeId: string;
  readonly dispatchOnline?: boolean;
}

export interface MobileV2SettingsScreenProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly language: MobileV2SettingsLanguage;
  readonly notifications?: MobileV2SettingsNotificationPrefs;
  readonly shift?: MobileV2SettingsShiftStatus;
  /** Live grant counts for the Permissions row. */
  readonly permissions?: { readonly grantedCount: number; readonly totalCount: number };
  /** The theme and spacing choices, shown as their own section. */
  readonly display?: React.ReactNode;
  /** Saved work waiting to be sent; null when this device cannot tell. */
  readonly waitingToSend?: number | null;
  readonly account: MobileV2SettingsAccount;
  readonly onOpenLanguage?: () => void;
  readonly onOpenPermissions?: () => void;
  readonly onOpenNotifications?: () => void;
  readonly onOpenBreak?: () => void;
  readonly onOpenCashDrop?: () => void;
  readonly onOpenIncident?: () => void;
  readonly onOpenSupport?: () => void;
  readonly onOpenHelp?: () => void;
  readonly onSyncNow?: () => void;
  readonly onSignOut?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

function formatBreakDurationSub(
  minutes: number,
  displayLocale: string,
  copy: FieldOpsStrings["settingsScreen"],
): string {
  const template = selectFieldOpsPluralForm(
    copy,
    "takeBreakSub",
    displayLocale,
    minutes,
  );
  return formatFieldOpsTemplate(
    template,
    { minutes: formatMobileV2Number(minutes, displayLocale) },
    displayLocale,
  );
}

export function MobileV2SettingsScreen(
  props: MobileV2SettingsScreenProps,
): React.ReactElement {
  const { theme, language, notifications, shift, waitingToSend } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).settingsScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const notificationsRatio = notifications === undefined ? "" : `${formatMobileV2Number(notifications.onCount, displayLocale)}/${formatMobileV2Number(notifications.totalCount, displayLocale)}`;
  const notificationsSub = notifications === undefined ? undefined : formatFieldOpsTemplate(
    selectFieldOpsPluralForm(copy, "notificationsSub", displayLocale, notifications.totalCount),
    { ratio: notificationsRatio },
    displayLocale,
  );
  const permissionsSub = props.permissions === undefined ? copy.permissionsSub : formatFieldOpsTemplate(
    copy.permissionsCount,
    {
      granted: formatMobileV2Number(props.permissions.grantedCount, displayLocale),
      total: formatMobileV2Number(props.permissions.totalCount, displayLocale),
    },
    displayLocale,
  );
  const takeBreakSub = shift?.breakDurationMin === undefined
    ? undefined
    : formatBreakDurationSub(shift.breakDurationMin, displayLocale, copy);
  const cashDropSub = shift?.cashCollectedDisplay === undefined ? undefined : formatFieldOpsTemplate(
    copy.cashDropSub,
    { amount: shift.cashCollectedDisplay },
    displayLocale,
  );
  const syncSub = waitingToSend === undefined || waitingToSend === null ? undefined : formatFieldOpsTemplate(
    selectFieldOpsPluralForm(copy, "syncSub", displayLocale, waitingToSend),
    { count: formatMobileV2Number(waitingToSend, displayLocale) },
    displayLocale,
  );
  const row = (
    icon: MobileV2IconName,
    title: string,
    accessibilityLabel: string,
    onPress: (() => void) | undefined,
    sub?: React.ReactNode,
  ): React.ReactNode => onPress === undefined ? null : (
    <AkRow
      theme={theme}
      dir={writingDirection}
      leading={<AkTile theme={theme} size={36} icon={icon} />}
      title={title}
      sub={sub}
      onPress={onPress}
      accessibilityLabel={accessibilityLabel}
    />
  );
  const showShift = props.onOpenBreak !== undefined || props.onOpenCashDrop !== undefined
    || props.onOpenIncident !== undefined || props.onSyncNow !== undefined;
  const showHelp = props.onOpenSupport !== undefined || props.onOpenHelp !== undefined;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={AK_SCREEN}>
        <AkLabel theme={theme} dir={writingDirection}>{copy.sectionApp}</AkLabel>
        <AkGroup theme={theme}>
          {row(
            "globe",
            copy.languageLabel,
            copy.languageA11y,
            props.onOpenLanguage,
            // A left-to-right language name keeps its own direction in Arabic.
            language.direction === "ltr"
              ? <FxLtrText style={akText(theme, writingDirection).sub}>{language.label}</FxLtrText>
              : language.label,
          )}
          {row("shield", copy.permissionsLabel, copy.permissionsA11y, props.onOpenPermissions, permissionsSub)}
          {row("bell", copy.notificationsLabel, copy.notificationsA11y, props.onOpenNotifications, notificationsSub)}
        </AkGroup>

        {props.display !== undefined ? <AkLabel theme={theme} dir={writingDirection}>{copy.sectionLook}</AkLabel> : null}
        {props.display}

        {showShift ? <AkLabel theme={theme} dir={writingDirection}>{copy.sectionShift}</AkLabel> : null}
        {showShift ? (
          <AkGroup theme={theme}>
            {row("pause", copy.takeBreakLabel, copy.takeBreakA11y, props.onOpenBreak, takeBreakSub)}
            {row("cash", copy.cashDropLabel, copy.cashDropA11y, props.onOpenCashDrop, cashDropSub)}
            {row("alert", copy.reportIncidentLabel, copy.reportIncidentA11y, props.onOpenIncident, copy.reportIncidentSub)}
            {row("cloud-up", copy.syncLabel, copy.syncA11y, props.onSyncNow, syncSub)}
          </AkGroup>
        ) : null}

        {showHelp ? <AkLabel theme={theme} dir={writingDirection}>{copy.sectionHelp}</AkLabel> : null}
        {showHelp ? (
          <AkGroup theme={theme}>
            {row(
              "message",
              copy.dispatchChatLabel,
              copy.dispatchChatA11y,
              props.onOpenSupport,
              props.account.dispatchOnline === undefined
                ? undefined
                : props.account.dispatchOnline ? copy.dispatchOnlineSub : copy.dispatchOfflineSub,
            )}
            {row("doc", copy.helpArticlesLabel, copy.helpArticlesA11y, props.onOpenHelp, copy.helpArticlesSub)}
          </AkGroup>
        ) : null}

        {props.onSignOut !== undefined ? (
          <FxButton
            theme={theme}
            variant="outline-danger"
            full
            icon="logout"
            onPress={props.onSignOut}
            accessibilityLabel={copy.signOutA11y}
          >
            {copy.signOutLabel}
          </FxButton>
        ) : null}
      </ScrollView>
    </View>
  );
}
