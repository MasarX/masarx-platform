// Mobile V2 SwitchLang sheet — port of design source flow-extras.jsx
// SheetSwitchLang. App-wide language switcher. Languages list comes from
// policy (`mobile_locale_policy`); current selection is resolver state.

import * as React from "react";
import { Pressable, Text, View } from "react-native";

import { FxChip, FxCol } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { useMobileV2Strings } from "./mobile-v2-theme-context";
import { formatFieldOpsMessage } from "./i18n";
import type { FieldOpsStrings } from "./i18n";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

export type MobileV2LangDir = "ltr" | "rtl";

export interface MobileV2LangOption {
  readonly id: string;
  /** English/canonical label, e.g. "Arabic". */
  readonly label: string;
  /** Native rendering label, e.g. "العربية". */
  readonly nativeLabel: string;
  readonly dir: MobileV2LangDir;
}

export interface MobileV2SwitchLangSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly currentLangId: string;
  readonly languages: ReadonlyArray<MobileV2LangOption>;
  readonly onSelect: (id: string) => void;
}

// #1530 Design ruling: each option shows the language's own name from the
// catalogs; the policy's native label covers a language they do not name.
function languageName(strings: FieldOpsStrings, l: MobileV2LangOption): string {
  const base = l.id.split("-")[0];
  return base === "en" ? strings.more.locale_en : base === "ar" ? strings.more.locale_ar : l.nativeLabel;
}

export function MobileV2SwitchLangSheet(
  props: MobileV2SwitchLangSheetProps,
): React.ReactElement {
  const { theme } = props;
  const strings = useMobileV2Strings();
  const copy = strings.sheets.switchLang;
  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      subtitle={copy.subtitle}
    >
      <FxCol gap={MOBILE_V2_SPACING.md} style={{ paddingVertical: MOBILE_V2_SPACING.lg }}>
        {props.languages.map((l) => {
          const on = props.currentLangId === l.id;
          const name = languageName(strings, l);
          return (
            <Pressable
              key={l.id}
              onPress={() => props.onSelect(l.id)}
              accessibilityRole="button"
              accessibilityLabel={formatFieldOpsMessage(strings.localeCode, copy.selectA11y, { language: name })}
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
              <FxIcon name="globe" size={18} color={on ? theme.accent : theme.muted} />
              <View
                style={{
                  flex: 1,
                  minWidth: 0,
                  alignItems: l.dir === "rtl" ? "flex-end" : "flex-start",
                }}
              >
                <Text
                  style={{
                    fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection: l.dir,
                  }}
                >
                  {name}
                </Text>
              </View>
              {on ? (
                <FxChip theme={theme} tone="accent" dense>
                  {strings.trips.current}
                </FxChip>
              ) : null}
            </Pressable>
          );
        })}
      </FxCol>
    </MobileV2BottomSheet>
  );
}
