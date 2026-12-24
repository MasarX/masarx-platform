// The theme and spacing pills shown on More and Settings, so both offer the same choices.

import * as React from "react";
import { Pressable, Text as NativeText } from "react-native";

import { getStrings, resolveLocaleCode } from "./i18n";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import type { MobileV2DensityMode } from "./mobile-v2-display-prefs";
import { FxCol, FxRow } from "./mobile-v2-primitives";
import { createFieldOpsText } from "./mobile-v2-text";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
  type MobileV2ThemeKey,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

const DENSITIES: ReadonlyArray<MobileV2DensityMode> = ["comfy", "compact"];

export interface MobileV2DisplayChoicesProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly activeThemeKey: MobileV2ThemeKey;
  readonly availableThemeKeys: ReadonlyArray<MobileV2ThemeKey>;
  readonly onSelectTheme: (key: MobileV2ThemeKey) => void;
  readonly density?: MobileV2DensityMode;
  readonly onSelectDensity?: (density: MobileV2DensityMode) => void;
}

function renderChoiceRow(props: {
  readonly theme: MobileV2Theme;
  readonly heading: string;
  readonly choices: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly accessibilityLabel: string;
    readonly testID: string;
    readonly selected: boolean;
    readonly onPress: () => void;
  }>;
}): React.ReactElement {
  const { theme } = props;
  return (
    <FxCol gap={MOBILE_V2_SPACING.xs}>
      <Text
        style={{
          fontSize: 11,
          color: theme.muted,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
          letterSpacing: 0.4,
          textTransform: "uppercase",
          fontFamily: MOBILE_V2_FONT_SANS,
        }}
      >
        {props.heading}
      </Text>
      <FxRow gap={MOBILE_V2_SPACING.sm} wrap>
        {props.choices.map((choice) => (
          <Pressable
            key={choice.key}
            testID={choice.testID}
            onPress={choice.onPress}
            accessibilityRole="button"
            accessibilityLabel={choice.accessibilityLabel}
            accessibilityState={{ selected: choice.selected }}
            style={{
              backgroundColor: choice.selected ? theme.accentSoft : theme.surfaceAlt,
              borderColor: choice.selected ? theme.accent : theme.border,
              borderWidth: 1,
              borderRadius: 999,
              minHeight: MIN_TOUCH_TARGET_PX,
              justifyContent: "center",
              paddingHorizontal: 14,
            }}
          >
            <Text
              style={{
                fontSize: 12,
                color: choice.selected ? theme.accent : theme.ink,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                fontFamily: MOBILE_V2_FONT_SANS,
                textTransform: "capitalize",
              }}
            >
              {choice.label}
            </Text>
          </Pressable>
        ))}
      </FxRow>
    </FxCol>
  );
}

/** A plain render function: no state of its own, so the pills stay part of the calling screen. */
export function renderMobileV2DisplayChoices(props: MobileV2DisplayChoicesProps): React.ReactElement {
  const t = getStrings(resolveLocaleCode(props.locale)).more;
  const { onSelectDensity } = props;
  return (
    <FxCol gap={MOBILE_V2_SPACING.md}>
      {renderChoiceRow({
        theme: props.theme,
        heading: t.theme,
        choices: props.availableThemeKeys.map((key) => ({
          key,
          label: t.themeNames[key],
          accessibilityLabel: t.themeA11y.replace("{theme}", () => t.themeNames[key]),
          testID: `mobile-v2-theme-option-${key}`,
          selected: props.activeThemeKey === key,
          onPress: () => props.onSelectTheme(key),
        })),
      })}
      {onSelectDensity !== undefined ? (
        renderChoiceRow({
          theme: props.theme,
          heading: t.density,
          choices: DENSITIES.map((key) => ({
            key,
            label: t.densityNames[key],
            accessibilityLabel: t.densityA11y.replace("{density}", () => t.densityNames[key]),
            testID: `mobile-v2-density-option-${key}`,
            selected: props.density === key,
            onPress: () => onSelectDensity(key),
          })),
        })
      ) : null}
    </FxCol>
  );
}
