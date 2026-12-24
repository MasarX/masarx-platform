// Mobile V2 Settings screen — pixel-faithful port of design source
// flow-extras.jsx ScrSettings. Single screen organised into three
// sections (App / Shift / Help) with row-level actions; the design
// source presents granular changes (language, permissions, notifications,
// break, cash drop, incident, support) via bottom sheets — the screen
// itself emits row-callbacks so each can be wired to the host shell
// without nesting navigation. A row shows only when the host passes its
// callback, so a control the server does not support never appears.

import * as React from "react";
import {
  Pressable,
  ScrollView,
  Text as NativeText,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { FxCol, FxLtrText, FxSectionHead } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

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

interface SettingsRowProps {
  readonly theme: MobileV2Theme;
  readonly icon: MobileV2IconName;
  readonly label: string;
  readonly sub?: string;
  readonly subLtr?: boolean;
  readonly writingDirection: "ltr" | "rtl";
  readonly onPress?: () => void;
  readonly accessibilityLabel: string;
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

// Design ScrSettings (flow-extras.jsx:845-851) renders every row with the
// same `row()` helper — default ink label, no per-row tone. The standalone
// Settings screen has no destructive-styled row (the red Sign out treatment
// is exclusive to the side-menu/drawer surface).
function SettingsRow(props: SettingsRowProps): React.ReactElement {
  const { theme: t, writingDirection } = props;
  const labelColor = t.ink;
  const textAlign = writingDirection === "rtl" ? "right" : "left";
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      style={{
        flexDirection: "row",
        alignItems: "center",
        columnGap: MOBILE_V2_SPACING["2xl"],
        paddingHorizontal: 16,
        paddingVertical: 14,
        backgroundColor: t.surface,
      }}
    >
      <View
        style={{
          width: 32,
          height: 32,
          borderRadius: 9,
          backgroundColor: t.surfaceAlt,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <FxIcon name={props.icon} size={16} color={t.muted} />
      </View>
      <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
        <Text
          style={{
            fontSize: 13.5,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            color: labelColor,
            fontFamily: MOBILE_V2_FONT_SANS,
            writingDirection,
            textAlign,
          }}
          numberOfLines={1}
        >
          {props.label}
        </Text>
        {props.sub !== undefined ? (
          props.subLtr === true ? (
            // Pin pure LTR identifiers and LTR language labels so RTL containers
            // never reverse hyphenated codes (e.g. "DRV-2041") while keeping
            // start alignment with the row label above.
            <FxLtrText
              style={{
                fontSize: 11,
                color: t.muted,
                fontFamily: MOBILE_V2_FONT_SANS,
                textAlign,
              }}
              numberOfLines={1}
            >
              {props.sub}
            </FxLtrText>
          ) : (
            <Text
              style={{
                fontSize: 11,
                color: t.muted,
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
                textAlign,
              }}
              numberOfLines={1}
            >
              {props.sub}
            </Text>
          )
        ) : null}
      </FxCol>
      <FxIcon name="chevron-right" size={16} color={t.muted} />
    </Pressable>
  );
}

// Design FxSectionHead (_kit.jsx) padding: 14px top / 16px horizontal /
// 6px bottom. The impl FxSectionHead primitive carries only a small
// vertical pad, so the Settings screen — now edge-to-edge — applies the
// full design inset locally.
const SECTION_HEAD_INSET = {
  paddingTop: MOBILE_V2_SPACING["3xl"],
  paddingHorizontal: MOBILE_V2_SPACING["4xl"],
  paddingBottom: MOBILE_V2_SPACING.md,
} as const;

// Design ScrSettings groups rows in a full-bleed `FxCol gap={1}` over a
// border-toned background — a flat edge-to-edge list with hairline
// dividers, not a rounded inset card.
function RowGroup(props: { readonly theme: MobileV2Theme; readonly children: React.ReactNode }): React.ReactElement {
  return (
    <View style={{ backgroundColor: props.theme.border, rowGap: 1 }}>
      {props.children}
    </View>
  );
}

export function MobileV2SettingsScreen(
  props: MobileV2SettingsScreenProps,
): React.ReactElement {
  const { theme, language, notifications, shift, account, waitingToSend } = props;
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
  const showShift = props.onOpenBreak !== undefined || props.onOpenCashDrop !== undefined
    || props.onOpenIncident !== undefined || props.onSyncNow !== undefined;
  const showHelp = props.onOpenSupport !== undefined || props.onOpenHelp !== undefined;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      {/* Design ScrSettings (flow-extras.jsx:854) is an edge-to-edge list:
          no outer horizontal padding — the FxSectionHead and each row own
          their own 16px inset, and the sections are full-bleed. The design
          ScreenShell content area opens with a 14px gap above the first
          section head. */}
      <ScrollView
        contentContainerStyle={{
          paddingTop: MOBILE_V2_SPACING["3xl"],
          paddingBottom: 96,
        }}
      >
        {/* In-body header stripped — the gallery / host ScreenShell now
            renders the title ("Settings") via FxAppBar. */}

        {/* App — design canvas s-settings artboard has 3 rows: Language /
            Permissions / Notifications. Units + Appearance are exposed
            through dedicated screens (display prefs) rather than as
            top-level settings rows. */}
        <FxSectionHead theme={theme} label={copy.sectionApp} style={SECTION_HEAD_INSET} />
        <RowGroup theme={theme}>
          {props.onOpenLanguage !== undefined ? (
          <SettingsRow
            theme={theme}
            // Design canvas ScrSettings (flow-extras.jsx:857) uses the
            // `globe` icon for the Language row in the standalone Settings
            // screen — the prior comment cited flow-today.jsx (ScrProfile)
            // which is a different screen with its own Account & app section
            // and a `lang` icon there. The `s-settings` route in the gallery
            // renders ScrSettings, so we follow that SSOT here.
            icon="globe"
            label={copy.languageLabel}
            sub={language.label}
            subLtr={language.direction === "ltr"}
            writingDirection={writingDirection}
            onPress={props.onOpenLanguage}
            accessibilityLabel={copy.languageA11y}
          />
          ) : null}
          {props.onOpenPermissions !== undefined ? (
          <SettingsRow
            theme={theme}
            icon="shield"
            label={copy.permissionsLabel}
            sub={permissionsSub}
            writingDirection={writingDirection}
            onPress={props.onOpenPermissions}
            accessibilityLabel={copy.permissionsA11y}
          />
          ) : null}
          {props.onOpenNotifications !== undefined ? (
          <SettingsRow
            theme={theme}
            // Design canvas ScrSettings (flow-today.jsx:300) uses
            // dedicated `bell` icon for Notifications, not `info`.
            // Catalog entry added 2026-05-13 in
            // `mobile-v2-icon-specs.ts`.
            icon="bell"
            label={copy.notificationsLabel}
            sub={notificationsSub}
            writingDirection={writingDirection}
            onPress={props.onOpenNotifications}
            accessibilityLabel={copy.notificationsA11y}
          />
          ) : null}
        </RowGroup>

        {props.display !== undefined ? (
          <>
            <FxSectionHead theme={theme} label={copy.sectionLook} style={SECTION_HEAD_INSET} />
            <View style={{ backgroundColor: theme.surface, paddingHorizontal: 16, paddingVertical: 14 }}>
              {props.display}
            </View>
          </>
        ) : null}

        {/* Shift */}
        {showShift ? (
        <>
        <FxSectionHead theme={theme} label={copy.sectionShift} style={SECTION_HEAD_INSET} />
        <RowGroup theme={theme}>
          {props.onOpenBreak !== undefined ? (
          <SettingsRow
            theme={theme}
            // Design SSOT flow-extras.jsx:863 uses `pause` for this row
            // (it's the affordance to enter the Take-a-break sheet whose
            // primary CTA is also `pause`). The canvas renders the pause
            // glyph as a circle at this small size; we follow SSOT.
            icon="pause"
            label={copy.takeBreakLabel}
            sub={takeBreakSub}
            writingDirection={writingDirection}
            onPress={props.onOpenBreak}
            accessibilityLabel={copy.takeBreakA11y}
          />
          ) : null}
          {props.onOpenCashDrop !== undefined ? (
          <SettingsRow
            theme={theme}
            icon="cash"
            label={copy.cashDropLabel}
            sub={cashDropSub}
            writingDirection={writingDirection}
            onPress={props.onOpenCashDrop}
            accessibilityLabel={copy.cashDropA11y}
          />
          ) : null}
          {props.onOpenIncident !== undefined ? (
          <SettingsRow
            theme={theme}
            icon="alert"
            label={copy.reportIncidentLabel}
            sub={copy.reportIncidentSub}
            writingDirection={writingDirection}
            onPress={props.onOpenIncident}
            accessibilityLabel={copy.reportIncidentA11y}
          />
          ) : null}
          {props.onSyncNow !== undefined ? (
          <SettingsRow
            theme={theme}
            icon="cloud-up"
            label={copy.syncLabel}
            sub={syncSub}
            writingDirection={writingDirection}
            onPress={props.onSyncNow}
            accessibilityLabel={copy.syncA11y}
          />
          ) : null}
        </RowGroup>
        </>
        ) : null}

        {/* Help */}
        {showHelp ? (
        <>
        <FxSectionHead theme={theme} label={copy.sectionHelp} style={SECTION_HEAD_INSET} />
        <RowGroup theme={theme}>
          {props.onOpenSupport !== undefined ? (
          <SettingsRow
            theme={theme}
            icon="message"
            label={copy.dispatchChatLabel}
            sub={account.dispatchOnline === undefined
              ? undefined
              : account.dispatchOnline ? copy.dispatchOnlineSub : copy.dispatchOfflineSub}
            writingDirection={writingDirection}
            onPress={props.onOpenSupport}
            accessibilityLabel={copy.dispatchChatA11y}
          />
          ) : null}
          {props.onOpenHelp !== undefined ? (
          <SettingsRow
            theme={theme}
            icon="doc"
            label={copy.helpArticlesLabel}
            sub={copy.helpArticlesSub}
            writingDirection={writingDirection}
            onPress={props.onOpenHelp}
            accessibilityLabel={copy.helpArticlesA11y}
          />
          ) : null}
        </RowGroup>
        </>
        ) : null}

        {/* Account */}
        {props.onSignOut !== undefined ? (
        <>
        <FxSectionHead theme={theme} label={copy.sectionAccount} style={SECTION_HEAD_INSET} />
        <RowGroup theme={theme}>
          <SettingsRow
            theme={theme}
            icon="logout"
            label={copy.signOutLabel}
            sub={account.employeeId.length > 0 ? account.employeeId : undefined}
            subLtr
            writingDirection={writingDirection}
            onPress={props.onSignOut}
            // Design ScrSettings (flow-extras.jsx:871) renders Sign out with
            // the plain `row()` helper — default ink, no danger tint. The red
            // logout treatment lives only in the separate side-menu/drawer
            // surface (app-shell.jsx:277), not in standalone Settings.
            accessibilityLabel={copy.signOutA11y}
          />
        </RowGroup>
        </>
        ) : null}
      </ScrollView>
    </View>
  );
}
