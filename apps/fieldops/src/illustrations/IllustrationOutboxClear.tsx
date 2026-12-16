import * as React from "react";
import { Text, View } from "react-native";

import { getStrings, resolveLocaleCode } from "../i18n";
import { useTheme } from "../mobile-theme-context";
import { useOptionalMobileV2Theme } from "../mobile-v2-theme-context";

export type IllustrationOutboxClearProps = {
  /** Pixel size of the square illustration. Defaults to 160. */
  size?: number;
  /** Optional testID override. Defaults to `outbox-clear-illustration`. */
  testID?: string;
  /** Optional display locale override; falls back to theme context or English. */
  locale?: string;
};

const DEFAULT_SIZE = 160;
const DEFAULT_TEST_ID = "outbox-clear-illustration";

export function IllustrationOutboxClear(
  props: IllustrationOutboxClearProps = {},
): React.JSX.Element {
  const { size = DEFAULT_SIZE, testID = DEFAULT_TEST_ID, locale } = props;
  const { tokens } = useTheme();
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = locale ?? themeCtx?.locale ?? "en";
  const accessibilityLabel = getStrings(resolveLocaleCode(displayLocale)).illustrations.outboxClear;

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
        backgroundColor: tokens.color.successSoft,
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
          backgroundColor: tokens.color.successSoft,
        }}
      >
        <Text
          testID={`${testID}-accent`}
          style={{
            color: tokens.color.success,
            fontSize: accentFontSize,
            lineHeight: accentFontSize,
            fontWeight: "700",
            textAlign: "center",
          }}
        >
          {"\u2713"}
        </Text>
      </View>
    </View>
  );
}
