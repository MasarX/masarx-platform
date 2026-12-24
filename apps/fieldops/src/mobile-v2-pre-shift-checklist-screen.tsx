// Mobile V2 Pre-shift Checklist screen — pixel-faithful port of design
// source flow-auth.jsx ScrChecklist. The checks come from the pre-shift
// policy, and the gate records the ones ticked here.
//
// Stateless: parent owns the list and the checked-set.

import * as React from "react";
import {
  Pressable,
  ScrollView,
  Text as NativeText,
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
  selectFieldOpsPluralForm,
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxButton, FxCol } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2ChecklistItem {
  readonly id: string;
  readonly label: string;
  readonly sub: string;
}

export interface MobileV2PreShiftChecklistScreenProps {
  readonly theme: MobileV2Theme;
  readonly items: ReadonlyArray<MobileV2ChecklistItem>;
  readonly checkedIds: ReadonlyArray<string>;
  readonly locale?: string;
  readonly onToggle: (id: string) => void;
  /** Leaves the list once every check is ticked. */
  readonly onConfirm: () => void;
  readonly onReportProblem?: () => void;
  readonly onBack?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2PreShiftChecklistScreen(
  props: MobileV2PreShiftChecklistScreenProps,
): React.ReactElement {
  const { theme, items, checkedIds } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).checklistScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const checkedSet = React.useMemo(() => new Set(checkedIds), [checkedIds]);
  const allChecked = items.length > 0 && items.every((i) => checkedSet.has(i.id));
  const left = items.filter((i) => !checkedSet.has(i.id)).length;
  const ctaLabel = allChecked
    ? copy.doneCta
    : formatFieldOpsTemplate(
        selectFieldOpsPluralForm(copy, "checksLeft", displayLocale, left),
        { count: formatMobileV2Number(left, displayLocale) },
        displayLocale,
      );

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      {/* App bar is rendered by the gallery / host ScreenShell via FxAppBar
          (title "Vehicle and safety", sub "3 of 5 checked"). */}
      <ScrollView
        contentContainerStyle={{ paddingBottom: 140 }}
        keyboardShouldPersistTaps="handled"
      >
        {/* Rows with hairline dividers via background color trick */}
        <View style={{ backgroundColor: theme.border, rowGap: 1 }}>
          {items.map((i) => {
            const on = checkedSet.has(i.id);
            return (
              <Pressable
                key={i.id}
                onPress={() => props.onToggle(i.id)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                aria-checked={on}
                accessibilityLabel={i.sub === "" ? i.label : formatFieldOpsTemplate(
                  copy.itemA11y,
                  { label: i.label, sub: i.sub },
                  displayLocale,
                )}
                style={{
                  backgroundColor: theme.surface,
                  paddingHorizontal: 16,
                  paddingVertical: 14,
                  flexDirection: "row",
                  gap: 12,
                  alignItems: "center",
                }}
              >
                <View
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: 8,
                    backgroundColor: on ? theme.success : theme.surfaceAlt,
                    borderColor: on ? "transparent" : theme.border,
                    borderWidth: 1,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {on ? <FxIcon name="check" size={16} color="#FFFFFF" stroke={2.5} /> : null}
                </View>
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                    }}
                  >
                    {i.label}
                  </Text>
                  {i.sub === "" ? null : (
                  <Text
                    style={{
                      fontSize: 11.5,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                    }}
                  >
                    {i.sub}
                  </Text>
                  )}
                </FxCol>
              </Pressable>
            );
          })}
        </View>

        {props.onReportProblem !== undefined ? (
          <View style={{ padding: 16 }}>
            <FxButton theme={theme} variant="ghost" full icon="alert" onPress={props.onReportProblem}>
              {copy.reportProblem}
            </FxButton>
          </View>
        ) : null}
      </ScrollView>

      <View
        style={{
          paddingHorizontal: 16,
          paddingTop: MOBILE_V2_SPACING["2xl"],
          paddingBottom: MOBILE_V2_SPACING["3xl"],
          borderTopColor: theme.border,
          borderTopWidth: 1,
          backgroundColor: theme.surface,
        }}
      >
        <FxButton
          theme={theme}
          variant={allChecked ? "success" : "soft"}
          full
          size="lg"
          icon={allChecked ? "check" : "alert"}
          disabled={!allChecked}
          onPress={() => allChecked && props.onConfirm()}
          accessibilityLabel={ctaLabel}
        >
          {ctaLabel}
        </FxButton>
      </View>
    </View>
  );
}
