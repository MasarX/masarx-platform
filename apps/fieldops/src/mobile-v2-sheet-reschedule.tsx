// Mobile V2 Reschedule sheet — pixel-faithful port of design source
// flow-extras.jsx SheetReschedule. Move a stop to another delivery
// window. Suggested windows come from policy
// (`mobile_reschedule_suggest_v1`) with a fit indicator: "good" means
// customer was historically reachable, "ok" / "poor" are weaker matches.
// Note is free-text so dispatch / SMS template can include context.

import * as React from "react";
import {
  Pressable,
  Text as NativeText,
  TextInput,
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
  type FieldOpsStrings,
} from "./i18n";
import { StatusText } from "./mobile-status-announcement";
import type { MobileV2RescheduleReadback } from "./mobile-v2-reschedule-policy";
import { FxButton, FxChip, FxCol, FxLtrText } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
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

export type MobileV2RescheduleFit = "good" | "ok" | "poor";

export interface MobileV2RescheduleWindow {
  readonly id: string;
  readonly label: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly fit: MobileV2RescheduleFit;
  /**
   * When set, replaces the ISO range sub-line and the right-side fit chip
   * with an inline success-tone reason ("Recommended · ...") — matches
   * the design canvas s-sheet-reschedule artboard. When omitted, the
   * developer-facing ISO + fit chip render unchanged.
   */
  readonly recommendedReason?: string;
}

export interface MobileV2RescheduleSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly stopRef: string;
  readonly currentWindow: string;
  readonly suggestedWindows: ReadonlyArray<MobileV2RescheduleWindow>;
  readonly selectedWindowId: string | null;
  readonly noteText: string;
  readonly submitting?: boolean;
  readonly latestReschedule?: MobileV2RescheduleReadback | null;
  readonly readbackError?: string | null;
  readonly onSelectWindow: (id: string) => void;
  readonly onNoteChange: (next: string) => void;
  readonly onConfirm: () => void;
  /**
   * Overrides the auto-composed `<stopRef> · currently <currentWindow>`
   * subtitle. Used by the design-parity preview to render the customer
   * name only.
   */
  readonly subtitle?: string;
  /** When false, hides the optional note-to-customer field. Defaults true. */
  readonly showNote?: boolean;
  /**
   * When true, hides the developer-facing ISO range sub-line and the
   * right-side fit chip for windows without a `recommendedReason`. The
   * row reduces to just its human label, matching the design canvas
   * s-sheet-reschedule artboard. Defaults false.
   */
  readonly compact?: boolean;
  /**
   * Force the primary CTA into the "ready" visual state (primary
   * variant + "Confirm new window · notify customer" copy) regardless
   * of selection state. The design canvas s-sheet-reschedule artboard
   * shows the empty form alongside the ready-state CTA as an idealized
   * affordance preview, so the audit gallery preview opts in via
   * `forceReady={true}`. Production keeps state-driven readiness so
   * the CTA stays selection-gated.
   */
  readonly forceReady?: boolean;
  /** Optional display locale (defaults to theme context locale or "en"). */
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

function chipToneForFit(f: MobileV2RescheduleFit): FxChipTone {
  return f === "good" ? "success" : f === "ok" ? "info" : "warning";
}

function fitLabel(
  f: MobileV2RescheduleFit,
  copy: FieldOpsStrings["rescheduleSheet"],
): string {
  return copy.fit[f];
}

function rescheduleStateLabel(
  state: string,
  copy: FieldOpsStrings["rescheduleSheet"],
  displayLocale: string,
): string {
  const key = state.trim().toLowerCase();
  const states: Readonly<Record<string, string>> = copy.states;
  return Object.hasOwn(states, key) ? states[key]! : isolateFieldOpsValue(state, displayLocale);
}

export function MobileV2RescheduleSheet(
  props: MobileV2RescheduleSheetProps,
): React.ReactElement {
  const { theme } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).rescheduleSheet;
  const writingDirection = resolveDirectionForLocale(locale);
  const isRtl = writingDirection === "rtl";
  const computedReady = props.selectedWindowId !== null;
  const ready = props.forceReady === true ? true : computedReady;
  const showNote = props.showNote !== false;
  const compact = props.compact === true;
  const submitting = props.submitting === true;
  const subtitle =
    props.subtitle
    ?? formatFieldOpsTemplate(
      copy.defaultSubtitle,
      { stopRef: props.stopRef, currentWindow: props.currentWindow },
      displayLocale,
    );

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      subtitle={subtitle}
      style={props.style}
      primary={
        <FxButton
          theme={theme}
          variant={ready ? "primary" : "soft"}
          full
          size="lg"
          icon="clock"
          disabled={!ready || submitting}
          onPress={props.onConfirm}
          accessibilityLabel={copy.confirmWindowA11y}
        >
          {submitting
            ? copy.confirmingCta
            : ready
              ? copy.confirmWindowCta
              : copy.pickWindowCta}
        </FxButton>
      }
    >
      <FxCol gap={MOBILE_V2_SPACING.md} style={{ paddingVertical: MOBILE_V2_SPACING.lg }}>
        {props.latestReschedule !== null && props.latestReschedule !== undefined ? (
          <FxCol
            gap={MOBILE_V2_SPACING.sm}
            style={{
              backgroundColor: theme.successSoft,
              borderColor: theme.success,
              borderWidth: 1,
              borderRadius: MOBILE_V2_RADII.button,
              paddingVertical: MOBILE_V2_SPACING.xl,
              paddingHorizontal: MOBILE_V2_SPACING["2xl"],
            }}
          >
            <Text
              style={{
                color: theme.success,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontSize: MOBILE_V2_TYPE_SIZES.body,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                writingDirection,
              }}
            >
              {copy.confirmedHeading}
            </Text>
            <Text
              style={{
                color: theme.ink,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontSize: MOBILE_V2_TYPE_SIZES.caption,
                writingDirection,
              }}
            >
              {formatFieldOpsTemplate(
                copy.confirmedWindowSummary,
                {
                  window: props.latestReschedule.windowLabel,
                  state: rescheduleStateLabel(props.latestReschedule.state, copy, displayLocale),
                },
                displayLocale,
              )}
            </Text>
            <Text
              style={{
                color: theme.muted,
                fontFamily: MOBILE_V2_FONT_MONO,
                fontSize: MOBILE_V2_TYPE_SIZES.chip,
                writingDirection,
              }}
            >
              {copy.requestRecorded}
            </Text>
          </FxCol>
        ) : null}

        {props.readbackError !== null && props.readbackError !== undefined ? (
          <StatusText
            politeness="assertive"
            style={{
              color: theme.danger,
              fontFamily: MOBILE_V2_FONT_SANS,
              fontSize: MOBILE_V2_TYPE_SIZES.caption,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
              writingDirection,
            }}
          >
            {props.readbackError}
          </StatusText>
        ) : null}

        {props.suggestedWindows.length === 0 ? (
          <Text
            style={{
              color: theme.muted,
              fontFamily: MOBILE_V2_FONT_SANS,
              fontSize: MOBILE_V2_TYPE_SIZES.caption,
              writingDirection,
            }}
          >
            {copy.noWindowsAvailable}
          </Text>
        ) : null}

        {props.suggestedWindows.map((s) => {
          const on = props.selectedWindowId === s.id;
          return (
            <Pressable
              key={s.id}
              onPress={() => props.onSelectWindow(s.id)}
              accessibilityRole="button"
              accessibilityLabel={formatFieldOpsTemplate(
                copy.selectWindowA11y,
                { label: s.label },
                displayLocale,
              )}
              accessibilityState={{ selected: on }}
              style={{
                flexDirection: "row",
                alignItems: "center",
                columnGap: MOBILE_V2_SPACING["2xl"],
                paddingVertical: MOBILE_V2_SPACING["2xl"],
                paddingHorizontal: MOBILE_V2_SPACING["3xl"],
                backgroundColor: on ? theme.accentSoft : theme.surface,
                borderColor: on ? theme.accent : theme.border,
                borderWidth: 1,
                borderRadius: MOBILE_V2_RADII.button,
              }}
            >
              <FxIcon name="clock" size={18} color={on ? theme.accent : theme.muted} />
              <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  style={{
                    fontSize: MOBILE_V2_TYPE_SIZES.body,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {s.label}
                </Text>
                {s.recommendedReason !== undefined ? (
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 10.5,
                      color: theme.success,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      // Design canvas s-sheet-reschedule renders the
                      // recommended reason in regular weight.
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.regular,
                      writingDirection,
                    }}
                  >
                    {s.recommendedReason}
                  </Text>
                ) : compact ? null : (
                  <FxLtrText
                    style={{
                      fontSize: 10.5,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_MONO,
                    }}
                  >
                    {`${s.startIso} → ${s.endIso}`}
                  </FxLtrText>
                )}
              </FxCol>
              {s.recommendedReason === undefined && !compact ? (
                <FxChip theme={theme} tone={chipToneForFit(s.fit)} dense>
                  {fitLabel(s.fit, copy)}
                </FxChip>
              ) : null}
              {on ? <FxIcon name="check" size={18} color={theme.accent} /> : null}
            </Pressable>
          );
        })}

        {showNote ? (
          <FxCol gap={MOBILE_V2_SPACING.md}>
            <Text
              style={{
                fontSize: MOBILE_V2_TYPE_SIZES.label,
                color: theme.muted,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                letterSpacing: 0.4,
                textTransform: "uppercase",
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {copy.noteHeading}
            </Text>
            <TextInput
              value={props.noteText}
              onChangeText={props.onNoteChange}
              placeholder={copy.notePlaceholder}
              placeholderTextColor={theme.muted}
              accessibilityLabel={copy.noteHeading}
              multiline
              numberOfLines={3}
              style={{
                borderColor: theme.border,
                borderWidth: 1,
                borderRadius: MOBILE_V2_RADII.button,
                backgroundColor: theme.surface,
                color: theme.ink,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontSize: MOBILE_V2_TYPE_SIZES.body,
                padding: MOBILE_V2_SPACING["2xl"],
                minHeight: 72,
                textAlignVertical: "top",
                writingDirection,
                textAlign: isRtl ? "right" : "left",
              }}
            />
          </FxCol>
        ) : null}

      </FxCol>
    </MobileV2BottomSheet>
  );
}
