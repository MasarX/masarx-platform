// Mobile V2 Pre-shift Checklist screen — pixel-faithful port of design
// source flow-auth.jsx ScrChecklist. The checks come from the pre-shift
// policy, and the gate records the ones ticked here.
//
// Stateless: parent owns the list and the checked-set.

import * as React from "react";
import { ScrollView, View, type StyleProp, type ViewStyle } from "react-native";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { AK_SCREEN, AkCheckRow, AkFooter, AkGroup } from "./mobile-v2-account-kit";
import { FxButton } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";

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
      <ScrollView contentContainerStyle={AK_SCREEN} keyboardShouldPersistTaps="handled">
        <AkGroup theme={theme}>
          {items.map((i) => (
            <AkCheckRow
              key={i.id}
              theme={theme}
              dir={writingDirection}
              title={i.label}
              sub={i.sub}
              checked={checkedSet.has(i.id)}
              onPress={() => props.onToggle(i.id)}
              accessibilityLabel={i.sub === "" ? i.label : formatFieldOpsTemplate(
                copy.itemA11y,
                { label: i.label, sub: i.sub },
                displayLocale,
              )}
            />
          ))}
        </AkGroup>
        {props.onReportProblem !== undefined ? (
          <FxButton theme={theme} variant="ghost" full icon="wrench" onPress={props.onReportProblem}>
            {copy.reportProblem}
          </FxButton>
        ) : null}
      </ScrollView>

      <AkFooter theme={theme}>
        <FxButton
          theme={theme}
          variant={allChecked ? "primary" : "soft"}
          full
          size="lg"
          icon={allChecked ? "check" : undefined}
          disabled={!allChecked}
          onPress={() => allChecked && props.onConfirm()}
          accessibilityLabel={ctaLabel}
        >
          {ctaLabel}
        </FxButton>
      </AkFooter>
    </View>
  );
}
