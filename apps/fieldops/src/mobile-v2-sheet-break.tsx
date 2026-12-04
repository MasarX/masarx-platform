// Mobile V2 Break sheet — pixel-faithful port of design source
// flow-extras.jsx SheetBreak. KSA labour-policy break timer with two
// modes: idle (start a 15/30/45 min break) + ongoing (countdown +
// resume CTA). All thresholds + texts come from props so production
// resolves them via `mobile_break_policy` ladder.

import * as React from "react";
import { Pressable, Text as NativeText, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { FxButton, FxCard, FxCol, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { useMobileV2Strings } from "./mobile-v2-theme-context";
import { formatFieldOpsMessage, formatFieldOpsSubmittedTime } from "./i18n";
import { formatNumber, STATIC_NUMERAL_SYSTEM } from "./numeral-system-policy";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2BreakSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  /** Configured break duration in minutes (policy). */
  readonly durationMin: number;
  /** Mandatory-break threshold in minutes of driving (e.g. 360 = 6h). */
  readonly mandatoryAfterMin: number;
  /**
   * When set, the sheet shows the ongoing-break countdown mode. When
   * undefined, the sheet shows the idle (start) mode.
   */
  readonly ongoingStartedAt?: number;
  /** Caller passes Date.now() each second to drive the countdown. */
  readonly nowMs: number;
  readonly onStart: () => void;
  readonly onEnd: () => void;
  /** Organization time zone from ui_me_v1; the start time shows in it. */
  readonly timeZone?: string | null;
}

// The resume reminder fires this many minutes before the break ends.
const REMINDER_MIN = 5;

export function MobileV2BreakSheet(
  props: MobileV2BreakSheetProps,
): React.ReactElement {
  const { theme } = props;
  const strings = useMobileV2Strings();
  const locale = strings.localeCode;
  const copy = strings.sheets.break;
  const message = (template: string, values: Readonly<Record<string, string | number>>) =>
    formatFieldOpsMessage(locale, template, values);
  const isOngoing = props.ongoingStartedAt !== undefined;

  if (isOngoing && props.ongoingStartedAt !== undefined) {
    const elapsedMin = Math.floor((props.nowMs - props.ongoingStartedAt) / 60000);
    const leftMin = Math.max(0, props.durationMin - elapsedMin);
    const lowTime = leftMin <= 5;
    const startedAt = formatFieldOpsSubmittedTime(new Date(props.ongoingStartedAt).toISOString(), locale, props.timeZone);
    const twoDigits = (value: number) => formatNumber(STATIC_NUMERAL_SYSTEM, value, locale, { minimumIntegerDigits: 2, useGrouping: false });
    return (
      <MobileV2BottomSheet
        theme={theme}
        visible={props.visible}
        onClose={props.onClose}
        title={copy.activeTitle}
        subtitle={message(copy.startedAt, { time: startedAt })}
        primary={
          <FxButton
            theme={theme}
            variant="primary"
            full
            size="lg"
            icon="play"
            onPress={props.onEnd}
            accessibilityLabel={copy.resume}
          >
            {copy.resume}
          </FxButton>
        }
      >
        <FxCol
          gap={MOBILE_V2_SPACING["3xl"]}
          style={{
            alignItems: "center",
            paddingTop: MOBILE_V2_SPACING.lg,
            paddingBottom: MOBILE_V2_SPACING.sm,
          }}
        >
          <Text
            style={{
              fontSize: MOBILE_V2_TYPE_SIZES.metricDisplay,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
              fontFamily: MOBILE_V2_FONT_MONO,
              color: lowTime ? theme.warning : theme.success,
              letterSpacing: -1,
            }}
          >
            {twoDigits(Math.floor(leftMin / 60))}:
            {twoDigits(leftMin % 60)}
          </Text>
          <Text
            style={{
              fontSize: MOBILE_V2_TYPE_SIZES.caption,
              color: theme.muted,
              fontFamily: MOBILE_V2_FONT_SANS,
            }}
          >
            {message(copy.remaining, { minutes: props.durationMin })}
          </Text>
          <FxCard theme={theme} soft style={{ width: "100%" }}>
            <FxRow gap={MOBILE_V2_SPACING.xl} align="center">
              <FxIcon name="info" size={16} color={theme.info} />
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.caption,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  flex: 1,
                }}
              >
                {copy.dispatchPaused}
              </Text>
            </FxRow>
          </FxCard>
        </FxCol>
      </MobileV2BottomSheet>
    );
  }

  // Idle mode — choose duration + start
  const hoursMandatory = Math.floor(props.mandatoryAfterMin / 60);
  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      subtitle={message(copy.policy, { minutes: props.durationMin, hours: hoursMandatory })}
      primary={
        <FxButton
          theme={theme}
          variant="primary"
          full
          size="lg"
          icon="pause"
          onPress={props.onStart}
          accessibilityLabel={message(copy.startA11y, { minutes: props.durationMin })}
        >
          {message(copy.start, { minutes: props.durationMin })}
        </FxButton>
      }
    >
      <FxCol
        gap={MOBILE_V2_SPACING["2xl"]}
        style={{ paddingTop: MOBILE_V2_SPACING.lg, paddingBottom: MOBILE_V2_SPACING.sm }}
      >
        <FxCard theme={theme} soft>
          <FxCol gap={MOBILE_V2_SPACING.sm}>
            <Text
              style={{
                fontSize: MOBILE_V2_TYPE_SIZES.body,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                color: theme.ink,
                fontFamily: MOBILE_V2_FONT_SANS,
              }}
            >
              {copy.whileTitle}
            </Text>
            <Text
              style={{
                fontSize: MOBILE_V2_TYPE_SIZES.caption,
                color: theme.muted,
                fontFamily: MOBILE_V2_FONT_SANS,
                lineHeight: 18,
              }}
            >
              {message(copy.whileBody, { minutes: REMINDER_MIN })}
            </Text>
          </FxCol>
        </FxCard>
        <View
          style={{
            flexDirection: "row",
            columnGap: MOBILE_V2_SPACING.lg,
          }}
        >
          {[15, 30, 45].map((m) => (
            <Pressable
              key={m}
              accessibilityRole="button"
              accessibilityLabel={message(copy.optionA11y, { minutes: m })}
              style={{
                flex: 1,
                alignItems: "center",
                paddingVertical: MOBILE_V2_SPACING["2xl"],
                paddingHorizontal: MOBILE_V2_SPACING.lg,
                backgroundColor: theme.surface,
                borderColor: theme.border,
                borderWidth: 1,
                borderRadius: MOBILE_V2_RADII.button,
              }}
            >
              <Text
                style={{
                  fontSize: 18,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  color: theme.ink,
                }}
              >
                {formatNumber(STATIC_NUMERAL_SYSTEM, m, locale)}
              </Text>
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.label,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {message(copy.minutesUnit, { minutes: m })}
              </Text>
            </Pressable>
          ))}
        </View>
      </FxCol>
    </MobileV2BottomSheet>
  );
}
