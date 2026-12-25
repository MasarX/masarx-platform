// The theme and spacing choices shown on More and Settings, so both offer the same ones.

import * as React from "react";
import { View } from "react-native";

import { getStrings, resolveLocaleCode } from "./i18n";
import { AkSegments } from "./mobile-v2-account-kit";
import type { MobileV2DensityMode } from "./mobile-v2-display-prefs";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import type { MobileV2Theme, MobileV2ThemeKey } from "./mobile-v2-themes";

const DENSITIES: ReadonlyArray<MobileV2DensityMode> = ["comfy", "compact"];
const THEME_ICONS: Readonly<Record<MobileV2ThemeKey, MobileV2IconName>> = { light: "sun", dark: "moon", hivis: "bolt" };

export interface MobileV2DisplayChoicesProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly activeThemeKey: MobileV2ThemeKey;
  readonly availableThemeKeys: ReadonlyArray<MobileV2ThemeKey>;
  readonly onSelectTheme: (key: MobileV2ThemeKey) => void;
  readonly density?: MobileV2DensityMode;
  readonly onSelectDensity?: (density: MobileV2DensityMode) => void;
}

/** A plain render function: no state of its own, so the choices stay part of the calling screen. */
export function renderMobileV2DisplayChoices(props: MobileV2DisplayChoicesProps): React.ReactElement {
  const t = getStrings(resolveLocaleCode(props.locale)).more;
  const { onSelectDensity } = props;
  return (
    <View style={{ rowGap: 10 }}>
      <AkSegments
        theme={props.theme}
        activeKey={props.activeThemeKey}
        onSelect={(key) => props.onSelectTheme(key as MobileV2ThemeKey)}
        segments={props.availableThemeKeys.map((key) => ({
          key,
          icon: THEME_ICONS[key],
          label: t.themeNames[key],
          accessibilityLabel: t.themeA11y.replace("{theme}", () => t.themeNames[key]),
          testID: `mobile-v2-theme-option-${key}`,
        }))}
      />
      {onSelectDensity !== undefined ? (
        <AkSegments
          theme={props.theme}
          activeKey={props.density}
          onSelect={(key) => onSelectDensity(key as MobileV2DensityMode)}
          segments={DENSITIES.map((key) => ({
            key,
            label: t.densityNames[key],
            accessibilityLabel: t.densityA11y.replace("{density}", () => t.densityNames[key]),
            testID: `mobile-v2-density-option-${key}`,
          }))}
        />
      ) : null}
    </View>
  );
}
