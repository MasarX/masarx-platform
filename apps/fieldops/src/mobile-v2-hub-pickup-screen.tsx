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

import { FxButton, FxCard, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import { formatHubPickupReleaseLabel, getStrings, resolveLocaleCode, type StringsSchema } from "./i18n";
import { formatMobileV2Amount, formatMobileV2CurrencyCompact } from "./mobile-v2-ops-helpers";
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
  readonly locale?: string;
  readonly queue: ReadonlyArray<MobileV2HubPickupQueueItem>;
  readonly activeId: string | null;
  readonly otp: string;
  /** ISO currency code, defaults to SAR. Resolved via mobile_cash_policy. */
  readonly currency?: string;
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

export function MobileV2HubPickupScreen(
  props: MobileV2HubPickupScreenProps,
): React.ReactElement {
  const { theme, queue, otp, locale = "en" } = props;
  const strings = getStrings(resolveLocaleCode(locale)).hubPickup;
  const countLabel = (label: string, count: number) => label.replace("{count}", formatMobileV2Amount(count, locale));
  const active =
    queue.find((q) => q.id === props.activeId) ?? (queue.length > 0 ? queue[0]! : null);
  const currency = active?.codCurrency ?? props.currency ?? "SAR";
  const codAmount = active === null ? "" : formatMobileV2CurrencyCompact(active.codSar, currency, { locale });
  const parcelCount = active?.parcels;
  const releaseLabel = React.useMemo(
    () => parcelCount === undefined ? "" : formatHubPickupReleaseLabel(parcelCount, locale),
    [locale, parcelCount],
  );
  const collectLabel = strings.collectAmount.replace("{amount}", codAmount);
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
                  accessibilityLabel={strings.selectCustomer.replace("{customer}", () => q.customer)}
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
                        }}
                      >
                        {countLabel(strings.heldShort, q.heldDays)}
                      </Text>
                    </View>
                    <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                          color: theme.ink,
                          fontFamily: MOBILE_V2_FONT_SANS,
                        }}
                        numberOfLines={1}
                      >
                        {q.customer}
                      </Text>
                      <Text
                        style={{
                          fontSize: 10.5,
                          color: theme.muted,
                          fontFamily: MOBILE_V2_FONT_MONO,
                        }}
                        numberOfLines={1}
                      >
                        {q.id}
                      </Text>
                      <Text
                        style={{
                          fontSize: 10,
                          color: theme.muted,
                          fontFamily: MOBILE_V2_FONT_SANS,
                        }}
                        numberOfLines={1}
                      >
                        {countLabel(strings.parcelCount, q.parcels)}
                        {q.codSar > 0 ? (
                          <Text style={{ color: theme.warning, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold }}>
                            {" · "}
                            {strings.codAmount.replace("{amount}",
                              formatMobileV2CurrencyCompact(q.codSar, q.codCurrency ?? props.currency ?? "SAR", { locale }))}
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
                      }}
                    >
                      {strings.selfCollect}
                    </Text>
                    <Text
                      style={{
                        fontSize: 16,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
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
                      }}
                      numberOfLines={1}
                    >
                      {active.id} · {active.phone}
                    </Text>
                  </FxCol>
                  <FxChip
                    theme={theme}
                    dense
                    tone={active.priority === "high" ? "warning" : "neutral"}
                  >
                    {countLabel(strings.heldDays, active.heldDays)}
                  </FxChip>
                </FxRow>
                <View style={{ height: 1, backgroundColor: theme.border, marginVertical: 10 }} />
                <FxRow gap={MOBILE_V2_SPACING["2xl"]}>
                  <FxCol gap={2}>
                    <Text style={[SECTION_HEAD_STYLE, { color: theme.muted }]}>{strings.parcels}</Text>
                    <Text
                      style={{
                        fontSize: 14,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_MONO,
                      }}
                    >
                      {formatMobileV2Amount(active.parcels, locale)}
                    </Text>
                  </FxCol>
                  {active.codSar > 0 ? (
                    <FxCol gap={2}>
                      <Text style={[SECTION_HEAD_STYLE, { color: theme.muted }]}>{strings.cod}</Text>
                      <Text
                        style={{
                          fontSize: 14,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                          color: theme.warning,
                          fontFamily: MOBILE_V2_FONT_MONO,
                        }}
                      >
                        {codAmount}
                      </Text>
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
                      { color: theme.muted, marginBottom: MOBILE_V2_SPACING.md },
                    ]}
                  >
                    {strings.verifyRecipient}
                  </Text>
                ) : null}
                {hasReleasePermission ? (
                  <TextInput
                    value={otp}
                    editable={!releaseDisabled}
                    accessibilityState={{ disabled: releaseDisabled }}
                    onChangeText={props.onOtpChange}
                    placeholder={strings.enterCode}
                    placeholderTextColor={theme.muted}
                    inputMode="numeric"
                    keyboardType="number-pad"
                    maxLength={6}
                    returnKeyType="done"
                    accessibilityLabel={strings.enterCode}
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
                      color: theme.ink,
                      backgroundColor: theme.surface,
                    }}
                  />
                ) : null}
                {codeStatus || canSendCode ? (
                  <FxCol gap={MOBILE_V2_SPACING.sm} style={hasReleasePermission ? { marginTop: MOBILE_V2_SPACING.sm } : undefined}>
                    {codeStatus ? (
                      <Text accessibilityLiveRegion="polite" style={{ color: theme.ink }}>{codeStatus}</Text>
                    ) : null}
                    {askDeskToSendCode ? <Text style={{ color: theme.ink }}>{strings.askDeskToSendCode}</Text> : null}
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
                      accessibilityLabel={collectLabel}
                    >
                      {collectLabel}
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
                    accessibilityLabel={releaseLabel}
                  >
                    {releaseLabel}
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
                  }}
                >
                  {strings.queueEmpty}
                </Text>
              </FxCol>
            </FxCard>
          )}
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
