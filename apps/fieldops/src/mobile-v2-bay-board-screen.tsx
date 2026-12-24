// Mobile V2 Bay Board screen — pixel-faithful port of design source
// flow-loader.jsx ScrBayBoard. Loader-side dock overview: one card per
// bay with letter tile, driver + route line, tone-coded status chip,
// and (when loading) an accent-fill progress bar at the bottom.
//
// Bays + statuses arrive as data props — caller resolves them from the
// canonical bay registry / shift state. No bay literals here.

import * as React from "react";
import { Pressable, ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "./i18n";
import { formatMobileV2Bay } from "./mobile-v2-ops-helpers";
import { FxCard, FxChip, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2BayStatus = "free" | "loading" | "waiting" | "maint";

export interface MobileV2BayEntry {
  readonly id: string;
  readonly driver: string;
  readonly route: string | null;
  readonly status: MobileV2BayStatus;
  readonly pct: number;
}

export interface MobileV2BayBoardScreenProps {
  readonly theme: MobileV2Theme;
  readonly bays: ReadonlyArray<MobileV2BayEntry>;
  readonly onOpenBay?: (id: string) => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

const BAY_STATUS_TONE: Readonly<Record<MobileV2BayStatus, "success" | "info" | "warning" | "neutral">> =
  Object.freeze({
    free: "success",
    loading: "info",
    waiting: "warning",
    maint: "neutral",
  });

export function MobileV2BayBoardScreen(
  props: MobileV2BayBoardScreenProps,
): React.ReactElement {
  const { theme } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.bayBoardScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
          rowGap: MOBILE_V2_SPACING.xl,
          paddingBottom: 96,
        }}
      >
        {props.bays.map((b) => {
          const tone = BAY_STATUS_TONE[b.status];
          const bayDisplay = formatMobileV2Bay(b.id, displayLocale);
          const statusLabel = b.status === "loading" ? strings.trips.stage.loading : strings.warehouseStatus[b.status];
          const card = (
            <FxCard key={b.id} theme={theme} padding={14}>
              <FxRow gap={MOBILE_V2_SPACING["2xl"]} align="center">
                {/* Letter tile */}
                <View
                  style={{
                    width: 46,
                    height: 46,
                    borderRadius: 12,
                    backgroundColor: theme.surfaceAlt,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <FxLtrText
                    style={{
                      fontSize: 20,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      fontFamily: MOBILE_V2_FONT_MONO,
                      color: theme.ink,
                    }}
                  >
                    {bayDisplay}
                  </FxLtrText>
                </View>

                <FxCol gap={3} style={{ flex: 1, minWidth: 0 }}>
                  <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.md}>
                    <Text
                      style={{
                        fontSize: 13.5,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                      numberOfLines={1}
                    >
                      {formatFieldOpsTemplate(
                        strings.loaderScan.bay,
                        { bay: bayDisplay },
                        displayLocale,
                      )}
                    </Text>
                    <FxChip theme={theme} tone={tone} dense>
                      {statusLabel}
                    </FxChip>
                  </FxRow>
                  <Text
                    style={{
                      fontSize: 11.5,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                    }}
                    numberOfLines={1}
                  >
                    {b.route !== null
                      ? formatFieldOpsTemplate(
                          strings.lookupScreen.metaPair,
                          { primary: b.driver, secondary: b.route },
                          displayLocale,
                        )
                      : b.driver}
                  </Text>
                  {b.status === "loading" ? (
                    <View
                      style={{
                        height: 5,
                        backgroundColor: theme.surfaceAlt,
                        borderRadius: 3,
                        marginTop: 4,
                        overflow: "hidden",
                      }}
                    >
                      <View
                        style={{
                          height: "100%",
                          width: `${Math.max(0, Math.min(100, b.pct))}%`,
                          backgroundColor: theme.accent,
                        }}
                      />
                    </View>
                  ) : null}
                </FxCol>
              </FxRow>
            </FxCard>
          );
          return props.onOpenBay === undefined ? card : (
            <Pressable
              key={b.id}
              onPress={() => props.onOpenBay?.(b.id)}
              accessibilityRole="button"
              accessibilityLabel={formatFieldOpsTemplate(
                strings.sortationScreen.openBayA11y,
                { id: bayDisplay, label: statusLabel },
                displayLocale,
              )}
            >
              {card}
            </Pressable>
          );
        })}

        {props.bays.length === 0 ? (
          <FxCard theme={theme} padding={24}>
            <Text
              style={{
                textAlign: "center",
                fontSize: 12,
                color: theme.muted,
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {copy.emptyBays}
            </Text>
          </FxCard>
        ) : null}
      </ScrollView>
    </View>
  );
}
