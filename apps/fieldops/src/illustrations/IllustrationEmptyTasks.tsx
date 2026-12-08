import * as React from "react";
import { Text, View } from "react-native";

import { getStrings, resolveLocaleCode } from "../i18n";
import { useTheme } from "../mobile-theme-context";
import { useOptionalMobileV2Theme } from "../mobile-v2-theme-context";

export type IllustrationEmptyTasksProps = {
  /** Pixel size of the square illustration. Defaults to 160. */
  size?: number;
  /** Optional testID override. Defaults to `empty-tasks-illustration`. */
  testID?: string;
  /** Optional display locale override; falls back to theme context or English. */
  locale?: string;
};

const DEFAULT_SIZE = 160;
const DEFAULT_TEST_ID = "empty-tasks-illustration";

export function IllustrationEmptyTasks(
  props: IllustrationEmptyTasksProps = {},
): React.JSX.Element {
  const { size = DEFAULT_SIZE, testID = DEFAULT_TEST_ID, locale } = props;
  const { tokens } = useTheme();
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = locale ?? themeCtx?.locale ?? "en";
  const accessibilityLabel = getStrings(resolveLocaleCode(displayLocale)).illustrations.emptyTasks;

  // Concentric ring layout — the outer halo establishes the soft tone area
  // and the inner ring carries the accent glyph. Sizes derive from `size`
  // (no hardcoded pixel constants) so callers can scale the illustration to
  // fit any container without modifying the component.
  const outerSize = size;
  const innerSize = Math.round(size * 0.62);
  const accentFontSize = Math.round(size * 0.42);

  return (
    <View
      testID={testID}
      accessible={true}
      accessibilityRole="image"
      accessibilityLabel={accessibilityLabel}
      style={{
        width: outerSize,
        height: outerSize,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: tokens.color.infoSoft,
        borderRadius: outerSize / 2,
        padding: tokens.spacing.sm,
      }}
    >
      <View
        testID={`${testID}-inner`}
        style={{
          width: innerSize,
          height: innerSize,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: innerSize / 2,
          borderWidth: 1,
          borderColor: tokens.color.borderMuted,
          backgroundColor: tokens.color.infoSoft,
        }}
      >
        <Text
          testID={`${testID}-accent`}
          style={{
            color: tokens.color.info,
            fontSize: accentFontSize,
            lineHeight: accentFontSize,
            fontWeight: "700",
            textAlign: "center",
          }}
        >
          {"·"}
        </Text>
      </View>
    </View>
  );
}
