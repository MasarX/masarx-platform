// Mobile V2 Sortation screen — pixel-faithful port of design source
// flow-network.jsx ScrSortation. Cross-dock parcel induction with a
// chrome hero (inducted total + throughput + capacity) + giant scan
// CTA + 2-col bay grid + recent inductions list.

import * as React from "react";
import { Pressable, ScrollView, StyleSheet, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import { formatMobileV2Bay, formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxButton, FxCard, FxChip, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_LETTER_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2SortationBay {
  readonly id: string;
  readonly label: string;
  readonly routeId: string | null;
  readonly transfer: boolean;
  readonly exception: boolean;
  readonly count: number;
  readonly capacity: number;
  /** False when the warehouse set no size for this bay: no share is shown. */
  readonly capacityKnown?: boolean;
  readonly driver?: string | null;
  readonly status?: "free" | "waiting" | "loading" | "maint";
  readonly loadedPct?: number;
}

export interface MobileV2SortationInduction {
  readonly id: string;
  readonly parcel: string;
  readonly bay: string;
  readonly dest: string;
  readonly at: string;
}

export interface MobileV2SortationScreenProps {
  readonly theme: MobileV2Theme;
  readonly bays: ReadonlyArray<MobileV2SortationBay>;
  readonly recent: ReadonlyArray<MobileV2SortationInduction>;
  readonly inductedThisSession: number;
  readonly throughputPerHour: number;
  readonly minutesElapsed: number;
  readonly onScanInduct: () => void;
  readonly onOpenBay: (bay: MobileV2SortationBay) => void;
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

function BayTile({
  theme,
  bay,
  displayLocale,
  copy,
  writingDirection,
  textAlign,
  onPress,
}: {
  readonly theme: MobileV2Theme;
  readonly bay: MobileV2SortationBay;
  readonly displayLocale: string;
  readonly copy: FieldOpsStrings["sortationScreen"];
  readonly writingDirection: "ltr" | "rtl";
  readonly textAlign: "left" | "right";
  readonly onPress: () => void;
}): React.ReactElement {
  const known = bay.capacityKnown !== false;
  const pct = known && bay.capacity > 0 ? Math.round((bay.count / bay.capacity) * 100) : 0;
  const tone: FxChipTone = bay.exception ? "danger" : pct >= 90 ? "warning" : "success";
  const tileBg = bay.exception ? theme.dangerSoft : bay.transfer ? theme.infoSoft : theme.accentSoft;
  const tileFg = bay.exception ? theme.danger : bay.transfer ? theme.info : theme.accent;
  const barColor = bay.exception ? theme.danger : bay.transfer ? theme.info : theme.accent;
  const bayIdLabel = formatMobileV2Bay(bay.id, displayLocale);
  const pctLabel = known ? `${formatMobileV2Number(pct, displayLocale)}%` : "—";
  const ratioLabel = !known ? formatMobileV2Number(bay.count, displayLocale) : `${formatMobileV2Number(bay.count, displayLocale)}/${formatMobileV2Number(bay.capacity, displayLocale)}`;

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={formatFieldOpsTemplate(
        copy.openBayA11y,
        { id: bayIdLabel, label: bay.label },
        displayLocale,
      )}
      style={{ flex: 1 }}
    >
      <View
        style={{
          backgroundColor: theme.surface,
          borderColor: bay.exception ? theme.danger : theme.border,
          borderWidth: 1,
          borderRadius: MOBILE_V2_RADII.card,
          padding: MOBILE_V2_SPACING["2xl"],
          rowGap: MOBILE_V2_SPACING.md,
        }}
      >
        <FxRow justify="space-between" align="flex-start">
          <View
            style={{
              width: 32,
              height: 32,
              borderRadius: 9,
              backgroundColor: tileBg,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <FxLtrText
              style={{
                color: tileFg,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                fontFamily: MOBILE_V2_FONT_MONO,
                fontSize: 14,
              }}
            >
              {bayIdLabel}
            </FxLtrText>
          </View>
          <FxChip theme={theme} tone={tone} dense mono>
            {pctLabel}
          </FxChip>
        </FxRow>
        <Text
          style={{
            fontSize: 12.5,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
            color: theme.ink,
            fontFamily: MOBILE_V2_FONT_SANS,
            writingDirection,
            textAlign,
          }}
        >
          {bay.label}
        </Text>
        {bay.routeId !== null ? (
          <FxLtrText
            style={{
              fontSize: 10.5,
              color: theme.muted,
              fontFamily: MOBILE_V2_FONT_MONO,
              alignSelf: "flex-start",
            }}
            numberOfLines={1}
          >
            {bay.routeId}
          </FxLtrText>
        ) : (
          <Text
            style={{
              fontSize: 10.5,
              color: theme.muted,
              fontFamily: MOBILE_V2_FONT_SANS,
              writingDirection,
              textAlign,
            }}
            numberOfLines={1}
          >
            {bay.transfer ? copy.interHub : copy.review}
          </Text>
        )}
        <View
          style={{
            marginTop: MOBILE_V2_SPACING.sm,
            height: 4,
            borderRadius: 2,
            backgroundColor: theme.surfaceAlt,
            overflow: "hidden",
          }}
        >
          <View style={{ height: "100%", width: `${pct}%`, backgroundColor: barColor }} />
        </View>
        <FxLtrText
          style={{
            fontSize: 11,
            color: theme.muted,
            fontFamily: MOBILE_V2_FONT_MONO,
            alignSelf: "flex-start",
          }}
        >
          {ratioLabel}
        </FxLtrText>
      </View>
    </Pressable>
  );
}

export function MobileV2SortationScreen(props: MobileV2SortationScreenProps): React.ReactElement {
  const { theme, bays, recent } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).sortationScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const textAlign = writingDirection === "rtl" ? "right" : "left";

  const sized = bays.filter((b) => b.capacityKnown !== false);
  const sizedIn = sized.reduce((n, b) => n + b.count, 0);
  const totalCap = sized.reduce((n, b) => n + b.capacity, 0);
  const capacityPct = totalCap > 0 ? Math.round((sizedIn / totalCap) * 100) : 0;
  const capacityRatio = `${formatMobileV2Number(sizedIn, displayLocale)}/${formatMobileV2Number(totalCap, displayLocale)}`;

  // Build 2-col rows
  const rows: Array<ReadonlyArray<MobileV2SortationBay>> = [];
  for (let i = 0; i < bays.length; i += 2) {
    rows.push(bays.slice(i, i + 2));
  }

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={{ padding: MOBILE_V2_SPACING["4xl"], rowGap: MOBILE_V2_SPACING["3xl"], paddingBottom: 96 }}>
        {/* Chrome hero */}
        <View
          style={{
            backgroundColor: theme.chrome,
            borderRadius: MOBILE_V2_RADII.card,
            padding: MOBILE_V2_SPACING["3xl"],
          }}
        >
          <FxRow justify="space-between" align="flex-start">
            <FxCol gap={4} style={{ flex: 1, minWidth: 0 }}>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.onChrome,
                  opacity: 0.7,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                  textAlign,
                }}
              >
                {copy.inductedThisSession}
              </Text>
              <FxLtrText
                style={{
                  fontSize: 32,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  color: theme.onChrome,
                  letterSpacing: -1,
                  alignSelf: "flex-start",
                }}
              >
                {formatMobileV2Number(props.inductedThisSession, displayLocale)}
              </FxLtrText>
              <Text
                style={{
                  fontSize: 12,
                  color: theme.onChrome,
                  opacity: 0.7,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                  textAlign,
                }}
              >
                {formatFieldOpsTemplate(
                  copy.throughputElapsed,
                  {
                    rate: formatMobileV2Number(props.throughputPerHour, displayLocale),
                    minutes: formatMobileV2Number(props.minutesElapsed, displayLocale),
                  },
                  displayLocale,
                )}
              </Text>
            </FxCol>
            {bays.length > 0 && sized.length === 0 ? null : <FxCol gap={2} style={{ alignItems: "flex-end" }}>
              <Text
                style={{
                  fontSize: 10,
                  color: theme.onChrome,
                  opacity: 0.6,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.capacity}
              </Text>
              <FxLtrText
                style={{
                  fontSize: 18,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  color: theme.onChrome,
                }}
              >
                {capacityRatio}
              </FxLtrText>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.onChrome,
                  opacity: 0.6,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  marginTop: 2,
                  writingDirection,
                }}
              >
                {formatFieldOpsTemplate(
                  copy.percentFull,
                  { pct: formatMobileV2Number(capacityPct, displayLocale) },
                  displayLocale,
                )}
              </Text>
            </FxCol>}
          </FxRow>
          <View style={{ marginTop: MOBILE_V2_SPACING["3xl"] }}>
            <FxButton theme={theme} variant="primary" full size="lg" icon="scan" onPress={props.onScanInduct}>
              {copy.scanParcelAutoRoute}
            </FxButton>
          </View>
        </View>

        {/* Bays grid */}
        <FxCol gap={MOBILE_V2_SPACING.lg}>
          <Text
            style={{
              fontSize: 10,
              color: theme.muted,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
              letterSpacing: 0.8,
              textTransform: "uppercase",
              fontFamily: MOBILE_V2_FONT_SANS,
              paddingHorizontal: MOBILE_V2_SPACING.xs,
              writingDirection,
              textAlign,
            }}
          >
            {copy.sortBays}
          </Text>
          <FxCol gap={MOBILE_V2_SPACING.md}>
            {rows.map((row, i) => (
              <FxRow key={i} gap={MOBILE_V2_SPACING.md}>
                {row.map((b) => (
                  <BayTile
                    key={b.id}
                    theme={theme}
                    bay={b}
                    displayLocale={displayLocale}
                    copy={copy}
                    writingDirection={writingDirection}
                    textAlign={textAlign}
                    onPress={() => props.onOpenBay(b)}
                  />
                ))}
                {row.length === 1 ? <View style={{ flex: 1 }} /> : null}
              </FxRow>
            ))}
          </FxCol>
        </FxCol>

        {/* Recent inductions */}
        <FxCol gap={MOBILE_V2_SPACING.lg}>
          <FxRow justify="space-between" align="center" style={{ paddingHorizontal: MOBILE_V2_SPACING.xs }}>
            <Text
              style={{
                fontSize: 10,
                color: theme.muted,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                letterSpacing: 0.8,
                textTransform: "uppercase",
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {copy.recentInductions}
            </Text>
            <Text
              style={{
                fontSize: 11,
                color: theme.muted,
                fontFamily: MOBILE_V2_FONT_MONO,
                writingDirection,
              }}
            >
              {formatFieldOpsTemplate(
                copy.recentSessionCount,
                { count: formatMobileV2Number(recent.length, displayLocale) },
                displayLocale,
              )}
            </Text>
          </FxRow>
          <FxCard theme={theme} padding={0}>
            {recent.length === 0 ? (
              <View style={{ padding: MOBILE_V2_SPACING["4xl"], alignItems: "center" }}>
                <FxIcon name="package" size={28} color={theme.mutedSoft} />
                <Text
                  style={{
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontSize: MOBILE_V2_TYPE_SIZES.body,
                    marginTop: MOBILE_V2_SPACING.lg,
                    writingDirection,
                    textAlign: "center",
                  }}
                >
                  {copy.emptyPrompt}
                </Text>
              </View>
            ) : (
              recent.map((r, idx) => (
                <FxRow
                  key={r.id}
                  gap={MOBILE_V2_SPACING.lg}
                  align="center"
                  style={{
                    paddingHorizontal: MOBILE_V2_SPACING["3xl"],
                    paddingVertical: MOBILE_V2_SPACING.xl,
                    borderBottomColor: theme.border,
                    borderBottomWidth: idx === recent.length - 1 ? 0 : StyleSheet.hairlineWidth,
                  }}
                >
                  <View
                    style={{
                      width: 30,
                      height: 30,
                      borderRadius: 8,
                      backgroundColor: r.bay === "?" ? theme.dangerSoft : theme.accentSoft,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FxLtrText
                      style={{
                        color: r.bay === "?" ? theme.danger : theme.accent,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        fontSize: 13,
                      }}
                    >
                      {formatMobileV2Bay(r.bay, displayLocale)}
                    </FxLtrText>
                  </View>
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <FxLtrText
                      style={{
                        fontSize: 12.5,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        alignSelf: "flex-start",
                      }}
                    >
                      {r.parcel}
                    </FxLtrText>
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                        textAlign,
                      }}
                      numberOfLines={1}
                    >
                      {r.dest}
                    </Text>
                  </FxCol>
                  <Text
                    style={{
                      fontSize: 11,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_MONO,
                      letterSpacing: MOBILE_V2_TYPE_LETTER_SPACING.chip,
                      writingDirection,
                    }}
                  >
                    {r.at}
                  </Text>
                </FxRow>
              ))
            )}
          </FxCard>
        </FxCol>
      </ScrollView>
    </View>
  );
}
