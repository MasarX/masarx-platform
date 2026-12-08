// Mobile V2 Hub Pickup Desk — pixel-faithful port of design source
// flow-network-extras.jsx ScrHubPickup. Counter-staff workflow for
// self-collect: horizontal customer queue strip at top, selected item
// detail card (self-collect badge, parcels/COD stat strip), verify
// recipient card (code entry and delivery or recovery), then COD
// collection and parcel release for authorized counter staff.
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
  type StringsSchema,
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
  readonly codCurrency?: string;
  readonly hasReleasePermission?: boolean;
  readonly canRelease?: boolean;
  readonly codeIssue?: keyof StringsSchema["hubPickup"]["codeIssues"];
  readonly canRetryCode?: boolean;
  readonly codeReissueDispatchId?: string;
  readonly codeRecoveryChallengeId?: string;
  readonly codePending?: boolean;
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
  readonly onRetryCode?: (item: MobileV2HubPickupQueueItem) => void;
  readonly retryingCode?: boolean;
  readonly releasing?: boolean;
  readonly onRefreshQueue?: () => void;
  readonly onCollectCod?: () => void;
  readonly onRelease?: () => void;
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
  const strings = getStrings(locale).hubPickup;
  const writingDirection = resolveDirectionForLocale(locale);
  const itemCurrency = (item: MobileV2HubPickupQueueItem) => item.codCurrency ?? props.currency ?? "SAR";
  const active =
    queue.find((q) => q.id === props.activeId) ?? (queue.length > 0 ? queue[0]! : null);
  const activeCodLabel =
    active !== null
      ? formatMobileV2CurrencyCompact(active.codSar, itemCurrency(active), { locale: displayLocale })
      : "";
  const activeParcelsLabel =
    active !== null ? formatParcelCount(active.parcels, displayLocale, copy) : "";
  const hasReleasePermission = active?.hasReleasePermission === true;
  const actionInProgress = props.releasing === true || props.retryingCode === true;
  const releaseDisabled = active?.canRelease !== true || actionInProgress;
  const codeIssue = active?.codeIssue;
  const canSendCode = props.onRetryCode !== undefined &&
    Boolean(active?.canRetryCode || active?.codeReissueDispatchId || active?.codeRecoveryChallengeId);
  const canRecoverCode = canSendCode && Boolean(active?.codeRecoveryChallengeId);
  const codeActionLabel = canRecoverCode ? strings.recoverCode
    : active?.codeReissueDispatchId || codeIssue === "code_reissue_required" ? strings.reissueCode
    : codeIssue === "intake_actor_not_authorized" ? strings.sendCode : strings.retryCode;
  const codeStatus = canRecoverCode ? strings.verifyRecipientBeforeRecovery
    : codeIssue ? strings.codeIssues[codeIssue]
    : active?.codePending ? strings.codePending
    : canSendCode && active?.codeReissueDispatchId ? strings.codeNotReceived
    : !hasReleasePermission ? strings.askDeskToRelease : null;
  const askDeskToSendCode = !hasReleasePermission && !canSendCode &&
    (codeIssue === "intake_actor_not_authorized" || codeIssue === "code_expired" ||
      codeIssue === "code_reissue_required" || codeIssue === "recipient_phone_invalid" || codeIssue === "dispatch_failed");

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
            testID="mobile-v2-hub-pickup-queue"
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
                  accessibilityState={{ selected: on }}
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
                                amount: formatMobileV2CurrencyCompact(q.codSar, itemCurrency(q), {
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
                {hasReleasePermission || canRecoverCode ? (
                  <Text
                    style={[
                      SECTION_HEAD_STYLE,
                      { color: theme.muted, marginBottom: MOBILE_V2_SPACING.md, writingDirection },
                    ]}
                  >
                    {copy.verifyRecipientHeading}
                  </Text>
                ) : null}
                {hasReleasePermission ? (
                  <TextInput
                    value={otp}
                    editable={!releaseDisabled}
                    accessibilityState={{ disabled: releaseDisabled }}
                    onChangeText={props.onOtpChange}
                    placeholder={copy.otpInputA11y}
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
                ) : null}
                {codeStatus || canSendCode ? (
                  <FxCol gap={MOBILE_V2_SPACING.sm} style={hasReleasePermission ? { marginTop: MOBILE_V2_SPACING.sm } : undefined}>
                    {codeStatus ? (
                      <Text accessibilityLiveRegion="polite" style={{ color: theme.ink, writingDirection }}>
                        {codeStatus}
                      </Text>
                    ) : null}
                    {askDeskToSendCode ? (
                      <Text style={{ color: theme.ink, writingDirection }}>{strings.askDeskToSendCode}</Text>
                    ) : null}
                    {canSendCode ? (
                      <FxButton theme={theme} variant="soft" full onPress={() => props.onRetryCode?.(active)}
                        disabled={actionInProgress} accessibilityLabel={codeActionLabel}>
                        {codeActionLabel}
                      </FxButton>
                    ) : active.codePending && props.onRefreshQueue ? (
                      <FxButton theme={theme} variant="soft" full onPress={props.onRefreshQueue}
                        accessibilityLabel={strings.refreshQueue}>
                        {strings.refreshQueue}
                      </FxButton>
                    ) : null}
                  </FxCol>
                ) : null}
              </FxCard>

              {hasReleasePermission ? (
                <FxCol gap={MOBILE_V2_SPACING.sm}>
                  {active.codSar > 0 ? (
                    <FxButton
                      theme={theme}
                      variant="primary"
                      full
                      size="lg"
                      icon="cash"
                      onPress={props.onCollectCod}
                      disabled={releaseDisabled}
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
                    disabled={releaseDisabled}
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
                </FxCol>
              ) : null}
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
