// Shown when an opened trip or pickup is no longer in the driver's list, so
// the screen never falls back to somebody else's or another record.

import * as React from "react";
import { Text as NativeText, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { FxButton, FxCard, FxCol } from "./mobile-v2-primitives";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export function MobileV2MissingRecordView(props: {
  readonly theme: MobileV2Theme;
  readonly message: string;
  readonly backLabel: string;
  readonly onBack: () => void;
}): React.ReactElement {
  const { theme } = props;
  return (
    <View style={{ flex: 1, backgroundColor: theme.bg, padding: MOBILE_V2_SPACING["4xl"] }}>
      <FxCard theme={theme} padding={20}>
        <FxCol gap={MOBILE_V2_SPACING["2xl"]}>
          <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong, color: theme.ink, fontFamily: MOBILE_V2_FONT_SANS }}>
            {props.message}
          </Text>
          <FxButton theme={theme} variant="soft" size="lg" full onPress={props.onBack} accessibilityLabel={props.backLabel}>
            {props.backLabel}
          </FxButton>
        </FxCol>
      </FxCard>
    </View>
  );
}
