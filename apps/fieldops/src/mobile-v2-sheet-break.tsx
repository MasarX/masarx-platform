// Mobile V2 Break sheet — pixel-faithful port of design source
// flow-extras.jsx SheetBreak. KSA labour-policy break timer with two
// modes: idle (start a 15/30/45 min break) + ongoing (countdown +
// resume CTA). All thresholds + texts come from props so production
// resolves them via `mobile_break_policy` ladder.

import * as React from "react";
import { Pressable, Text as NativeText, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  createFieldOpsTimeFormatter,
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralCategory,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxButton, FxCard, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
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

const BREAK_REMINDER_MINUTES = 5;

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
  /** Optional display locale (defaults to theme context locale or "en"). */
  readonly locale?: string;
  /** Optional organization IANA time zone for formatting `ongoingStartedAt`. */
  readonly timeZone?: string | null;
  readonly onStart: () => void;
  readonly onEnd: () => void;
}

function formatBreakDuration(
  minutes: number,
  displayLocale: string,
  copy: FieldOpsStrings["breakSheet"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, minutes);
  const template =
    category === "zero"
      ? copy.durationMinZero
      : category === "one"
        ? copy.durationMinOne
        : category === "two"
          ? copy.durationMinTwo
          : category === "few"
            ? copy.durationMinFew
            : category === "many"
              ? copy.durationMinMany
              : copy.durationMinOther;
  return formatFieldOpsTemplate(
    template,
    { minutes: formatMobileV2Number(minutes, displayLocale) },
    displayLocale,
  );
}

function formatDrivingHours(
  hours: number,
  displayLocale: string,
  copy: FieldOpsStrings["breakSheet"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, hours);
  const template =
    category === "zero"
      ? copy.drivingHoursZero
      : category === "one"
        ? copy.drivingHoursOne
        : category === "two"
          ? copy.drivingHoursTwo
          : category === "few"
            ? copy.drivingHoursFew
            : category === "many"
              ? copy.drivingHoursMany
              : copy.drivingHoursOther;
  return formatFieldOpsTemplate(
    template,
    { hours: formatMobileV2Number(hours, displayLocale) },
    displayLocale,
  );
}

export function MobileV2BreakSheet(
  props: MobileV2BreakSheetProps,
): React.ReactElement {
  const { theme } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).breakSheet;
  const writingDirection = resolveDirectionForLocale(locale);
  const isOngoing = props.ongoingStartedAt !== undefined;
  const durationLabel = formatMobileV2Number(props.durationMin, displayLocale);

  if (isOngoing && props.ongoingStartedAt !== undefined) {
    const elapsedMin = Math.floor((props.nowMs - props.ongoingStartedAt) / 60000);
    const leftMin = Math.max(0, props.durationMin - elapsedMin);
    const lowTime = leftMin <= 5;
    const startedTime = createFieldOpsTimeFormatter(
      displayLocale,
      props.timeZone ?? null,
    ).format(new Date(props.ongoingStartedAt));
    const countdownHours = formatMobileV2Number(Math.floor(leftMin / 60), displayLocale, {
      minimumIntegerDigits: 2,
    });
    const countdownMinutes = formatMobileV2Number(leftMin % 60, displayLocale, {
      minimumIntegerDigits: 2,
    });
    const countdownDisplay = `${countdownHours}:${countdownMinutes}`;

    return (
      <MobileV2BottomSheet
        theme={theme}
        visible={props.visible}
        onClose={props.onClose}
        title={copy.ongoingTitle}
        subtitle={formatFieldOpsTemplate(
          copy.ongoingSubtitle,
          { time: startedTime },
          displayLocale,
        )}
        primary={
          <FxButton
            theme={theme}
            variant="primary"
            full
            size="lg"
            icon="play"
            onPress={props.onEnd}
            accessibilityLabel={copy.resumeRouteA11y}
          >
            {copy.resumeRouteCta}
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
          <FxLtrText
            style={{
              fontSize: MOBILE_V2_TYPE_SIZES.metricDisplay,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
              fontFamily: MOBILE_V2_FONT_MONO,
              color: lowTime ? theme.warning : theme.success,
              letterSpacing: -1,
            }}
          >
            {countdownDisplay}
          </FxLtrText>
          <Text
            style={{
              fontSize: MOBILE_V2_TYPE_SIZES.caption,
              color: theme.muted,
              fontFamily: MOBILE_V2_FONT_SANS,
              writingDirection,
            }}
          >
            {formatFieldOpsTemplate(
              copy.timeRemainingCaption,
              { minutes: durationLabel },
              displayLocale,
            )}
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
                  writingDirection,
                }}
              >
                {copy.ongoingDispatchInfo}
              </Text>
            </FxRow>
          </FxCard>
        </FxCol>
      </MobileV2BottomSheet>
    );
  }

  // Idle mode — choose duration + start
  const hoursMandatory = Math.floor(props.mandatoryAfterMin / 60);
  const formattedDuration = formatBreakDuration(props.durationMin, displayLocale, copy);
  const formattedHours = formatDrivingHours(hoursMandatory, displayLocale, copy);
  const reminderMinutesLabel = formatMobileV2Number(BREAK_REMINDER_MINUTES, displayLocale);

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.idleTitle}
      subtitle={formatFieldOpsTemplate(
        copy.idleSubtitle,
        { duration: formattedDuration, hours: formattedHours },
        displayLocale,
      )}
      primary={
        <FxButton
          theme={theme}
          variant="primary"
          full
          size="lg"
          icon="pause"
          onPress={props.onStart}
          accessibilityLabel={formatFieldOpsTemplate(
            selectFieldOpsPluralForm(copy, "startBreakA11y", displayLocale, props.durationMin),
            { minutes: durationLabel },
            displayLocale,
          )}
        >
          {formatFieldOpsTemplate(
            copy.startBreakCta,
            { minutes: durationLabel },
            displayLocale,
          )}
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
                writingDirection,
              }}
            >
              {copy.whileOnBreakTitle}
            </Text>
            <Text
              style={{
                fontSize: MOBILE_V2_TYPE_SIZES.caption,
                color: theme.muted,
                fontFamily: MOBILE_V2_FONT_SANS,
                lineHeight: 18,
                writingDirection,
              }}
            >
              {formatFieldOpsTemplate(
                copy.whileOnBreakBody,
                { reminderMinutes: reminderMinutesLabel },
                displayLocale,
              )}
            </Text>
          </FxCol>
        </FxCard>
        <View
          style={{
            flexDirection: "row",
            columnGap: MOBILE_V2_SPACING.lg,
          }}
        >
          {[15, 30, 45].map((m) => {
            const optionLabel = formatMobileV2Number(m, displayLocale);
            return (
              <Pressable
                key={m}
                accessibilityRole="button"
                accessibilityLabel={formatFieldOpsTemplate(
                  selectFieldOpsPluralForm(copy, "durationOptionA11y", displayLocale, m),
                  { minutes: optionLabel },
                  displayLocale,
                )}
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
                  {optionLabel}
                </Text>
                <Text
                  style={{
                    fontSize: MOBILE_V2_TYPE_SIZES.label,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {copy.minuteUnitShort}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </FxCol>
    </MobileV2BottomSheet>
  );
}
