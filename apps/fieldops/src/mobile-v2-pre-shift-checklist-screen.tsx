// Mobile V2 Pre-shift Checklist screen — pixel-faithful port of design
// source flow-auth.jsx ScrChecklist. 2-min vehicle + safety check the
// driver works through before route start. Items are data-driven so
// per-tenant cadences can extend the list without UI changes.
//
// Stateless: parent owns the list, the checked-set, and the submit
// action. The CTA flips success ↔ soft based on completeness.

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
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxButton, FxCard, FxCol, FxRow } from "./mobile-v2-primitives";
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
  readonly onConfirm: () => void;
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
  const whyBodyText = formatFieldOpsTemplate(
    copy.whyBody,
    { percent: formatMobileV2Number(80, displayLocale) },
    displayLocale,
  );

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      {/* App bar is rendered by the gallery / host ScreenShell via FxAppBar
          (title "Pre-shift checklist", sub "2-min vehicle + safety check"). */}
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
                accessibilityLabel={formatFieldOpsTemplate(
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
                </FxCol>
              </Pressable>
            );
          })}
        </View>

        <View style={{ padding: 16 }}>
          <FxCard theme={theme} soft>
            <FxRow gap={10} align="flex-start">
              <FxIcon name="alert" size={18} color={theme.muted} />
              <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {copy.whyTitle}
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    lineHeight: 18,
                    writingDirection,
                  }}
                >
                  {whyBodyText}
                </Text>
              </FxCol>
            </FxRow>
          </FxCard>
        </View>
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
          accessibilityLabel={allChecked ? copy.confirmA11y : copy.incompleteA11y}
        >
          {allChecked ? copy.confirmCta : copy.incompleteCta}
        </FxButton>
      </View>
    </View>
  );
}
