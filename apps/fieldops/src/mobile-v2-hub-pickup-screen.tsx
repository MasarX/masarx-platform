// Counter where customers collect their parcels: the queue, the chosen
// customer, and the steps to hand the parcels over.

import * as React from "react";
import {
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";

import { selectFieldOpsPluralForm, type StringsSchema } from "./i18n";
import {
  HkCard,
  HkEmpty,
  HkFacts,
  HkList,
  HkRow,
  HkScreen,
  HkText as Text,
  HkTile,
  hkInput,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2ParcelCount,
} from "./mobile-v2-ops-helpers";
import { FxButton, FxChip, FxLtrText } from "./mobile-v2-primitives";
import { resolveFieldOpsInputStyle } from "./mobile-v2-text";
import { MOBILE_V2_RADII, type MobileV2Theme } from "./mobile-v2-themes";

export const MOBILE_V2_HUB_PICKUP_CODE_LENGTH = 6;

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
  /** The organization's currency for a pickup that records none; null when unknown. */
  readonly currency?: string | null;
  readonly locale?: string;
  readonly onSelect: (id: string) => void;
  readonly onOtpChange: (next: string) => void;
  readonly onRetryCode?: (item: MobileV2HubPickupQueueItem) => void;
  readonly retryingCode?: boolean;
  readonly releasing?: boolean;
  readonly onRefreshQueue?: () => void;
  readonly onRelease?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2HubPickupScreen(
  props: MobileV2HubPickupScreenProps,
): React.ReactElement {
  const { theme, queue, otp } = props;
  const { locale, strings, num, fill, direction } = useHkLocale(props.locale);
  const copy = strings.hubPickupScreen;
  const text = hkText(theme);
  const codeCopy = strings.hubPickup;
  const active = queue.find((q) => q.id === props.activeId) ?? queue[0];
  if (active === undefined) {
    return (
      <HkScreen theme={theme} locale={props.locale} style={props.style}>
        <HkEmpty
          theme={theme}
          icon="user"
          title={copy.emptyTitle}
          body={copy.emptyBody}
        />
      </HkScreen>
    );
  }
  const digits = num(MOBILE_V2_HUB_PICKUP_CODE_LENGTH);
  const parcels = formatMobileV2ParcelCount(active.parcels, locale);
  const cash = formatMobileV2CurrencyCompact(
    active.codSar,
    active.codCurrency ?? props.currency,
    { locale },
  );
  const codeReady = otp.trim().length === MOBILE_V2_HUB_PICKUP_CODE_LENGTH;
  const step = (index: number) => (
    <HkTile theme={theme} text={num(index)} size={36} solid={codeReady} />
  );

  // Only a role with the release permission enters the code and hands over.
  const hasReleasePermission = active.hasReleasePermission === true;
  const actionInProgress =
    props.releasing === true || props.retryingCode === true;
  const releaseDisabled = active.canRelease !== true || actionInProgress;
  const { codeIssue } = active;
  const canSendCode =
    props.onRetryCode !== undefined &&
    Boolean(
      active.canRetryCode ||
      active.codeReissueDispatchId ||
      active.codeRecoveryChallengeId,
    );
  const canRecoverCode = canSendCode && Boolean(active.codeRecoveryChallengeId);
  const codeActionLabel = canRecoverCode
    ? codeCopy.recoverCode
    : active.codeReissueDispatchId || codeIssue === "code_reissue_required"
      ? codeCopy.reissueCode
      : codeIssue === "intake_actor_not_authorized"
        ? codeCopy.sendCode
        : codeCopy.retryCode;
  const codeStatus = canRecoverCode
    ? codeCopy.verifyRecipientBeforeRecovery
    : codeIssue
      ? codeCopy.codeIssues[codeIssue]
      : active.codePending
        ? codeCopy.codePending
        : canSendCode && active.codeReissueDispatchId
          ? codeCopy.codeNotReceived
          : !hasReleasePermission
            ? codeCopy.askDeskToRelease
            : null;
  const askDeskToSendCode =
    !hasReleasePermission &&
    !canSendCode &&
    (codeIssue === "intake_actor_not_authorized" ||
      codeIssue === "code_expired" ||
      codeIssue === "code_reissue_required" ||
      codeIssue === "recipient_phone_invalid" ||
      codeIssue === "dispatch_failed");

  return (
    <KeyboardAvoidingView
      style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      <HkScreen
        theme={theme}
        locale={props.locale}
        footer={
          !hasReleasePermission ? undefined : (
            <FxButton
              theme={theme}
              variant="success"
              full
              size="lg"
              icon="check"
              onPress={props.onRelease}
              disabled={releaseDisabled}
              accessibilityLabel={fill(copy.releaseParcelsA11y, { parcels })}
            >
              {fill(copy.releaseParcelsButton, { parcels })}
            </FxButton>
          )
        }
      >
        {queue.length < 2 ? null : (
          <FlatList
            testID="mobile-v2-hub-pickup-queue"
            data={queue}
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ columnGap: 8 }}
            keyExtractor={(item) => item.id}
            renderItem={({ item: q }) => {
              const on = q.id === active.id;
              return (
                <Pressable
                  key={q.id}
                  testID={`mobile-v2-hub-pickup-${q.id}`}
                  onPress={() => props.onSelect(q.id)}
                  accessibilityRole="button"
                  accessibilityLabel={fill(copy.selectCustomerA11y, {
                    customer: q.customer,
                  })}
                  accessibilityState={{ selected: on }}
                  style={{
                    minWidth: 150,
                    paddingHorizontal: 13,
                    paddingVertical: 11,
                    rowGap: 3,
                    alignItems: "flex-start",
                    borderWidth: 1,
                    borderRadius: MOBILE_V2_RADII.card,
                    borderColor: on ? theme.accent : theme.borderStrong,
                    backgroundColor: on ? theme.accentSoft : theme.surface,
                  }}
                >
                  <Text style={{ ...text.title, fontSize: 14 }}>
                    {q.customer}
                  </Text>
                  <Text style={text.sub}>
                    {formatMobileV2ParcelCount(q.parcels, locale)}
                  </Text>
                </Pressable>
              );
            }}
            initialNumToRender={6}
            maxToRenderPerBatch={6}
            windowSize={5}
            removeClippedSubviews
          />
        )}

        <HkCard theme={theme} accent>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              columnGap: 10,
            }}
          >
            <View
              style={{
                flex: 1,
                minWidth: 0,
                rowGap: 4,
                alignItems: "flex-start",
              }}
            >
              <Text style={{ ...text.heading, fontSize: 19, lineHeight: 26 }}>
                {active.customer}
              </Text>
              <FxLtrText style={text.code}>{active.phone}</FxLtrText>
            </View>
            {active.heldDays > 0 ? (
              <FxChip
                theme={theme}
                dense
                tone={active.priority === "high" ? "warning" : "neutral"}
              >
                {fill(
                  selectFieldOpsPluralForm(
                    copy,
                    "heldDaysChip",
                    locale,
                    active.heldDays,
                  ),
                  { days: num(active.heldDays) },
                )}
              </FxChip>
            ) : null}
          </View>
          <HkFacts
            theme={theme}
            items={[
              { label: copy.parcelsLabel, value: num(active.parcels) },
              ...(active.codSar > 0
                ? [
                    {
                      label: copy.codLabel,
                      value: cash,
                      tone: "warning" as const,
                    },
                  ]
                : []),
            ]}
          />
        </HkCard>

        {codeStatus || canSendCode ? (
          <HkCard theme={theme}>
            {codeStatus ? (
              <Text
                accessibilityLiveRegion="polite"
                style={{ ...text.sub, color: theme.ink }}
              >
                {codeStatus}
              </Text>
            ) : null}
            {askDeskToSendCode ? (
              <Text style={text.sub}>{codeCopy.askDeskToSendCode}</Text>
            ) : null}
            {canSendCode ? (
              <FxButton
                theme={theme}
                variant="soft"
                full
                onPress={() => props.onRetryCode?.(active)}
                disabled={actionInProgress}
                accessibilityLabel={codeActionLabel}
              >
                {codeActionLabel}
              </FxButton>
            ) : active.codePending && props.onRefreshQueue ? (
              <FxButton
                theme={theme}
                variant="soft"
                full
                onPress={props.onRefreshQueue}
                accessibilityLabel={codeCopy.refreshQueue}
              >
                {codeCopy.refreshQueue}
              </FxButton>
            ) : null}
          </HkCard>
        ) : null}

        {!hasReleasePermission ? null : (
          <HkList theme={theme}>
            <HkRow
              theme={theme}
              current={!codeReady}
              lead={
                codeReady ? (
                  <HkTile theme={theme} icon="check" tone="success" size={36} />
                ) : (
                  <HkTile theme={theme} text={num(1)} size={36} solid />
                )
              }
              title={copy.verifyRecipientHeading}
              sub={
                codeReady ? copy.verifyDone : fill(copy.verifyHint, { digits })
              }
              below={
                <TextInput
                  value={otp}
                  editable={!releaseDisabled}
                  accessibilityState={{ disabled: releaseDisabled }}
                  onChangeText={props.onOtpChange}
                  placeholder={copy.otpPlaceholder}
                  placeholderTextColor={theme.muted}
                  inputMode="numeric"
                  keyboardType="number-pad"
                  maxLength={MOBILE_V2_HUB_PICKUP_CODE_LENGTH}
                  returnKeyType="done"
                  accessibilityLabel={copy.otpInputA11y}
                  autoComplete="one-time-code"
                  textContentType="oneTimeCode"
                  style={resolveFieldOpsInputStyle(
                    {
                      ...hkInput(theme, direction),
                      alignSelf: "stretch",
                      marginTop: 6,
                      fontSize: 18,
                    },
                    otp,
                    copy.otpPlaceholder,
                  )}
                />
              }
            />
            {active.codSar > 0 ? (
              <HkRow
                theme={theme}
                lead={step(2)}
                title={fill(copy.collectCodButton, { amount: cash })}
                sub={copy.collectHint}
              />
            ) : null}
            <HkRow
              theme={theme}
              lead={step(active.codSar > 0 ? 3 : 2)}
              title={fill(copy.releaseParcelsButton, { parcels })}
              sub={copy.releaseHint}
            />
          </HkList>
        )}
      </HkScreen>
    </KeyboardAvoidingView>
  );
}
