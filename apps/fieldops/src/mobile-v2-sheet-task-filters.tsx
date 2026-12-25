// Mobile V2 Filters sheet for Tasks and Route: choice pills per field, then the
// on/off filters in one card. Choices apply live; the button closes the sheet.

import * as React from "react";
import { Pressable, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
} from "./i18n";
import { FxButton, FxChipButton, FxListCard, FxListRow, FxRow, FxSectionHead, FxSwitchTrack } from "./mobile-v2-primitives";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

const BOOL_FIELD_LOOK: Readonly<Record<string, { readonly icon: MobileV2IconName; readonly tone: FxChipTone }>> = {
  cod: { icon: "cash", tone: "accent" },
  fragile: { icon: "package", tone: "info" },
  reattempt: { icon: "refresh", tone: "warning" },
};

export interface MobileV2FilterEnumOption {
  readonly value: string;
  readonly label: string;
}

export interface MobileV2FilterFieldSpec {
  readonly key: string;
  readonly label: string;
  readonly kind: "enum" | "bool";
  /** Enum option list. For dynamic fields the host supplies the resolved list. */
  readonly options?: ReadonlyArray<MobileV2FilterEnumOption>;
}

/** Per-key filter selection — enum keys hold a value array, bool keys hold true. */
export type MobileV2FilterState = Readonly<
  Record<string, ReadonlyArray<string> | boolean | undefined>
>;

export interface MobileV2TaskFiltersSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly title?: string;
  readonly fields: ReadonlyArray<MobileV2FilterFieldSpec>;
  readonly filters: MobileV2FilterState;
  readonly activeCount: number;
  /** What the filters leave, such as "4 tasks"; named in the subtitle and the button. */
  readonly resultLabel?: string;
  readonly onChange: (next: MobileV2FilterState) => void;
  /** Apply CTA — host closes the sheet (the filter state is already live). */
  readonly onApply: () => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2TaskFiltersSheet(
  props: MobileV2TaskFiltersSheetProps,
): React.ReactElement {
  const { theme, filters } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).taskFiltersSheet;
  const activeCountLabel = formatMobileV2Number(props.activeCount, displayLocale);

  const activeSubtitle = formatFieldOpsTemplate(
    selectFieldOpsPluralForm(copy, "activeSubtitle", displayLocale, props.activeCount),
    { count: activeCountLabel },
    displayLocale,
  );

  const toggleEnum = (key: string, value: string): void => {
    const cur = filters[key];
    const arr = Array.isArray(cur) ? cur : [];
    const next = arr.includes(value)
      ? arr.filter((x) => x !== value)
      : [...arr, value];
    props.onChange({
      ...filters,
      [key]: next.length > 0 ? Object.freeze(next) : undefined,
    });
  };

  const toggleBool = (key: string): void => {
    props.onChange({
      ...filters,
      [key]: filters[key] === true ? undefined : true,
    });
  };

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={props.title ?? copy.defaultTitle}
      subtitle={props.resultLabel === undefined
        ? activeSubtitle
        : props.activeCount === 0
        ? props.resultLabel
        : copy.subtitleWithResult.replace("{active}", () => activeSubtitle).replace("{result}", () => props.resultLabel ?? "")}
      style={props.style}
      secondary={
        <FxButton
          theme={theme}
          variant="soft"
          size="lg"
          full
          onPress={() => props.onChange({})}
          accessibilityLabel={copy.clearAllA11y}
        >
          {copy.clearCta}
        </FxButton>
      }
      primary={
        <FxButton
          theme={theme}
          variant="primary"
          size="lg"
          full
          icon="check"
          onPress={props.onApply}
          accessibilityLabel={copy.applyA11y}
        >
          {props.resultLabel === undefined ? copy.applyCta : copy.showCta.replace("{result}", () => props.resultLabel ?? "")}
        </FxButton>
      }
    >
      <View style={{ rowGap: MOBILE_V2_SPACING["4xl"] }}>
        {props.fields.filter((field) => field.kind === "enum").map((field) => (
          <View key={field.key} style={{ rowGap: MOBILE_V2_SPACING.lg }}>
            <FxSectionHead theme={theme} label={field.label} style={{ paddingVertical: 0 }} />
            <FxRow gap={MOBILE_V2_SPACING.lg} wrap>
              {(field.options ?? []).map((o) => {
                const cur = filters[field.key];
                return (
                  <FxChipButton
                    key={o.value}
                    theme={theme}
                    label={o.label}
                    active={Array.isArray(cur) && cur.includes(o.value)}
                    selectable
                    onPress={() => toggleEnum(field.key, o.value)}
                    accessibilityLabel={formatFieldOpsTemplate(copy.optionA11y, { field: field.label, option: o.label }, displayLocale)}
                  />
                );
              })}
              {(field.options ?? []).length === 0 ? (
                <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
                  {copy.noOptions}
                </Text>
              ) : null}
            </FxRow>
          </View>
        ))}
        {props.fields.some((field) => field.kind === "bool") ? (
          <FxListCard theme={theme}>
            {props.fields.filter((field) => field.kind === "bool").map((field) => {
              const on = filters[field.key] === true;
              const look = BOOL_FIELD_LOOK[field.key];
              return (
                <Pressable
                  key={field.key}
                  onPress={() => toggleBool(field.key)}
                  accessibilityRole="switch"
                  accessibilityLabel={field.label}
                  accessibilityState={{ checked: on }}
                >
                  <FxListRow
                    theme={theme}
                    icon={look?.icon ?? "filter"}
                    tone={look?.tone}
                    title={field.label}
                    right={<FxSwitchTrack theme={theme} on={on} />}
                  />
                </Pressable>
              );
            })}
          </FxListCard>
        ) : null}
      </View>
    </MobileV2BottomSheet>
  );
}
