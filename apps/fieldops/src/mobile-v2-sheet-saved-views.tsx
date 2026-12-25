// Mobile V2 Saved Views sheet, opened from the Tasks and Route titles: one row
// per view with its icon, summary and task count, and a check on the active one.

import * as React from "react";
import { Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveLocaleCode,
} from "./i18n";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { FxIconButton, FxListCard, FxListRow } from "./mobile-v2-primitives";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import { createFieldOpsText } from "./mobile-v2-text";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2SavedViewRow {
  readonly id: string;
  readonly name: string;
  readonly emoji: string;
  readonly builtin: boolean;
  /** Secondary line — e.g. "Grouped by urgency · Sort smart". */
  readonly summary: string;
  /** How many items the view shows now, already formatted. */
  readonly count?: string;
}

const VIEW_LOOK: Readonly<Record<string, { readonly icon: MobileV2IconName; readonly tone: FxChipTone }>> = {
  "tv-now": { icon: "flame", tone: "danger" },
  "tv-smart": { icon: "bolt", tone: "accent" },
  "tv-today": { icon: "calendar", tone: "info" },
  "tv-cod": { icon: "cash", tone: "success" },
  "tv-area": { icon: "map", tone: "neutral" },
  route: { icon: "route", tone: "accent" },
  urgent: { icon: "flame", tone: "danger" },
  cod: { icon: "cash", tone: "success" },
  fragile: { icon: "package", tone: "info" },
};
const CUSTOM_VIEW_LOOK = { icon: "star", tone: "accent" } as const;

export interface MobileV2SavedViewsSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly views: ReadonlyArray<MobileV2SavedViewRow>;
  readonly activeId: string;
  readonly onPick: (id: string) => void;
  /** Views the driver may delete; none when omitted. */
  readonly canDelete?: (id: string) => boolean;
  readonly onDelete?: (id: string) => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2SavedViewsSheet(
  props: MobileV2SavedViewsSheetProps,
): React.ReactElement {
  const { theme } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).savedViewsSheet;

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      subtitle={copy.subtitle}
      style={props.style}
    >
      <FxListCard theme={theme}>
        {props.views.map((v) => {
          const active = v.id === props.activeId;
          const look = VIEW_LOOK[v.id] ?? CUSTOM_VIEW_LOOK;
          return (
            <View key={v.id} style={{ flexDirection: "row", alignItems: "center", backgroundColor: active ? theme.accentSoft : undefined }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <FxListRow
                  theme={theme}
                  icon={look.icon}
                  tone={look.tone}
                  title={v.name}
                  sub={v.summary}
                  selected={active}
                  right={v.count !== undefined && !active ? (
                    <Text style={{ color: theme.muted, fontSize: 15, fontFamily: MOBILE_V2_FONT_MONO, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
                      {v.count}
                    </Text>
                  ) : undefined}
                  onPress={() => props.onPick(v.id)}
                  accessibilityLabel={formatFieldOpsTemplate(copy.savedViewA11y, { name: v.name }, displayLocale)}
                />
              </View>
              {props.onDelete !== undefined && props.canDelete?.(v.id) === true ? (
                <FxIconButton
                  icon="x"
                  iconSize={18}
                  slot={MIN_TOUCH_TARGET_PX}
                  color={theme.danger}
                  accessibilityLabel={formatFieldOpsTemplate(copy.deleteViewA11y, { name: v.name }, displayLocale)}
                  onPress={() => props.onDelete?.(v.id)}
                />
              ) : null}
            </View>
          );
        })}
      </FxListCard>
    </MobileV2BottomSheet>
  );
}
