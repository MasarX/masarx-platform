// Mobile V2 Profile screen — pixel-faithful port of design source
// flow-today.jsx ScrProfile. Driver "Me" hub: avatar + identity hero
// with KYC/rating/streak chips, today stats strip (Delivered/Failed/COD/
// On-time%), personal details rows, identity & document rows with
// status + expiry chips, vehicle section (driver/rider only), account &
// app rows, and a help/sign-out footer.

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
  selectFieldOpsPluralCategory,
  type FieldOpsPluralCategory,
  type FieldOpsStrings,
} from "./i18n";
import { FxAvatar, FxButton, FxCard, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { formatMobileV2Amount, formatMobileV2Number, resolveMobileV2CurrencySymbol } from "./mobile-v2-ops-helpers";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2ProfileRole = "driver" | "loader" | "rider" | "supervisor";

export type MobileV2ProfileDocStatus = "approved" | "uploaded" | "rejected" | "pending";

export interface MobileV2ProfileStats {
  readonly deliveredToday: number;
  readonly failedToday: number;
  readonly codToday: number;
  readonly onTimeRate: number;
  readonly rating: number;
  readonly streakDays: number;
}

export interface MobileV2ProfileIdentity {
  readonly employeeId: string;
  readonly name: string;
  readonly username: string;
  readonly phone: string;
  readonly email: string;
  readonly address: string;
  readonly dob: string;
  readonly vehicle?: string;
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
  readonly languageLabel: string;
  readonly languageSub: string;
  readonly securityLabel: string;
  readonly securitySub: string;
  readonly notificationLabel: string;
  readonly appearanceLabel: string;
  readonly permissionsLabel: string;
}

export interface MobileV2ProfileScreenProps {
  readonly theme: MobileV2Theme;
  readonly role: MobileV2ProfileRole;
  readonly identity: MobileV2ProfileIdentity;
  readonly stats: MobileV2ProfileStats;
  readonly documents: ReadonlyArray<MobileV2ProfileDocument>;
  readonly appStatus: MobileV2ProfileAppStatus;
  readonly accountId: string;
  readonly appVersion: string;
  /** ISO currency code, defaults to "SAR". */
  readonly currency?: string;
  readonly locale?: string;
  readonly onEditProfile?: () => void;
  readonly onOpenAvatar?: () => void;
  readonly onOpenQr?: () => void;
  readonly onOpenShift?: () => void;
  readonly onOpenEmergency?: () => void;
  readonly onOpenBank?: () => void;
  readonly onReuploadDocs?: () => void;
  readonly onSelectDocument?: (id: string) => void;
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

const DOC_STATUS_STYLE: Readonly<
  Record<MobileV2ProfileDocStatus, { readonly tone: FxChipTone; readonly icon: MobileV2IconName }>
> = Object.freeze({
  approved: Object.freeze({ tone: "success", icon: "check" }),
  uploaded: Object.freeze({ tone: "info", icon: "clock" }),
  rejected: Object.freeze({ tone: "danger", icon: "alert" }),
  pending: Object.freeze({ tone: "warning", icon: "plus" }),
});

interface ExpiryChip {
  readonly label: string;
  readonly tone: FxChipTone;
}

function selectPluralTemplate(
  category: FieldOpsPluralCategory,
  forms: Readonly<Record<FieldOpsPluralCategory, string>>,
): string {
  return forms[category];
}

function formatStreakDays(
  days: number,
  displayLocale: string,
  copy: FieldOpsStrings["profileScreen"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, days);
  const template = selectPluralTemplate(category, {
    zero: copy.streakDaysZero,
    one: copy.streakDaysOne,
    two: copy.streakDaysTwo,
    few: copy.streakDaysFew,
    many: copy.streakDaysMany,
    other: copy.streakDaysOther,
  });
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
    const category = selectFieldOpsPluralCategory(displayLocale, days);
    const template = selectPluralTemplate(category, {
      zero: copy.expiryInDaysZero,
      one: copy.expiryInDaysOne,
      two: copy.expiryInDaysTwo,
      few: copy.expiryInDaysFew,
      many: copy.expiryInDaysMany,
      other: copy.expiryInDaysOther,
    });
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
    const category = selectFieldOpsPluralCategory(displayLocale, months);
    const template = selectPluralTemplate(category, {
      zero: copy.expiryInMonthsZero,
      one: copy.expiryInMonthsOne,
      two: copy.expiryInMonthsTwo,
      few: copy.expiryInMonthsFew,
      many: copy.expiryInMonthsMany,
      other: copy.expiryInMonthsOther,
    });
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
  readonly tone: "default" | "danger" | "warning" | "success" | "accent";
  readonly writingDirection: "ltr" | "rtl";
  readonly first?: boolean;
}): React.ReactElement {
  const { theme: t } = props;
  const color =
    props.tone === "danger"
      ? t.danger
      : props.tone === "warning"
        ? t.warning
        : props.tone === "success"
          ? t.success
          : props.tone === "accent"
            ? t.accent
            : t.ink;
  return (
    <View
      style={{
        flex: 1,
        paddingVertical: 14,
        paddingHorizontal: 4,
        borderStartWidth: props.first === true ? 0 : 1,
        borderStartColor: t.border,
        alignItems: "center",
      }}
    >
      <Text
        style={{
          fontSize: 18,
          fontWeight: "800",
          color,
          lineHeight: 18,
          fontFamily: MOBILE_V2_FONT_SANS,
          writingDirection: "ltr",
        }}
      >
        {props.value}
      </Text>
      <Text
        style={{
          fontSize: 10,
          color: t.muted,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
          letterSpacing: 0.6,
          textTransform: "uppercase",
          marginTop: 4,
          fontFamily: MOBILE_V2_FONT_SANS,
          writingDirection: props.writingDirection,
        }}
      >
        {props.label}
      </Text>
    </View>
  );
}

function RowKV(props: {
  readonly theme: MobileV2Theme;
  readonly icon: MobileV2IconName;
  readonly label: string;
  readonly value: string;
  readonly sub?: string;
  readonly tone?: "default" | "danger" | "warning" | "success";
  readonly writingDirection: "ltr" | "rtl";
  readonly onPress?: () => void;
  readonly accessibilityLabel: string;
}): React.ReactElement {
  const { theme: t } = props;
  const valueColor =
    props.tone === "danger"
      ? t.danger
      : props.tone === "warning"
        ? t.warning
        : props.tone === "success"
          ? t.success
          : t.ink;
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      style={{
        paddingHorizontal: 14,
        paddingVertical: 12,
        borderTopColor: t.border,
        borderTopWidth: 1,
        flexDirection: "row",
        alignItems: "center",
        columnGap: MOBILE_V2_SPACING["2xl"],
      }}
    >
      <View
        style={{
          width: 32,
          height: 32,
          borderRadius: 8,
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
            fontSize: 11,
            color: t.muted,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            letterSpacing: 0.3,
            textTransform: "uppercase",
            fontFamily: MOBILE_V2_FONT_SANS,
            writingDirection: props.writingDirection,
          }}
        >
          {props.label}
        </Text>
        <Text
          style={{
            fontSize: 13,
            color: valueColor,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            fontFamily: MOBILE_V2_FONT_SANS,
            writingDirection: props.writingDirection,
          }}
          numberOfLines={1}
        >
          {props.value || "—"}
        </Text>
        {props.sub !== undefined ? (
          <Text
            style={{
              fontSize: 11,
              color: t.muted,
              fontFamily: MOBILE_V2_FONT_SANS,
              writingDirection: props.writingDirection,
            }}
            numberOfLines={1}
          >
            {props.sub}
          </Text>
        ) : null}
      </FxCol>
      <FxIcon name="chevron-right" size={16} color={t.muted} />
    </Pressable>
  );
}

function ProfSection(props: {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly displayLocale: string;
  readonly writingDirection: "ltr" | "rtl";
  readonly sectionActionA11y: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const { theme: t } = props;
  const directionalArrow = props.writingDirection === "rtl" ? "←" : "→";
  return (
    <View style={{ paddingHorizontal: 16, paddingTop: 18, rowGap: MOBILE_V2_SPACING.lg }}>
      <FxRow justify="space-between" align="center">
        <Text
          style={{
            fontSize: 11,
            color: t.muted,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
            letterSpacing: 0.6,
            textTransform: "uppercase",
            fontFamily: MOBILE_V2_FONT_SANS,
            writingDirection: props.writingDirection,
          }}
        >
          {props.label}
        </Text>
        {props.actionLabel !== undefined && props.onAction !== undefined ? (
          <Pressable
            onPress={props.onAction}
            accessibilityRole="button"
            accessibilityLabel={formatFieldOpsTemplate(
              props.sectionActionA11y,
              { action: props.actionLabel, section: props.label },
              props.displayLocale,
            )}
          >
            <Text
              style={{
                fontSize: 11,
                color: t.accent,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection: props.writingDirection,
              }}
            >
              {`${props.actionLabel} ${directionalArrow}`}
            </Text>
          </Pressable>
        ) : null}
      </FxRow>
      <FxCard theme={t} padding={0}>
        {props.children}
      </FxCard>
    </View>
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
  const currencySymbol = resolveMobileV2CurrencySymbol(props.currency ?? "SAR");
  const initials = identity.name
    .split(" ")
    .map((p) => p.charAt(0))
    .join("")
    .slice(0, 2);
  const showVehicle = role === "driver" || role === "rider";
  const handleAndPhone = formatFieldOpsTemplate(
    copy.pairedValue,
    { first: `@${identity.username}`, second: identity.phone },
    displayLocale,
  );
  const emergencyContactValue = formatFieldOpsTemplate(
    copy.pairedValue,
    {
      first: identity.emergencyContactName ?? "—",
      second: identity.emergencyContactPhone ?? "—",
    },
    displayLocale,
  );

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={{ paddingBottom: 96 }}>
        {/* In-body header block stripped — the gallery / host ScreenShell now
            renders the title ("Me") and subtitle (employeeId · role · vehicle)
            via FxAppBar. */}

        {/* Hero */}
        <View style={{ paddingHorizontal: 16, paddingTop: 14 }}>
          <FxCard theme={theme} padding={16}>
            <FxRow gap={MOBILE_V2_SPACING["3xl"]} align="flex-start">
              <Pressable
                onPress={props.onOpenAvatar}
                accessibilityRole="button"
                accessibilityLabel={copy.changePhotoA11y}
                style={{ position: "relative" }}
              >
                <FxAvatar theme={theme} name={initials} size={64} />
                {/* Camera-icon edit overlay — design canvas ScrProfile renders
                    a 24px yellow disk anchored bottom-end of the avatar
                    (flow-today.jsx:193-195) so the affordance is visible at
                    a glance. */}
                <View
                  style={{
                    position: "absolute",
                    insetInlineEnd: -2,
                    bottom: -2,
                    width: 24,
                    height: 24,
                    borderRadius: 12,
                    backgroundColor: theme.accent,
                    alignItems: "center",
                    justifyContent: "center",
                    borderWidth: 2,
                    borderColor: theme.surface,
                  }}
                >
                  <FxIcon name="camera" size={12} color={theme.accentInk} />
                </View>
              </Pressable>
              <FxCol gap={MOBILE_V2_SPACING.sm} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  style={{
                    fontSize: 16,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                  numberOfLines={1}
                >
                  {identity.name}
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                  numberOfLines={1}
                >
                  {handleAndPhone}
                </Text>
                <FxRow
                  gap={MOBILE_V2_SPACING.md}
                  wrap
                  style={{ marginTop: MOBILE_V2_SPACING.md, rowGap: MOBILE_V2_SPACING.md }}
                >
                  <FxChip theme={theme} tone="success" dense icon="check">
                    {copy.kycVerified}
                  </FxChip>
                  <FxChip theme={theme} tone="info" dense icon="star">
                    {`${formatMobileV2Number(stats.rating, displayLocale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}★`}
                  </FxChip>
                  <FxChip theme={theme} tone="accent" dense icon="flame">
                    {formatStreakDays(stats.streakDays, displayLocale, copy)}
                  </FxChip>
                </FxRow>
              </FxCol>
            </FxRow>
            <FxRow gap={MOBILE_V2_SPACING.md} style={{ marginTop: MOBILE_V2_SPACING["3xl"] }}>
              {/* Design canvas ScrMe (flow-today.jsx:210-211) renders
                  "Edit profile" as a `soft` (neutral) button and "My ID"
                  as a `ghost` button. A prior workaround routed both
                  through `chrome` because the impl `soft` variant was
                  yellow-tinted; with `soft` restored to the design's
                  neutral tokens this matches the canvas directly. */}
              <FxButton
                theme={theme}
                variant="soft"
                size="sm"
                icon="user"
                onPress={props.onEditProfile}
                accessibilityLabel={copy.editProfileA11y}
                full
                style={{ flex: 1 }}
              >
                {copy.editProfile}
              </FxButton>
              <FxButton
                theme={theme}
                variant="ghost"
                size="sm"
                icon="qr"
                onPress={props.onOpenQr}
                accessibilityLabel={copy.showMyQrA11y}
              >
                {copy.myId}
              </FxButton>
            </FxRow>
          </FxCard>
        </View>

        {/* Today stats */}
        <View style={{ paddingHorizontal: 16, paddingTop: 14 }}>
          <FxRow justify="space-between" style={{ marginBottom: 8 }}>
            <Text
              style={{
                fontSize: 11,
                color: theme.muted,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                letterSpacing: 0.6,
                textTransform: "uppercase",
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {copy.todayHeading}
            </Text>
            <Pressable
              onPress={props.onOpenShift}
              accessibilityRole="button"
              accessibilityLabel={copy.openShiftA11y}
            >
              <Text
                style={{
                  fontSize: 11,
                  color: theme.accent,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.openShift}
              </Text>
            </Pressable>
          </FxRow>
          <FxCard theme={theme} padding={0}>
            <FxRow align="stretch">
              <ProfStatCell
                theme={theme}
                value={formatMobileV2Number(stats.deliveredToday, displayLocale)}
                label={copy.statDelivered}
                tone="success"
                writingDirection={writingDirection}
                first
              />
              <ProfStatCell
                theme={theme}
                value={formatMobileV2Number(stats.failedToday, displayLocale)}
                label={copy.statFailed}
                tone="warning"
                writingDirection={writingDirection}
              />
              <ProfStatCell
                theme={theme}
                value={formatMobileV2Amount(stats.codToday, displayLocale)}
                label={formatFieldOpsTemplate(copy.statCod, { currency: currencySymbol }, displayLocale)}
                tone="accent"
                writingDirection={writingDirection}
              />
              <ProfStatCell
                theme={theme}
                value={`${formatMobileV2Number(stats.onTimeRate, displayLocale)}%`}
                label={copy.statOnTime}
                tone="default"
                writingDirection={writingDirection}
              />
            </FxRow>
          </FxCard>
        </View>

        {/* Personal details */}
        <ProfSection
          theme={theme}
          label={copy.personalDetailsHeading}
          displayLocale={displayLocale}
          writingDirection={writingDirection}
          sectionActionA11y={copy.sectionActionA11y}
          actionLabel={copy.editAction}
          onAction={props.onEditProfile}
        >
          <RowKV
            theme={theme}
            icon="phone"
            label={copy.mobileLabel}
            value={identity.phone}
            writingDirection={writingDirection}
            onPress={props.onEditProfile}
            accessibilityLabel={copy.editMobileA11y}
          />
          <RowKV
            theme={theme}
            icon="message"
            label={copy.emailLabel}
            value={identity.email}
            writingDirection={writingDirection}
            onPress={props.onEditProfile}
            accessibilityLabel={copy.editEmailA11y}
          />
          <RowKV
            theme={theme}
            icon="pin"
            label={copy.addressLabel}
            value={identity.address}
            writingDirection={writingDirection}
            onPress={props.onEditProfile}
            accessibilityLabel={copy.editAddressA11y}
          />
          <RowKV
            theme={theme}
            icon="user"
            label={copy.dobLabel}
            value={identity.dob}
            writingDirection={writingDirection}
            onPress={props.onEditProfile}
            accessibilityLabel={copy.editDobA11y}
          />
          <RowKV
            theme={theme}
            icon="phone"
            label={copy.emergencyContactLabel}
            value={emergencyContactValue}
            sub={identity.emergencyContactRelation ?? undefined}
            writingDirection={writingDirection}
            onPress={props.onOpenEmergency}
            accessibilityLabel={copy.editEmergencyContactA11y}
          />
          <RowKV
            theme={theme}
            icon="cash"
            label={copy.bankPayoutsLabel}
            value={identity.bankIban ?? "—"}
            sub={identity.bankName ?? undefined}
            writingDirection={writingDirection}
            onPress={props.onOpenBank}
            accessibilityLabel={copy.editBankPayoutsA11y}
          />
        </ProfSection>

        {/* Identity & documents */}
        <ProfSection
          theme={theme}
          label={copy.identityDocsHeading}
          displayLocale={displayLocale}
          writingDirection={writingDirection}
          sectionActionA11y={copy.sectionActionA11y}
          actionLabel={copy.reuploadAllAction}
          onAction={props.onReuploadDocs}
        >
          {documents.map((d) => {
            const statusStyle = DOC_STATUS_STYLE[d.status];
            const statusLabel = copy.docStatus[d.status];
            const expiry = resolveExpiryChip(d.expiryIso, displayLocale, copy);
            return (
              <Pressable
                key={d.id}
                onPress={() => props.onSelectDocument?.(d.id)}
                accessibilityRole="button"
                accessibilityLabel={formatFieldOpsTemplate(
                  copy.documentRowA11y,
                  { label: d.label, status: statusLabel },
                  displayLocale,
                )}
                style={{
                  paddingHorizontal: 16,
                  paddingVertical: 14,
                  borderTopColor: theme.border,
                  borderTopWidth: 1,
                }}
              >
                <FxRow gap={MOBILE_V2_SPACING["2xl"]} align="flex-start">
                  <View
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 9,
                      backgroundColor: theme.surfaceAlt,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FxIcon name={d.icon} size={18} color={theme.muted} />
                  </View>
                  <FxCol gap={3} style={{ flex: 1, minWidth: 0 }}>
                    <FxRow justify="space-between" align="center">
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                          color: theme.ink,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                          flex: 1,
                          minWidth: 0,
                        }}
                        numberOfLines={1}
                      >
                        {d.label}
                      </Text>
                      <FxChip
                        theme={theme}
                        dense
                        tone={statusStyle.tone}
                        icon={statusStyle.icon}
                      >
                        {statusLabel}
                      </FxChip>
                    </FxRow>
                    <Text
                      style={{
                        fontSize: 11.5,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                      numberOfLines={1}
                    >
                      {d.sub}
                    </Text>
                    {expiry !== null ? (
                      <FxChip theme={theme} dense tone={expiry.tone} icon="clock">
                        {expiry.label}
                      </FxChip>
                    ) : null}
                  </FxCol>
                  <View style={{ marginTop: 10 }}>
                    <FxIcon name="chevron-right" size={16} color={theme.muted} />
                  </View>
                </FxRow>
              </Pressable>
            );
          })}
        </ProfSection>

        {/* Vehicle */}
        {showVehicle ? (
          <ProfSection
            theme={theme}
            label={copy.vehicleHeading}
            displayLocale={displayLocale}
            writingDirection={writingDirection}
            sectionActionA11y={copy.sectionActionA11y}
          >
            <RowKV
              theme={theme}
              icon="truck"
              label={copy.plateLabel}
              value={identity.vehicle ?? "—"}
              writingDirection={writingDirection}
              onPress={props.onEditProfile}
              accessibilityLabel={copy.updateVehicleA11y}
            />
          </ProfSection>
        ) : null}

        {/* Account & app */}
        <ProfSection
          theme={theme}
          label={copy.accountAppHeading}
          displayLocale={displayLocale}
          writingDirection={writingDirection}
          sectionActionA11y={copy.sectionActionA11y}
        >
          <RowKV
            theme={theme}
            icon="globe"
            label={copy.languageLabel}
            value={appStatus.languageLabel}
            sub={appStatus.languageSub}
            writingDirection={writingDirection}
            onPress={props.onOpenLanguage}
            accessibilityLabel={copy.changeLanguageA11y}
          />
          <RowKV
            theme={theme}
            icon="shield"
            label={copy.securityLabel}
            value={appStatus.securityLabel}
            sub={appStatus.securitySub}
            writingDirection={writingDirection}
            onPress={props.onOpenSecurity}
            accessibilityLabel={copy.openSecurityA11y}
          />
          <RowKV
            theme={theme}
            icon="info"
            label={copy.notificationsLabel}
            value={appStatus.notificationLabel}
            writingDirection={writingDirection}
            onPress={props.onOpenNotifications}
            accessibilityLabel={copy.changeNotificationsA11y}
          />
          <RowKV
            theme={theme}
            icon="sun"
            label={copy.appearanceLabel}
            value={appStatus.appearanceLabel}
            writingDirection={writingDirection}
            onPress={props.onOpenAppearance}
            accessibilityLabel={copy.changeAppearanceA11y}
          />
          <RowKV
            theme={theme}
            icon="shield"
            label={copy.permissionsLabel}
            value={appStatus.permissionsLabel}
            writingDirection={writingDirection}
            onPress={props.onOpenPermissions}
            accessibilityLabel={copy.reviewPermissionsA11y}
          />
        </ProfSection>

        {/* Help + sign-out */}
        <View style={{ paddingHorizontal: 16, paddingTop: 18, paddingBottom: 28 }}>
          <FxCard theme={theme} padding={0}>
            <Pressable
              onPress={props.onOpenHelp}
              accessibilityRole="button"
              accessibilityLabel={copy.openHelpA11y}
              style={{
                paddingHorizontal: 16,
                paddingVertical: 14,
                flexDirection: "row",
                alignItems: "center",
                columnGap: MOBILE_V2_SPACING["2xl"],
                backgroundColor: theme.surface,
              }}
            >
              <View
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 9,
                  backgroundColor: theme.surfaceAlt,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <FxIcon name="message" size={16} color={theme.muted} />
              </View>
              <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {copy.helpSupportTitle}
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {copy.helpSupportSub}
                </Text>
              </FxCol>
              <FxIcon name="chevron-right" size={16} color={theme.muted} />
            </Pressable>
            <Pressable
              onPress={props.onOpenAbout}
              accessibilityRole="button"
              accessibilityLabel={copy.aboutA11y}
              style={{
                paddingHorizontal: 16,
                paddingVertical: 14,
                flexDirection: "row",
                alignItems: "center",
                columnGap: MOBILE_V2_SPACING["2xl"],
                backgroundColor: theme.surface,
                borderTopColor: theme.border,
                borderTopWidth: 1,
              }}
            >
              <View
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 9,
                  backgroundColor: theme.surfaceAlt,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <FxIcon name="info" size={16} color={theme.muted} />
              </View>
              <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {copy.aboutTitle}
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {formatFieldOpsTemplate(
                    copy.aboutMeta,
                    { version: props.appVersion, accountId: props.accountId },
                    displayLocale,
                  )}
                </Text>
              </FxCol>
              <FxIcon name="chevron-right" size={16} color={theme.muted} />
            </Pressable>
          </FxCard>

          <FxButton
            theme={theme}
            variant="ghost"
            full
            icon="logout"
            onPress={props.onSignOut}
            accessibilityLabel={strings.more.signOut}
            style={{ marginTop: MOBILE_V2_SPACING["3xl"] }}
          >
            {strings.more.signOut}
          </FxButton>
        </View>
      </ScrollView>
    </View>
  );
}
