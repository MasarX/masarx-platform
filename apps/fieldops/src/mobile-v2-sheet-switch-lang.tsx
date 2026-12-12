// Mobile V2 SwitchLang sheet — pixel-faithful port of design source
// flow-extras.jsx SheetSwitchLang. App-wide language switcher with
// LTR/RTL preview. Languages list comes from policy
// (`mobile_locale_policy`); current selection is resolver state.

import * as React from "react";
import { Pressable, Text as NativeText, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveLocaleCode,
} from "./i18n";
import { FxChip, FxCol, FxLtrText } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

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
  readonly locale?: string;
}

export function MobileV2SwitchLangSheet(
  props: MobileV2SwitchLangSheetProps,
): React.ReactElement {
  const { theme } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).switchLangSheet;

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
          const languageNameStyle = {
            fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            color: theme.ink,
            fontFamily: MOBILE_V2_FONT_SANS,
            writingDirection: l.dir,
          } as const;
          return (
            <Pressable
              key={l.id}
              onPress={() => props.onSelect(l.id)}
              accessibilityRole="button"
              accessibilityLabel={formatFieldOpsTemplate(
                copy.selectLanguageA11y,
                { language: locale === "ar" ? l.nativeLabel : l.label },
                displayLocale,
              )}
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
                  flexDirection: "column",
                  rowGap: 2,
                  alignItems: l.dir === "rtl" ? "flex-end" : "flex-start",
                }}
              >
                {l.dir === "ltr" ? (
                  <FxLtrText style={languageNameStyle}>
                    {l.nativeLabel}
                  </FxLtrText>
                ) : (
                  <Text style={languageNameStyle}>
                    {l.nativeLabel}
                  </Text>
                )}
                {/* Caption mirrors design SSOT `flow-extras.jsx` SheetSwitchLang
                    line 749 which renders `{l.id} · {l.dir.toUpperCase()}` in
                    the mono caption — the locale id (en-SA / ar-SA / ur-PK) is
                    what's shown beneath the native-script label, not the
                    English label. Keeping mono font matches FX_MONO usage. */}
                <FxLtrText
                  style={{
                    fontSize: 10.5,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_MONO,
                  }}
                >
                  {`${l.id} · ${l.dir.toUpperCase()}`}
                </FxLtrText>
              </View>
              {on ? (
                <FxChip theme={theme} tone="accent" dense>
                  {copy.currentBadge}
                </FxChip>
              ) : null}
            </Pressable>
          );
        })}
      </FxCol>
    </MobileV2BottomSheet>
  );
}
