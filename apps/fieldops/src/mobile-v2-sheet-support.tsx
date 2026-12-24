// Message to dispatch: pick a topic, write what happened, send. Each message
// opens a support case that dispatch works in the Console. Topics come from
// mobile_support_policy.

import * as React from "react";
import { Pressable, Text as NativeText, TextInput, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { formatFieldOpsTemplate, getStrings, resolveDirectionForLocale, resolveLocaleCode } from "./i18n";
import { StatusText } from "./mobile-status-announcement";
import { FxButton, FxCard, FxCol, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import type { MobileV2SupportTopic } from "./mobile-v2-driver-comms";
import {
  MOBILE_V2_DIMENSIONS,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

/** The server refuses longer messages (submit_fieldops_support_message_v1). */
const MESSAGE_MAX_LENGTH = 2000;

export interface MobileV2SupportSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  /** Undefined until the policy has been read. */
  readonly topics: ReadonlyArray<MobileV2SupportTopic> | undefined;
  readonly topicsFailed: boolean;
  readonly onRetryTopics: () => void;
  readonly selectedTopicId: string | null;
  readonly message: string;
  readonly online: boolean;
  readonly busy: boolean;
  readonly errorMessage: string | null;
  readonly locale: string;
  readonly onSelectTopic: (id: string) => void;
  readonly onMessageChange: (next: string) => void;
  readonly onSubmit: () => void;
  /** Set only when a dispatch phone number is configured. */
  readonly onCallDispatch?: () => void;
}

export function MobileV2SupportSheet(props: MobileV2SupportSheetProps): React.ReactElement {
  const { theme } = props;
  const locale = resolveLocaleCode(props.locale);
  const strings = getStrings(locale);
  const copy = strings.supportSheet;
  const writingDirection = resolveDirectionForLocale(locale);
  const picked = props.topics?.find((topic) => topic.id === props.selectedTopicId);
  const ready = picked !== undefined && props.message.trim().length > 0;
  const textStyle = {
    fontSize: MOBILE_V2_TYPE_SIZES.caption,
    color: theme.muted,
    fontFamily: MOBILE_V2_FONT_SANS,
    writingDirection,
  };

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      subtitle={copy.subtitle}
    >
      {props.topics === undefined ? (
        <FxCol gap={MOBILE_V2_SPACING.lg} style={{ paddingVertical: MOBILE_V2_SPACING.lg }}>
          <StatusText politeness="polite" style={{ ...textStyle, textAlign: "auto" }}>
            {props.topicsFailed ? copy.topicsFailed : copy.topicsLoading}
          </StatusText>
          {props.topicsFailed ? (
            <FxButton theme={theme} variant="soft" onPress={props.onRetryTopics}>
              {strings.liveReads.retry}
            </FxButton>
          ) : null}
        </FxCol>
      ) : (
        <View
          style={{
            backgroundColor: theme.border,
            borderTopWidth: 1,
            borderBottomWidth: 1,
            borderColor: theme.border,
            rowGap: 1,
          }}
        >
          {props.topics.map((topic) => {
            const on = props.selectedTopicId === topic.id;
            const label = locale === "ar" ? topic.labelAr : topic.labelEn;
            return (
              <Pressable
                key={topic.id}
                onPress={() => props.onSelectTopic(topic.id)}
                accessibilityRole="button"
                accessibilityLabel={formatFieldOpsTemplate(copy.selectTopicA11y, { topic: label }, props.locale)}
                accessibilityState={{ selected: on }}
                style={{
                  backgroundColor: theme.surface,
                  padding: MOBILE_V2_SPACING["2xl"],
                  flexDirection: "row",
                  alignItems: "center",
                  columnGap: MOBILE_V2_SPACING.md,
                }}
              >
                <View
                  style={{
                    width: MOBILE_V2_DIMENSIONS.sheetTypeIcon,
                    height: MOBILE_V2_DIMENSIONS.sheetTypeIcon,
                    borderRadius: MOBILE_V2_RADII.iconDisk,
                    backgroundColor: on ? theme.accentSoft : theme.surfaceAlt,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <FxIcon name={topic.icon} size={16} color={on ? theme.accent : theme.muted} />
                </View>
                <Text
                  style={{
                    flex: 1,
                    fontSize: MOBILE_V2_TYPE_SIZES.rowLabel,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {label}
                </Text>
                {on ? <FxIcon name="check" size={18} color={theme.accent} /> : null}
              </Pressable>
            );
          })}
        </View>
      )}

      {picked !== undefined ? (
        <FxCol gap={MOBILE_V2_SPACING.md} style={{ paddingTop: MOBILE_V2_SPACING.md }}>
          <Text style={{ ...textStyle, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>{copy.describeIssueHeading}</Text>
          <TextInput
            value={props.message}
            onChangeText={props.onMessageChange}
            placeholder={copy.describeIssuePlaceholder}
            placeholderTextColor={theme.muted}
            accessibilityLabel={copy.describeIssueHeading}
            maxLength={MESSAGE_MAX_LENGTH}
            multiline
            numberOfLines={4}
            style={{
              borderColor: theme.border,
              borderWidth: 1,
              borderRadius: MOBILE_V2_RADII.button,
              backgroundColor: theme.surface,
              color: theme.ink,
              fontFamily: MOBILE_V2_FONT_SANS,
              fontSize: MOBILE_V2_TYPE_SIZES.body,
              padding: MOBILE_V2_SPACING["2xl"],
              minHeight: 88,
              textAlignVertical: "top",
              writingDirection,
              textAlign: writingDirection === "rtl" ? "right" : "left",
            }}
          />
        </FxCol>
      ) : null}

      {props.errorMessage !== null ? (
        <StatusText politeness="assertive" style={{ ...textStyle, color: theme.danger, textAlign: "auto" }}>
          {props.errorMessage}
        </StatusText>
      ) : !props.online ? (
        <FxCard theme={theme} soft>
          <FxRow gap={MOBILE_V2_SPACING.md} align="center">
            <FxIcon name="wifi-off" size={14} color={theme.warning} />
            <Text style={{ ...textStyle, color: theme.ink, flex: 1 }}>{copy.offlineHint}</Text>
          </FxRow>
        </FxCard>
      ) : null}

      <FxCol gap={MOBILE_V2_SPACING.md}>
        <FxButton
          theme={theme}
          variant={ready ? "primary" : "soft"}
          full
          size="lg"
          icon="message"
          disabled={!ready || props.busy}
          onPress={props.onSubmit}
        >
          {ready ? copy.sendToDispatchCta : copy.pickTopicAndMessageCta}
        </FxButton>
        {props.onCallDispatch !== undefined ? (
          <FxButton theme={theme} variant="ghost" full icon="phone" onPress={props.onCallDispatch}>
            {copy.callCta}
          </FxButton>
        ) : null}
      </FxCol>
    </MobileV2BottomSheet>
  );
}
