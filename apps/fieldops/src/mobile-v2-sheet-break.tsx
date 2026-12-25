// Break sheet: pick a policy length and start, or watch and end the running
// break. mobile_break_policy supplies every length and limit; the server owns
// the break itself (see mobile-v2-driver-comms.ts).

import * as React from "react";
import { Pressable, Text as NativeText, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  createFieldOpsTimeFormatter,
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { StatusText } from "./mobile-status-announcement";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { AkGroup, AkNote, AkRow, akText } from "./mobile-v2-account-kit";
import { FxButton, FxCol, FxLtrText } from "./mobile-v2-primitives";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import type { MobileV2BreakState } from "./mobile-v2-driver-comms";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

const LOW_TIME_MS = 5 * 60_000;

export interface MobileV2BreakSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  /** Undefined until the server's break has been read. */
  readonly state: MobileV2BreakState | undefined;
  /** Phone clock; `state.clockOffsetMs` corrects it to the server's. */
  readonly nowMs: number;
  readonly locale: string;
  readonly timeZone: string | null;
  readonly online: boolean;
  /** A start or end is on its way to the server. */
  readonly busy: boolean;
  readonly errorMessage: string | null;
  readonly onStart: (minutes: number) => void;
  readonly onEnd: () => void;
  readonly onRetry: () => void;
}

/** Time left in the running break; negative once it has run over. */
export function mobileV2BreakLeftMs(state: MobileV2BreakState, nowMs: number): number {
  if (state.running === null) return 0;
  return state.running.startedAtMs + state.running.durationMin * 60_000 - (nowMs + state.clockOffsetMs);
}

/** A length of time as m:ss, or h:mm:ss from one hour. */
export function formatMobileV2BreakClock(ms: number, locale: string): string {
  const seconds = Math.ceil(Math.abs(ms) / 1000);
  const two = (n: number): string => formatMobileV2Number(n, locale, { minimumIntegerDigits: 2 });
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours > 0
    ? `${formatMobileV2Number(hours, locale)}:${two(minutes)}:${two(seconds % 60)}`
    : `${formatMobileV2Number(minutes, locale)}:${two(seconds % 60)}`;
}

function formatDuration(minutes: number, locale: string, copy: FieldOpsStrings["breakSheet"]): string {
  return formatFieldOpsTemplate(
    selectFieldOpsPluralForm(copy, "durationMin", locale, minutes),
    { minutes: formatMobileV2Number(minutes, locale) },
    locale,
  );
}

export function MobileV2BreakSheet(props: MobileV2BreakSheetProps): React.ReactElement {
  const { theme, state, locale } = props;
  const copy = getStrings(resolveLocaleCode(locale)).breakSheet;
  const writingDirection = resolveDirectionForLocale(resolveLocaleCode(locale));
  const [picked, setPicked] = React.useState<number | null>(null);
  const running = state?.running ?? null;
  const formatTime = (ms: number): string =>
    createFieldOpsTimeFormatter(locale, props.timeZone).format(new Date(ms));
  const notice = !props.online ? copy.needsConnection : props.errorMessage;
  const captionStyle = akText(theme, writingDirection).sub;

  let title = copy.idleTitle;
  let subtitle: string | undefined;
  let primary: React.ReactElement | undefined;
  let body: React.ReactNode;

  if (state === undefined) {
    primary = props.online && props.errorMessage !== null ? (
      <FxButton theme={theme} variant="primary" full size="lg" onPress={props.onRetry}>
        {getStrings(resolveLocaleCode(locale)).liveReads.retry}
      </FxButton>
    ) : undefined;
    body = notice === null ? <Text style={captionStyle}>{copy.loading}</Text> : null;
  } else if (running !== null) {
    const leftMs = mobileV2BreakLeftMs(state, props.nowMs);
    title = copy.ongoingTitle;
    subtitle = formatFieldOpsTemplate(copy.ongoingSubtitle, { time: formatTime(running.startedAtMs) }, locale);
    primary = (
      <FxButton
        theme={theme}
        variant="primary"
        full
        size="lg"
        icon="play"
        disabled={!props.online || props.busy}
        onPress={props.onEnd}
      >
        {copy.endBreakCta}
      </FxButton>
    );
    body = (
      <FxCol gap={MOBILE_V2_SPACING.lg} style={{ alignItems: "center" }}>
        <FxLtrText
          testID="mobile-v2-break-clock"
          style={{
            fontSize: MOBILE_V2_TYPE_SIZES.metricDisplay,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
            fontFamily: MOBILE_V2_FONT_MONO,
            color: leftMs <= LOW_TIME_MS ? theme.warning : theme.success,
            letterSpacing: -1,
          }}
        >
          {formatMobileV2BreakClock(leftMs, locale)}
        </FxLtrText>
        <Text style={captionStyle}>
          {formatFieldOpsTemplate(
            leftMs < 0 ? copy.timeOverCaption : copy.timeLeftCaption,
            { duration: formatDuration(running.durationMin, locale, copy) },
            locale,
          )}
        </Text>
      </FxCol>
    );
  } else {
    const minutes = picked !== null && state.durationOptionsMin.includes(picked) ? picked : state.defaultDurationMin;
    const workHours = Math.round(state.mandatoryAfterMin / 6) / 10;
    const hours = formatFieldOpsTemplate(
      selectFieldOpsPluralForm(copy, "workHours", locale, workHours),
      { hours: formatMobileV2Number(workHours, locale) },
      locale,
    );
    subtitle = props.nowMs + state.clockOffsetMs >= state.dueAtMs
      ? formatFieldOpsTemplate(copy.dueNow, { hours }, locale)
      : formatFieldOpsTemplate(copy.dueAt, { time: formatTime(state.dueAtMs), hours }, locale);
    primary = (
      <FxButton
        theme={theme}
        variant="primary"
        full
        size="lg"
        icon="pause"
        disabled={!props.online || props.busy}
        onPress={() => props.onStart(minutes)}
        accessibilityLabel={formatFieldOpsTemplate(
          selectFieldOpsPluralForm(copy, "startBreakA11y", locale, minutes),
          { minutes: formatMobileV2Number(minutes, locale) },
          locale,
        )}
      >
        {formatFieldOpsTemplate(copy.startBreakCta, { duration: formatDuration(minutes, locale, copy) }, locale)}
      </FxButton>
    );
    body = (
      <View style={{ flexDirection: "row", columnGap: 8 }}>
        {state.durationOptionsMin.map((option) => {
          const label = formatMobileV2Number(option, locale);
          const on = option === minutes;
          return (
            <Pressable
              key={option}
              onPress={() => setPicked(option)}
              accessibilityRole="button"
              accessibilityLabel={formatFieldOpsTemplate(
                selectFieldOpsPluralForm(copy, "durationOptionA11y", locale, option),
                { minutes: label },
                locale,
              )}
              accessibilityState={{ selected: on }}
              style={{
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                minHeight: 84,
                backgroundColor: on ? theme.accent : theme.surfaceAlt,
                borderColor: on ? theme.accent : theme.borderStrong,
                borderWidth: 1,
                borderRadius: MOBILE_V2_RADII.button,
              }}
            >
              <Text
                style={{
                  fontSize: 26,
                  lineHeight: 32,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  color: on ? theme.accentInk : theme.ink,
                }}
              >
                {label}
              </Text>
              <Text style={{ ...captionStyle, textAlign: "center", color: on ? theme.accentInk : theme.muted }}>{copy.minuteUnitShort}</Text>
            </Pressable>
          );
        })}
      </View>
    );
  }

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={title}
      subtitle={subtitle}
      primary={primary}
    >
      <FxCol
        gap={12}
        style={{ paddingTop: MOBILE_V2_SPACING.lg, paddingBottom: MOBILE_V2_SPACING.sm }}
      >
        {body}
        {notice !== null ? (
          <StatusText politeness="polite" style={{ ...captionStyle, color: theme.warning, textAlign: "auto" }}>
            {notice}
          </StatusText>
        ) : null}
        {state !== undefined ? (
          <AkNote theme={theme} dir={writingDirection} icon="clock">{copy.dispatchSeesInfo}</AkNote>
        ) : null}
      </FxCol>
    </MobileV2BottomSheet>
  );
}

/** The Today and More row that opens the sheet; shows the running timer. */
export function MobileV2BreakEntry(props: {
  readonly theme: MobileV2Theme;
  readonly state: MobileV2BreakState | undefined;
  readonly nowMs: number;
  readonly locale: string;
  readonly timeZone: string | null;
  readonly onPress: () => void;
}): React.ReactElement {
  const { theme, state, locale } = props;
  const copy = getStrings(resolveLocaleCode(locale)).breakSheet;
  const running = state !== undefined && state.running !== null;
  const leftMs = state === undefined ? 0 : mobileV2BreakLeftMs(state, props.nowMs);
  const due = state !== undefined && !running && props.nowMs + state.clockOffsetMs >= state.dueAtMs;
  const tone = running && leftMs > LOW_TIME_MS ? "success" : running || due ? "warning" : "neutral";
  let detail: string | null = null;
  if (state !== undefined && running) {
    detail = formatFieldOpsTemplate(
      leftMs < 0 ? copy.entryOver : copy.entryLeft,
      { time: formatMobileV2BreakClock(leftMs, locale) },
      locale,
    );
  } else if (state !== undefined) {
    detail = due
      ? copy.entryDueNow
      : formatFieldOpsTemplate(
          copy.entryDueAt,
          { time: createFieldOpsTimeFormatter(locale, props.timeZone).format(new Date(state.dueAtMs)) },
          locale,
        );
  }
  return (
    <AkGroup theme={theme}>
      <AkRow
        theme={theme}
        dir={resolveDirectionForLocale(resolveLocaleCode(locale))}
        icon={running ? "pause" : "clock"}
        tone={tone}
        title={running ? copy.ongoingTitle : copy.idleTitle}
        sub={detail ?? undefined}
        onPress={props.onPress}
        testID="mobile-v2-break-entry"
      />
    </AkGroup>
  );
}
