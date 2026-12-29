// Profile: who the driver is, the route so far, documents, vehicle and app
// choices. A figure or row shows only when the host passes its value, and a
// button only when it passes the callback.

import * as React from "react";
import { AK_SCREEN, AkGroup, AkLabel, AkRow, AkTile, akText } from "./mobile-v2-account-kit";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text as NativeText,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { StatusText } from "./mobile-status-announcement";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  isolateFieldOpsValue,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { FxAvatar, FxButton, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import { formatMobileV2Amount, formatMobileV2Number, resolveMobileV2CurrencySymbol } from "./mobile-v2-ops-helpers";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { MOBILE_V2_FONT_MONO, MOBILE_V2_FONT_SANS, MOBILE_V2_TYPE_WEIGHTS, type MobileV2Theme } from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2ProfileRole = "driver" | "loader" | "rider" | "supervisor";

export type MobileV2ProfileDocStatus = "approved" | "uploaded" | "rejected" | "pending";

export interface MobileV2ProfileStats {
  readonly deliveredToday?: number;
  readonly failedToday?: number;
  readonly codToday?: number;
  readonly onTimeRate?: number;
  readonly rating?: number;
  readonly streakDays?: number;
}

export interface MobileV2ProfileIdentity {
  readonly employeeId: string;
  readonly name: string;
  readonly username?: string;
  readonly phone?: string;
  readonly email?: string;
  readonly address?: string;
  readonly dob?: string;
  readonly vehicle?: string;
  readonly vehicleModel?: string;
  readonly emergencyContactName?: string;
  readonly emergencyContactPhone?: string;
  readonly emergencyContactRelation?: string;
  readonly bankIban?: string;
  readonly bankName?: string;
}

export interface MobileV2ProfileDocument {
  readonly id: string;
  readonly icon: MobileV2IconName;
  readonly label: string;
  readonly sub: string;
  readonly status: MobileV2ProfileDocStatus;
  /** ISO date for the expiry chip; null when N/A (e.g. vehicle photos). */
  readonly expiryIso: string | null;
}

export interface MobileV2ProfileAppStatus {
  readonly languageLabel?: string;
  readonly languageSub?: string;
  readonly securityLabel?: string;
  readonly securitySub?: string;
  readonly notificationLabel?: string;
  readonly appearanceLabel?: string;
  readonly permissionsLabel?: string;
}

export interface MobileV2ProfileScreenProps {
  readonly theme: MobileV2Theme;
  readonly role: MobileV2ProfileRole;
  readonly identity: MobileV2ProfileIdentity;
  readonly stats: MobileV2ProfileStats;
  /** Heading of the figures, when they are not the whole day's. */
  readonly statsHeading?: string;
  readonly openShiftLabel?: string;
  readonly openShiftA11y?: string;
  /** Every required document is approved. */
  readonly kycVerified?: boolean;
  readonly documents: ReadonlyArray<MobileV2ProfileDocument>;
  /** The documents read failed; shown with a retry in place of the documents and vehicle. */
  readonly documentsError?: { readonly message: string; readonly onRetry: () => void };
  readonly appStatus: MobileV2ProfileAppStatus;
  readonly accountId?: string;
  readonly appVersion?: string;
  /** ISO currency code of the cash stat; its label names no currency when null or omitted. */
  readonly currency?: string | null;
  readonly locale?: string;
  readonly onEditProfile?: () => void;
  readonly onOpenAvatar?: () => void;
  readonly onOpenQr?: () => void;
  readonly onOpenShift?: () => void;
  readonly onOpenEmergency?: () => void;
  readonly onOpenBank?: () => void;
  readonly onReuploadDocs?: () => void;
  readonly onSelectDocument?: (id: string) => void;
  readonly onOpenVehicle?: () => void;
  readonly onOpenWallet?: () => void;
  readonly onOpenLanguage?: () => void;
  readonly onOpenSecurity?: () => void;
  readonly onOpenNotifications?: () => void;
  readonly onOpenAppearance?: () => void;
  readonly onOpenPermissions?: () => void;
  readonly onOpenHelp?: () => void;
  readonly onOpenAbout?: () => void;
  readonly onSignOut?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

const DOC_STATUS_TONE: Readonly<Record<MobileV2ProfileDocStatus, FxChipTone>> = {
  approved: "success",
  uploaded: "info",
  rejected: "danger",
  pending: "warning",
};

interface ExpiryChip {
  readonly label: string;
  readonly tone: FxChipTone;
}

function formatStreakDays(
  days: number,
  displayLocale: string,
  copy: FieldOpsStrings["profileScreen"],
): string {
  const template = selectFieldOpsPluralForm(
    copy,
    "streakDays",
    displayLocale,
    days,
  );
  return formatFieldOpsTemplate(
    template,
    { days: formatMobileV2Number(days, displayLocale) },
    displayLocale,
  );
}

function resolveExpiryChip(
  expiryIso: string | null,
  displayLocale: string,
  copy: FieldOpsStrings["profileScreen"],
): ExpiryChip | null {
  if (expiryIso === null) return null;
  const expiry = Date.parse(expiryIso);
  if (Number.isNaN(expiry)) return null;
  const days = Math.round((expiry - Date.now()) / 86_400_000);
  if (days < 0) return { label: copy.expiryExpired, tone: "danger" };
  if (days <= 30) {
    const template = selectFieldOpsPluralForm(
      copy,
      "expiryInDays",
      displayLocale,
      days,
    );
    return {
      label: formatFieldOpsTemplate(
        template,
        { days: formatMobileV2Number(days, displayLocale) },
        displayLocale,
      ),
      tone: "warning",
    };
  }
  if (days <= 90) {
    const months = Math.round(days / 30);
    const template = selectFieldOpsPluralForm(
      copy,
      "expiryInMonths",
      displayLocale,
      months,
    );
    return {
      label: formatFieldOpsTemplate(
        template,
        { months: formatMobileV2Number(months, displayLocale) },
        displayLocale,
      ),
      tone: "info",
    };
  }
  return null;
}

function ProfStatCell(props: {
  readonly theme: MobileV2Theme;
  readonly value: string;
  readonly label: string;
  readonly tone: "default" | "danger" | "success";
}): React.ReactElement {
  const { theme: t } = props;
  return (
    <View style={{ flex: 1, alignItems: "center", rowGap: 2, paddingVertical: 14, paddingHorizontal: 4 }}>
      <Text
        style={{
          ...akText(t).value,
          fontFamily: MOBILE_V2_FONT_MONO,
          fontSize: 20,
          lineHeight: 26,
          color: props.tone === "danger" ? t.danger : props.tone === "success" ? t.success : t.ink,
          writingDirection: "ltr",
        }}
      >
        {props.value}
      </Text>
      <Text style={{ ...akText(t).sub, textAlign: "center" }}>{props.label}</Text>
    </View>
  );
}

/** One detail; `null` when there is nothing to show. */
function detailRow(props: {
  readonly theme: MobileV2Theme;
  readonly dir: "ltr" | "rtl";
  readonly icon: MobileV2IconName;
  readonly label: string;
  readonly value: string | undefined;
  readonly sub?: string;
  readonly onPress?: () => void;
  readonly accessibilityLabel: string;
}): React.ReactNode {
  if (props.value === undefined) return null;
  const subText = props.sub === undefined ? props.label : `${props.label}, ${props.sub}`;
  const label = `${props.accessibilityLabel}: ${props.value}`;
  if (typeof Platform !== "undefined" && Platform?.OS === "web" && props.onPress !== undefined) {
    return (
      <View key={props.label} style={{ position: "relative" }}>
        <View pointerEvents="none">
          <AkRow
            theme={props.theme}
            dir={props.dir}
            leading={<AkTile theme={props.theme} size={36} icon={props.icon} />}
            title={props.value || "—"}
            titleLines={1}
            sub={subText}
            chevron
          />
        </View>
        <Pressable
          onPress={props.onPress}
          accessibilityRole="button"
          accessibilityLabel={label}
          style={StyleSheet.absoluteFillObject}
        />
      </View>
    );
  }
  return (
    <AkRow
      key={props.label}
      theme={props.theme}
      dir={props.dir}
      leading={<AkTile theme={props.theme} size={36} icon={props.icon} />}
      title={props.value || "—"}
      titleLines={1}
      sub={subText}
      onPress={props.onPress}
      accessibilityLabel={label}
    />
  );
}

export function MobileV2ProfileScreen(
  props: MobileV2ProfileScreenProps,
): React.ReactElement {
  const { theme, identity, stats, documents, appStatus, role } = props;
  // #1761: copy, stats, and expiry chips follow the display locale; outside a theme provider they stay English.
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.profileScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  // COD stat label uses the resolved currency symbol (SAR → SAR, AED → د.إ)
  // via the centralized formatter so no symbol literal is hardcoded (#2063).
  const currencySymbol = resolveMobileV2CurrencySymbol(props.currency);
  const text = akText(theme, writingDirection);
  const initials = identity.name
    .split(" ")
    .map((p) => p.charAt(0))
    .join("")
    .slice(0, 2);
  const showVehicle = role === "driver" || role === "rider";
  const handleAndPhone = identity.username !== undefined && identity.phone !== undefined
    ? formatFieldOpsTemplate(
        copy.pairedValue,
        { first: `@${identity.username}`, second: identity.phone },
        displayLocale,
      )
    : null;
  const emergencyContactValue = identity.emergencyContactName === undefined && identity.emergencyContactPhone === undefined
    ? undefined
    : formatFieldOpsTemplate(
        copy.pairedValue,
        {
          first: identity.emergencyContactName ?? "—",
          second: identity.emergencyContactPhone ?? "—",
        },
        displayLocale,
      );
  const statCells: ReadonlyArray<Pick<Parameters<typeof ProfStatCell>[0], "value" | "label" | "tone">> = [
    ...(stats.deliveredToday !== undefined
      ? [{ value: formatMobileV2Number(stats.deliveredToday, displayLocale), label: copy.statDelivered, tone: "success" as const }]
      : []),
    ...(stats.failedToday !== undefined
      ? [{ value: formatMobileV2Number(stats.failedToday, displayLocale), label: copy.statFailed, tone: "danger" as const }]
      : []),
    ...(stats.codToday !== undefined
      ? [{
          value: formatMobileV2Amount(stats.codToday, displayLocale),
          label: currencySymbol === ""
            ? copy.statCodNoCurrency
            : formatFieldOpsTemplate(copy.statCod, { currency: currencySymbol }, displayLocale),
          tone: "default" as const,
        }]
      : []),
    ...(stats.onTimeRate !== undefined
      ? [{ value: `${formatMobileV2Number(stats.onTimeRate, displayLocale)}%`, label: copy.statOnTime, tone: "default" as const }]
      : []),
  ];
  const showChips = props.kycVerified === true || stats.rating !== undefined || stats.streakDays !== undefined;
  const showPersonal = [
    identity.phone, identity.email, identity.address, identity.dob, emergencyContactValue, identity.bankIban,
  ].some((value) => value !== undefined);
  const onOpenVehicle = props.onOpenVehicle ?? props.onEditProfile;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={AK_SCREEN}>
        <AkGroup theme={theme}>
          <View style={{ padding: 14, rowGap: 14 }}>
            <FxRow gap={14} align="center">
              {props.onOpenAvatar === undefined ? (
                <FxAvatar theme={theme} name={initials} size={64} />
              ) : (
                <Pressable onPress={props.onOpenAvatar} accessibilityRole="button" accessibilityLabel={copy.changePhotoA11y}>
                  <FxAvatar theme={theme} name={initials} size={64} />
                </Pressable>
              )}
              <FxCol gap={4} style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ ...text.title, fontSize: 18, lineHeight: 24 }} numberOfLines={2}>{identity.name}</Text>
                <Text style={text.sub} numberOfLines={1}>
                  {handleAndPhone ?? isolateFieldOpsValue(identity.employeeId, displayLocale)}
                </Text>
                {showChips ? (
                  <FxRow gap={6} wrap style={{ rowGap: 6 }}>
                    {props.kycVerified === true ? (
                      <FxChip theme={theme} tone="success" icon="check">{copy.kycVerified}</FxChip>
                    ) : null}
                    {stats.rating !== undefined ? (
                      <FxChip theme={theme} tone="info" icon="star">
                        {formatMobileV2Number(stats.rating, displayLocale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
                      </FxChip>
                    ) : null}
                    {stats.streakDays !== undefined ? (
                      <FxChip theme={theme} tone="accent" icon="flame">
                        {formatStreakDays(stats.streakDays, displayLocale, copy)}
                      </FxChip>
                    ) : null}
                  </FxRow>
                ) : null}
              </FxCol>
            </FxRow>
            {props.onEditProfile !== undefined || props.onOpenQr !== undefined ? (
              <FxRow gap={8}>
                {props.onEditProfile !== undefined ? (
                  <FxButton theme={theme} variant="soft" size="md" icon="user" onPress={props.onEditProfile} accessibilityLabel={`${copy.editProfile} — ${copy.editProfileA11y}`} style={{ flex: 1 }}>
                    {copy.editProfile}
                  </FxButton>
                ) : null}
                {props.onOpenQr !== undefined ? (
                  <FxButton theme={theme} variant="ghost" size="md" icon="id" onPress={props.onOpenQr} accessibilityLabel={`${copy.myId} — ${copy.showMyQrA11y}`} style={{ flex: 1 }}>
                    {copy.myId}
                  </FxButton>
                ) : null}
              </FxRow>
            ) : null}
          </View>
        </AkGroup>

        {statCells.length > 0 ? (
          <AkLabel
            theme={theme}
            dir={writingDirection}
            right={props.onOpenShift === undefined ? undefined : (
              <Pressable
                onPress={props.onOpenShift}
                accessibilityRole="button"
                accessibilityLabel={`${props.openShiftLabel ?? copy.openShift} — ${props.openShiftA11y ?? copy.openShiftA11y}`}
                style={{ minHeight: MIN_TOUCH_TARGET_PX, justifyContent: "center" }}
              >
                <Text style={{ ...text.sub, color: theme.accent, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
                  {props.openShiftLabel ?? copy.openShift}
                </Text>
              </Pressable>
            )}
          >
            {props.statsHeading ?? copy.todayHeading}
          </AkLabel>
        ) : null}
        {statCells.length > 0 ? (
          <AkGroup theme={theme}>
            <FxRow align="stretch">
              {statCells.map((cell) => <ProfStatCell key={cell.label} theme={theme} {...cell} />)}
            </FxRow>
          </AkGroup>
        ) : null}

        {showPersonal ? <AkLabel theme={theme} dir={writingDirection}>{copy.personalDetailsHeading}</AkLabel> : null}
        {showPersonal ? (
          <AkGroup theme={theme}>
            {detailRow({ theme, dir: writingDirection, icon: "phone", label: copy.mobileLabel, value: identity.phone, onPress: props.onEditProfile, accessibilityLabel: copy.editMobileA11y })}
            {detailRow({ theme, dir: writingDirection, icon: "message", label: copy.emailLabel, value: identity.email, onPress: props.onEditProfile, accessibilityLabel: copy.editEmailA11y })}
            {detailRow({ theme, dir: writingDirection, icon: "pin", label: copy.addressLabel, value: identity.address, onPress: props.onEditProfile, accessibilityLabel: copy.editAddressA11y })}
            {detailRow({ theme, dir: writingDirection, icon: "user", label: copy.dobLabel, value: identity.dob, onPress: props.onEditProfile, accessibilityLabel: copy.editDobA11y })}
            {detailRow({ theme, dir: writingDirection, icon: "phone", label: copy.emergencyContactLabel, value: emergencyContactValue, sub: identity.emergencyContactRelation, onPress: props.onOpenEmergency, accessibilityLabel: copy.editEmergencyContactA11y })}
            {detailRow({ theme, dir: writingDirection, icon: "cash", label: copy.bankPayoutsLabel, value: identity.bankIban, sub: identity.bankName, onPress: props.onOpenBank, accessibilityLabel: copy.editBankPayoutsA11y })}
          </AkGroup>
        ) : null}

        {props.documentsError !== undefined ? (
          <AkGroup theme={theme}>
            <FxCol gap={10} style={{ alignItems: "flex-start", padding: 14 }}>
              <StatusText politeness="assertive" style={{ ...text.sub, textAlign: "auto" }}>
                {props.documentsError.message}
              </StatusText>
              <FxButton theme={theme} variant="soft" size="md" onPress={props.documentsError.onRetry} accessibilityLabel={copy.documentsRetry}>
                {copy.documentsRetry}
              </FxButton>
            </FxCol>
          </AkGroup>
        ) : null}

        {documents.length > 0 ? <AkLabel theme={theme} dir={writingDirection}>{copy.identityDocsHeading}</AkLabel> : null}
        {documents.length > 0 ? (
          <AkGroup theme={theme}>
            {documents.map((d) => {
              const statusLabel = copy.docStatus[d.status];
              const expiry = resolveExpiryChip(d.expiryIso, displayLocale, copy);
              const docA11y = formatFieldOpsTemplate(
                copy.documentRowA11y,
                { label: d.label, status: statusLabel },
                displayLocale,
              );
              const rowProps = {
                theme,
                dir: writingDirection,
                leading: <AkTile theme={theme} size={36} icon={d.icon} />,
                title: d.label,
                sub: expiry?.label ?? d.sub,
                right: <FxChip theme={theme} tone={DOC_STATUS_TONE[d.status]}>{statusLabel}</FxChip>,
                chevron: true,
              };
              if (typeof Platform !== "undefined" && Platform?.OS === "web") {
                return (
                  <View key={d.id} style={{ position: "relative" }}>
                    <View pointerEvents="none">
                      <AkRow {...rowProps} />
                    </View>
                    <Pressable
                      onPress={() => props.onSelectDocument?.(d.id)}
                      accessibilityRole="button"
                      accessibilityLabel={docA11y}
                      style={StyleSheet.absoluteFillObject}
                    />
                  </View>
                );
              }
              return (
                <AkRow
                  key={d.id}
                  {...rowProps}
                  onPress={() => props.onSelectDocument?.(d.id)}
                  accessibilityLabel={docA11y}
                />
              );
            })}
          </AkGroup>
        ) : null}
        {documents.length > 0 && props.onReuploadDocs !== undefined ? (
          <FxButton theme={theme} variant="ghost" size="md" full icon="camera" onPress={props.onReuploadDocs}>
            {copy.reuploadAllAction}
          </FxButton>
        ) : null}

        {showVehicle && identity.vehicle !== undefined ? <AkLabel theme={theme} dir={writingDirection}>{copy.vehicleHeading}</AkLabel> : null}
        {showVehicle && identity.vehicle !== undefined ? (
          <AkGroup theme={theme}>
            {detailRow({ theme, dir: writingDirection, icon: "truck", label: copy.plateLabel, value: identity.vehicle, sub: identity.vehicleModel, onPress: onOpenVehicle, accessibilityLabel: copy.updateVehicleA11y })}
          </AkGroup>
        ) : null}

        <AkLabel theme={theme} dir={writingDirection}>{copy.accountAppHeading}</AkLabel>
        <AkGroup theme={theme}>
            {detailRow({ theme, dir: writingDirection, icon: "cash", label: copy.walletLabel, value: props.onOpenWallet !== undefined ? copy.walletValue : undefined, onPress: props.onOpenWallet, accessibilityLabel: copy.openWalletA11y })}
            {detailRow({ theme, dir: writingDirection, icon: "globe", label: copy.languageLabel, value: appStatus.languageLabel, onPress: props.onOpenLanguage, accessibilityLabel: copy.changeLanguageA11y })}
            {detailRow({ theme, dir: writingDirection, icon: "shield", label: copy.securityLabel, value: appStatus.securityLabel, sub: appStatus.securitySub, onPress: props.onOpenSecurity, accessibilityLabel: copy.openSecurityA11y })}
            {detailRow({ theme, dir: writingDirection, icon: "bell", label: copy.notificationsLabel, value: appStatus.notificationLabel, onPress: props.onOpenNotifications, accessibilityLabel: copy.changeNotificationsA11y })}
            {detailRow({ theme, dir: writingDirection, icon: "sun", label: copy.appearanceLabel, value: appStatus.appearanceLabel, onPress: props.onOpenAppearance, accessibilityLabel: copy.changeAppearanceA11y })}
            {detailRow({ theme, dir: writingDirection, icon: "shield", label: copy.permissionsLabel, value: appStatus.permissionsLabel, onPress: props.onOpenPermissions, accessibilityLabel: copy.reviewPermissionsA11y })}
        </AkGroup>

        {props.onOpenHelp !== undefined || props.onOpenAbout !== undefined ? (
          <AkGroup theme={theme}>
            {props.onOpenHelp !== undefined ? (
              typeof Platform !== "undefined" && Platform?.OS === "web" ? (
                <View style={{ position: "relative" }}>
                  <View pointerEvents="none">
                    <AkRow
                      theme={theme}
                      dir={writingDirection}
                      leading={<AkTile theme={theme} size={36} icon="message" />}
                      title={copy.helpSupportTitle}
                      sub={copy.helpSupportSub}
                      chevron
                    />
                  </View>
                  <Pressable
                    onPress={props.onOpenHelp}
                    accessibilityRole="button"
                    accessibilityLabel={copy.openHelpA11y}
                    style={StyleSheet.absoluteFillObject}
                  />
                </View>
              ) : (
                <AkRow
                  theme={theme}
                  dir={writingDirection}
                  leading={<AkTile theme={theme} size={36} icon="message" />}
                  title={copy.helpSupportTitle}
                  sub={copy.helpSupportSub}
                  onPress={props.onOpenHelp}
                  accessibilityLabel={copy.openHelpA11y}
                />
              )
            ) : null}
            {props.onOpenAbout !== undefined ? (
              typeof Platform !== "undefined" && Platform?.OS === "web" ? (
                <View style={{ position: "relative" }}>
                  <View pointerEvents="none">
                    <AkRow
                      theme={theme}
                      dir={writingDirection}
                      leading={<AkTile theme={theme} size={36} icon="info" />}
                      title={copy.aboutTitle}
                      sub={formatFieldOpsTemplate(
                        copy.aboutMeta,
                        { version: props.appVersion ?? "", accountId: props.accountId ?? "" },
                        displayLocale,
                      )}
                      chevron
                    />
                  </View>
                  <Pressable
                    onPress={props.onOpenAbout}
                    accessibilityRole="button"
                    accessibilityLabel={copy.aboutA11y}
                    style={StyleSheet.absoluteFillObject}
                  />
                </View>
              ) : (
                <AkRow
                  theme={theme}
                  dir={writingDirection}
                  leading={<AkTile theme={theme} size={36} icon="info" />}
                  title={copy.aboutTitle}
                  sub={formatFieldOpsTemplate(
                    copy.aboutMeta,
                    { version: props.appVersion ?? "", accountId: props.accountId ?? "" },
                    displayLocale,
                  )}
                  onPress={props.onOpenAbout}
                  accessibilityLabel={copy.aboutA11y}
                />
              )
            ) : null}
          </AkGroup>
        ) : null}

        {props.onSignOut !== undefined ? (
          <FxButton
            theme={theme}
            variant="outline-danger"
            full
            icon="logout"
            onPress={props.onSignOut}
            accessibilityLabel={strings.more.signOut}
          >
            {strings.more.signOut}
          </FxButton>
        ) : null}
      </ScrollView>
    </View>
  );
}
