// Mobile V2 Reassign sheet — pixel-faithful port of design source
// flow-extras.jsx SheetReassign. Hands a stop to another driver. Candidate
// list is policy/dispatch-resolved (`mobile_reassign_candidates_v1`); the
// sheet shows ETA delta, free capacity, and great-circle distance. A free-
// text reason field is required so dispatch can audit.

import * as React from "react";
import {
  Pressable,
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
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralCategory,
  type FieldOpsStrings,
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxAvatar, FxButton, FxChip, FxCol } from "./mobile-v2-primitives";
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

export interface MobileV2ReassignCandidate {
  readonly id: string;
  readonly name: string;
  /** Additional ETA the candidate adds vs current driver (minutes). */
  readonly etaMin: number;
  /** Capacity left on the candidate's route (stops). */
  readonly capacityLeft: number;
  /** Great-circle distance from candidate to the stop in km. */
  readonly distanceKm: number;
}

export interface MobileV2ReassignSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly stopRef: string;
  readonly candidates: ReadonlyArray<MobileV2ReassignCandidate>;
  readonly selectedDriverId: string | null;
  readonly reasonText: string;
  readonly onSelectDriver: (id: string) => void;
  readonly onReasonChange: (next: string) => void;
  readonly onConfirm: () => void;
  /**
   * Overrides the auto-composed `<stopRef> · pick a nearby driver`
   * subtitle. Used by the design-parity preview to lead with the
   * customer name.
   */
  readonly subtitle?: string;
  /** When false, hides the reason-for-reassignment field. Defaults true. */
  readonly showReason?: boolean;
  /** Optional display locale (defaults to theme context locale or "en"). */
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

function avatarInitials(name: string): string {
  return name
    .split(" ")
    .filter(Boolean)
    .map((x) => x[0] ?? "")
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

function formatCapacityLeft(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["reassignSheet"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  const template =
    category === "zero"
      ? copy.capacityZero
      : category === "one"
        ? copy.capacityOne
        : category === "two"
          ? copy.capacityTwo
          : category === "few"
            ? copy.capacityFew
            : category === "many"
              ? copy.capacityMany
              : copy.capacityOther;
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

export function MobileV2ReassignSheet(
  props: MobileV2ReassignSheetProps,
): React.ReactElement {
  const { theme, candidates } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).reassignSheet;
  const writingDirection = resolveDirectionForLocale(locale);
  const isRtl = writingDirection === "rtl";
  const showReason = props.showReason !== false;
  // When the reason field is hidden (design-parity flow), the CTA is gated
  // on driver selection alone — dispatch captures the reason post-handoff.
  const ready =
    props.selectedDriverId !== null &&
    (!showReason || props.reasonText.trim().length > 2);
  const subtitle =
    props.subtitle
    ?? formatFieldOpsTemplate(
      copy.defaultSubtitle,
      { stopRef: props.stopRef },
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
        // Design SheetReassign (flow-extras.jsx:505) keeps the CTA label
        // fixed at "Send request to dispatch" — only the variant flips
        // (soft → primary) once a driver is picked. The disabled gate is
        // an additive safeguard; it does not change the label.
        <FxButton
          theme={theme}
          variant={ready ? "primary" : "soft"}
          full
          size="lg"
          icon="user"
          disabled={!ready}
          onPress={props.onConfirm}
          accessibilityLabel={copy.submitA11y}
        >
          {copy.submitCta}
        </FxButton>
      }
    >
      <FxCol gap={MOBILE_V2_SPACING.md} style={{ paddingVertical: MOBILE_V2_SPACING.lg }}>
        {candidates.map((d) => {
          const on = props.selectedDriverId === d.id;
          const distanceLabel = formatMobileV2Number(d.distanceKm, displayLocale, {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1,
          });
          const capacityLabel = formatCapacityLeft(d.capacityLeft, displayLocale, copy);
          const etaLabel = formatMobileV2Number(d.etaMin, displayLocale);
          return (
            <Pressable
              key={d.id}
              onPress={() => props.onSelectDriver(d.id)}
              accessibilityRole="button"
              accessibilityLabel={formatFieldOpsTemplate(
                copy.selectDriverA11y,
                { name: d.name },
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
              <FxAvatar theme={theme} name={avatarInitials(d.name)} size={36} />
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
                  {d.name}
                </Text>
                <Text
                  style={{
                    fontSize: MOBILE_V2_TYPE_SIZES.label,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    writingDirection,
                  }}
                >
                  {formatFieldOpsTemplate(
                    copy.candidateMeta,
                    { id: d.id, distance: distanceLabel, capacity: capacityLabel },
                    displayLocale,
                  )}
                </Text>
              </FxCol>
              <FxChip theme={theme} dense tone="info">
                {formatFieldOpsTemplate(copy.etaChip, { minutes: etaLabel }, displayLocale)}
              </FxChip>
            </Pressable>
          );
        })}

        {showReason ? (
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
              {copy.reasonHeading}
            </Text>
            <TextInput
              value={props.reasonText}
              onChangeText={props.onReasonChange}
              placeholder={copy.reasonPlaceholder}
              placeholderTextColor={theme.muted}
              accessibilityLabel={copy.reasonHeading}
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

      {/* Dispatch-approval hint is rendered alongside the reason field
          (developer / full-flow view). The design canvas s-sheet-reassign
          artboard omits it; suppressed when the reason field is hidden. */}
      {showReason ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            columnGap: MOBILE_V2_SPACING.md,
            marginTop: MOBILE_V2_SPACING.md,
          }}
        >
          <FxIcon name="info" size={12} color={theme.muted} />
          <Text
            style={{
              fontSize: MOBILE_V2_TYPE_SIZES.label,
              color: theme.muted,
              fontFamily: MOBILE_V2_FONT_SANS,
              flex: 1,
              writingDirection,
            }}
          >
            {copy.dispatchApprovalHint}
          </Text>
        </View>
      ) : null}
    </MobileV2BottomSheet>
  );
}
