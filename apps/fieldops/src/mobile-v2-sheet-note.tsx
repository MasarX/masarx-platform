// Mobile V2 operator-note sheet — a small free-text capture sheet used
// by destructive flows that need a real operator note on the canonical
// write (e.g. hold-queue "destroy" → submit_fieldops_hold_decision_v1
// p_note). Title + prompt are caller-supplied; the confirm CTA is
// disabled until the note has content.
//
// Audit F13: the hold-destroy path previously sent a hardcoded preview
// sentinel note ("Destroyed via mobile-v2 preview"). This sheet captures
// the real operator note so the decision_log row carries genuine
// context.

import * as React from "react";
import { Text as NativeText, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "./i18n";
import { FxButton, FxCol } from "./mobile-v2-primitives";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2NoteSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly subtitle?: string;
  /** Field label above the input (e.g. "Why is this parcel being destroyed?"). */
  readonly prompt: string;
  readonly placeholder?: string;
  readonly value: string;
  readonly onChangeValue: (next: string) => void;
  /** Confirm CTA label (e.g. "Destroy parcel"). */
  readonly confirmLabel: string;
  /** When true, the confirm CTA renders in danger tone. */
  readonly destructive?: boolean;
  readonly pending?: boolean;
  readonly requiredMessage?: string;
  readonly errorMessage?: string;
  /** Fires only when the note is non-empty. */
  readonly onConfirm: () => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2NoteSheet(
  props: MobileV2NoteSheetProps,
): React.ReactElement {
  const { theme } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).noteSheet;
  const writingDirection = resolveDirectionForLocale(locale);
  const hasNote = props.value.trim().length > 0;
  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={props.title}
      subtitle={props.subtitle}
      style={props.style}
      primary={
        <FxButton
          theme={theme}
          variant={props.destructive === true ? "danger" : "primary"}
          full
          size="lg"
          icon="check"
          disabled={!hasNote || props.pending === true}
          onPress={() => {
            if (hasNote && props.pending !== true) props.onConfirm();
          }}
          accessibilityLabel={props.confirmLabel}
        >
          {props.confirmLabel}
        </FxButton>
      }
    >
      <FxCol gap={MOBILE_V2_SPACING.md} style={{ paddingVertical: MOBILE_V2_SPACING.lg }}>
        <Text
          style={{
            fontSize: MOBILE_V2_TYPE_SIZES.label,
            color: theme.muted,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
            letterSpacing: 0.6,
            textTransform: "uppercase",
            fontFamily: MOBILE_V2_FONT_SANS,
            writingDirection,
          }}
        >
          {props.prompt}
        </Text>
        <TextInput
          value={props.value}
          onChangeText={props.onChangeValue}
          editable={props.pending !== true}
          placeholder={props.placeholder ?? copy.placeholderFallback}
          placeholderTextColor={theme.muted}
          multiline
          numberOfLines={3}
          accessibilityLabel={props.prompt}
          style={{
            borderColor: theme.border,
            borderWidth: 1,
            borderRadius: MOBILE_V2_RADII.button,
            backgroundColor: theme.surface,
            color: theme.ink,
            fontFamily: MOBILE_V2_FONT_SANS,
            fontSize: MOBILE_V2_TYPE_SIZES.body,
            padding: MOBILE_V2_SPACING["2xl"],
            minHeight: 84,
            textAlignVertical: "top",
            writingDirection,
            textAlign: writingDirection === "rtl" ? "right" : "left",
          }}
        />
        {!hasNote || props.errorMessage ? (
          <View>
            <Text
              accessibilityLiveRegion={props.errorMessage ? "polite" : "none"}
              style={{
                fontSize: MOBILE_V2_TYPE_SIZES.caption,
                color: theme.muted,
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {props.errorMessage ?? props.requiredMessage ?? copy.requiredFallback}
            </Text>
          </View>
        ) : null}
      </FxCol>
    </MobileV2BottomSheet>
  );
}
