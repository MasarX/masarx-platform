// Mobile V2 Hub Pickup Desk — pixel-faithful port of design source
// flow-network-extras.jsx ScrHubPickup. Counter-staff workflow for
// self-collect: horizontal customer queue strip at top, selected item
// detail card (self-collect badge, parcels/COD stat strip), verify
// recipient card (scan ID + OTP entry + resend), and stacked actions
// (collect COD if any, release parcels, customer-not-present).
//
// The desktop source uses a two-pane grid; mobile parity uses a
// horizontal queue strip + vertical detail stack so single-handed
// thumb reach works without losing the contract.

import * as React from "react";
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text as NativeText,
  TextInput,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  isolateFieldOpsValue,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralCategory,
  type FieldOpsStrings,
} from "./i18n";
import {
  FxButton,
  FxCard,
  FxChip,
  FxCol,
  FxLtrText,
  FxRow,
} from "./mobile-v2-primitives";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
} from "./mobile-v2-ops-helpers";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2HubPickupPriority = "normal" | "high";

export interface MobileV2HubPickupQueueItem {
  readonly id: string;
  readonly customer: string;
  readonly phone: string;
  readonly parcels: number;
  readonly codSar: number;
  readonly heldDays: number;
  readonly priority: MobileV2HubPickupPriority;
}

export interface MobileV2HubPickupScreenProps {
  readonly theme: MobileV2Theme;
  readonly queue: ReadonlyArray<MobileV2HubPickupQueueItem>;
  readonly activeId: string | null;
  readonly otp: string;
  /** ISO currency code, defaults to SAR. Resolved via mobile_cash_policy. */
  readonly currency?: string;
  readonly locale?: string;
  readonly onSelect: (id: string) => void;
  readonly onOtpChange: (next: string) => void;
  readonly onScanId?: () => void;
  readonly onResendOtp?: () => void;
  readonly onCollectCod?: () => void;
  readonly onRelease?: () => void;
  readonly onNotPresent?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

const SECTION_HEAD_STYLE = {
  fontSize: 10,
  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
  letterSpacing: 0.8,
  textTransform: "uppercase" as const,
  fontFamily: MOBILE_V2_FONT_SANS,
};

function formatParcelCount(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["hubPickupScreen"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  const template =
    category === "zero"
      ? copy.parcelCountZero
      : category === "one"
        ? copy.parcelCountOne
        : category === "two"
          ? copy.parcelCountTwo
          : category === "few"
            ? copy.parcelCountFew
            : category === "many"
              ? copy.parcelCountMany
              : copy.parcelCountOther;
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

function formatHeldDaysChip(
  days: number,
  displayLocale: string,
  copy: FieldOpsStrings["hubPickupScreen"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, days);
  const template =
    category === "zero"
      ? copy.heldDaysChipZero
      : category === "one"
        ? copy.heldDaysChipOne
        : category === "two"
          ? copy.heldDaysChipTwo
          : category === "few"
            ? copy.heldDaysChipFew
            : category === "many"
              ? copy.heldDaysChipMany
              : copy.heldDaysChipOther;
  return formatFieldOpsTemplate(
    template,
    { days: formatMobileV2Number(days, displayLocale) },
    displayLocale,
  );
}

export function MobileV2HubPickupScreen(
  props: MobileV2HubPickupScreenProps,
): React.ReactElement {
  const { theme, queue, otp } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).hubPickupScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const currency = props.currency ?? "SAR";
  const active =
    queue.find((q) => q.id === props.activeId) ?? (queue.length > 0 ? queue[0]! : null);
  const activeCodLabel =
    active !== null
      ? formatMobileV2CurrencyCompact(active.codSar, currency, { locale: displayLocale })
      : "";
  const activeParcelsLabel =
    active !== null ? formatParcelCount(active.parcels, displayLocale, copy) : "";

  return (
    <KeyboardAvoidingView
      style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingBottom: 96,
          rowGap: MOBILE_V2_SPACING["2xl"],
        }}
      >
        {/* Horizontal queue strip */}
        {queue.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{
              paddingHorizontal: MOBILE_V2_SPACING["3xl"],
              paddingTop: MOBILE_V2_SPACING["2xl"],
              columnGap: MOBILE_V2_SPACING.md,
            }}
          >
            {queue.map((q) => {
              const on = active !== null && active.id === q.id;
              return (
                <Pressable
                  key={q.id}
                  onPress={() => props.onSelect(q.id)}
                  accessibilityRole="button"
                  accessibilityLabel={formatFieldOpsTemplate(
                    copy.selectCustomerA11y,
                    { customer: q.customer },
                    displayLocale,
                  )}
                  style={{
                    backgroundColor: on ? theme.accentSoft : theme.surface,
                    borderColor: on ? theme.accent : theme.border,
                    borderWidth: 1,
                    borderRadius: 14,
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    minWidth: 180,
                  }}
                >
                  <FxRow gap={MOBILE_V2_SPACING.sm} align="flex-start">
                    <View
                      style={{
                        width: 30,
                        height: 30,
                        borderRadius: 8,
                        backgroundColor:
                          q.priority === "high" ? theme.warningSoft : theme.surfaceAlt,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text
                        style={{
                          color: q.priority === "high" ? theme.warning : theme.muted,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                          fontSize: 11,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                        }}
                      >
                        {formatFieldOpsTemplate(
                          copy.heldDaysCompact,
                          { days: formatMobileV2Number(q.heldDays, displayLocale) },
                          displayLocale,
                        )}
                      </Text>
                    </View>
                    <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                          color: theme.ink,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                        }}
                        numberOfLines={1}
                      >
                        {q.customer}
                      </Text>
                      <FxLtrText
                        style={{
                          fontSize: 10.5,
                          color: theme.muted,
                          fontFamily: MOBILE_V2_FONT_MONO,
                        }}
                        numberOfLines={1}
                      >
                        {q.id}
                      </FxLtrText>
                      <Text
                        style={{
                          fontSize: 10,
                          color: theme.muted,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                        }}
                        numberOfLines={1}
                      >
                        {formatParcelCount(q.parcels, displayLocale, copy)}
                        {q.codSar > 0 ? (
                          <Text
                            style={{
                              color: theme.warning,
                              fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                              writingDirection,
                            }}
                          >
                            {" · "}
                            {formatFieldOpsTemplate(
                              copy.queueCodAmount,
                              {
                                amount: formatMobileV2CurrencyCompact(q.codSar, currency, {
                                  locale: displayLocale,
                                }),
                              },
                              displayLocale,
                            )}
                          </Text>
                        ) : null}
                      </Text>
                    </FxCol>
                  </FxRow>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}

        {/* Detail panel */}
        <View style={{ paddingHorizontal: MOBILE_V2_SPACING["3xl"], rowGap: MOBILE_V2_SPACING.lg }}>
          {active !== null ? (
            <>
              <FxCard theme={theme} accent>
                <FxRow justify="space-between" align="flex-start" gap={MOBILE_V2_SPACING.lg}>
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        fontSize: 9,
                        color: theme.accent,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        letterSpacing: 0.6,
                        textTransform: "uppercase",
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                    >
                      {copy.selfCollectEyebrow}
                    </Text>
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
                      {active.customer}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11.5,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        writingDirection,
                      }}
                      numberOfLines={1}
                    >
                      <FxLtrText>{isolateFieldOpsValue(active.id, displayLocale)}</FxLtrText>
                      {" · "}
                      <FxLtrText>{isolateFieldOpsValue(active.phone, displayLocale)}</FxLtrText>
                    </Text>
                  </FxCol>
                  <FxChip
                    theme={theme}
                    dense
                    tone={active.priority === "high" ? "warning" : "neutral"}
                  >
                    {formatHeldDaysChip(active.heldDays, displayLocale, copy)}
                  </FxChip>
                </FxRow>
                <View style={{ height: 1, backgroundColor: theme.border, marginVertical: 10 }} />
                <FxRow gap={MOBILE_V2_SPACING["2xl"]}>
                  <FxCol gap={2}>
                    <Text style={[SECTION_HEAD_STYLE, { color: theme.muted, writingDirection }]}>
                      {copy.parcelsLabel}
                    </Text>
                    <FxLtrText
                      style={{
                        fontSize: 14,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_MONO,
                      }}
                    >
                      {formatMobileV2Number(active.parcels, displayLocale)}
                    </FxLtrText>
                  </FxCol>
                  {active.codSar > 0 ? (
                    <FxCol gap={2}>
                      <Text style={[SECTION_HEAD_STYLE, { color: theme.muted, writingDirection }]}>
                        {copy.codLabel}
                      </Text>
                      <FxLtrText
                        style={{
                          fontSize: 14,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                          color: theme.warning,
                          fontFamily: MOBILE_V2_FONT_MONO,
                        }}
                      >
                        {activeCodLabel}
                      </FxLtrText>
                    </FxCol>
                  ) : null}
                </FxRow>
              </FxCard>

              {/* Verify recipient */}
              <FxCard theme={theme} padding={14}>
                <Text
                  style={[
                    SECTION_HEAD_STYLE,
                    { color: theme.muted, marginBottom: MOBILE_V2_SPACING.md, writingDirection },
                  ]}
                >
                  {copy.verifyRecipientHeading}
                </Text>
                <FxButton
                  theme={theme}
                  variant="soft"
                  full
                  icon="scan"
                  onPress={props.onScanId}
                  accessibilityLabel={copy.scanIdA11y}
                  style={{ marginBottom: MOBILE_V2_SPACING.md }}
                >
                  {copy.scanIdButton}
                </FxButton>
                <TextInput
                  value={otp}
                  onChangeText={props.onOtpChange}
                  placeholder={copy.otpPlaceholder}
                  placeholderTextColor={theme.muted}
                  inputMode="numeric"
                  keyboardType="number-pad"
                  maxLength={6}
                  returnKeyType="done"
                  accessibilityLabel={copy.otpInputA11y}
                  autoComplete="one-time-code"
                  textContentType="oneTimeCode"
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    borderColor: theme.border,
                    borderWidth: 1,
                    borderRadius: 10,
                    fontSize: 14,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    letterSpacing: 4,
                    textAlign: "center",
                    writingDirection,
                    color: theme.ink,
                    backgroundColor: theme.surface,
                  }}
                />
                <FxButton
                  theme={theme}
                  variant="ghost"
                  size="sm"
                  icon="message"
                  full
                  onPress={props.onResendOtp}
                  accessibilityLabel={copy.resendOtpA11y}
                  style={{ marginTop: 6 }}
                >
                  {formatFieldOpsTemplate(
                    copy.resendOtpButton,
                    { last4: active.phone.slice(-4) },
                    displayLocale,
                  )}
                </FxButton>
              </FxCard>

              {/* Stacked actions */}
              <FxCol gap={MOBILE_V2_SPACING.sm}>
                {active.codSar > 0 ? (
                  <FxButton
                    theme={theme}
                    variant="primary"
                    full
                    size="lg"
                    icon="cash"
                    onPress={props.onCollectCod}
                    accessibilityLabel={formatFieldOpsTemplate(
                      copy.collectCodA11y,
                      { amount: activeCodLabel },
                      displayLocale,
                    )}
                  >
                    {formatFieldOpsTemplate(
                      copy.collectCodButton,
                      { amount: activeCodLabel },
                      displayLocale,
                    )}
                  </FxButton>
                ) : null}
                <FxButton
                  theme={theme}
                  variant="success"
                  full
                  size="lg"
                  icon="check"
                  onPress={props.onRelease}
                  accessibilityLabel={formatFieldOpsTemplate(
                    copy.releaseParcelsA11y,
                    { parcels: activeParcelsLabel },
                    displayLocale,
                  )}
                >
                  {formatFieldOpsTemplate(
                    copy.releaseParcelsButton,
                    { parcels: activeParcelsLabel },
                    displayLocale,
                  )}
                </FxButton>
                <FxButton
                  theme={theme}
                  variant="ghost"
                  full
                  icon="x"
                  onPress={props.onNotPresent}
                  accessibilityLabel={copy.customerNotPresent}
                >
                  {copy.customerNotPresent}
                </FxButton>
              </FxCol>
            </>
          ) : (
            <FxCard theme={theme} padding={24}>
              <FxCol gap={MOBILE_V2_SPACING.sm} style={{ alignItems: "center" }}>
                <Text
                  style={{
                    fontSize: 14,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {copy.emptyTitle}
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    textAlign: "center",
                    writingDirection,
                  }}
                >
                  {copy.emptyBody}
                </Text>
              </FxCol>
            </FxCard>
          )}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
