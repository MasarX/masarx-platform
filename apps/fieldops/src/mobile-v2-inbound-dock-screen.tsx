// Mobile V2 Inbound Dock screen — pixel-faithful port of design source
// flow-network-extras.jsx ScrInbound. Loader-side dock receiving view:
// chrome hero (dock label + arrivals today + hint), then per-truck cards
// with truck-icon disk, trip id mono, tone-coded stage chip, leg title,
// vehicle/parcels/seal line, right-aligned ETA, and footer row with
// driver/planned-arrive + tone-coded CTA hint ("Verify seal · gate-out",
// "Wait for arrival", "Induct manifest").
//
// Stage labels come in as data so caller can resolve i18n upstream. The
// screen does not embed business literals — list items + dock label are
// pure props.

import * as React from "react";
import { Pressable, ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralCategory,
  type FieldOpsStrings,
} from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxCard, FxChip, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2InboundStage = "in-transit" | "arrived" | "gate-out";

export interface MobileV2InboundTruck {
  readonly id: string;
  readonly leg: string;
  readonly vehicle: string;
  readonly driver: string;
  readonly totalParcels: number;
  readonly sealNo: string | null;
  readonly stage: MobileV2InboundStage;
  readonly stageLabel: string;
  readonly etaMin: number;
  readonly plannedArrive: string;
}

export interface MobileV2InboundDockScreenProps {
  readonly theme: MobileV2Theme;
  readonly dockLabel: string;
  readonly trucks: ReadonlyArray<MobileV2InboundTruck>;
  readonly locale?: string;
  readonly onSelectTruck?: (id: string) => void;
  readonly style?: StyleProp<ViewStyle>;
}

const STAGE_TONE: Readonly<Record<MobileV2InboundStage, "info" | "warning" | "success">> = Object.freeze({
  "in-transit": "info",
  arrived: "warning",
  "gate-out": "success",
});

function formatEta(
  etaMin: number,
  displayLocale: string,
  tripsCopy: FieldOpsStrings["trips"],
): string {
  if (etaMin > 0) {
    const h = Math.floor(etaMin / 60);
    const m = etaMin % 60;
    if (h > 0) {
      return formatFieldOpsTemplate(
        tripsCopy.etaDuration,
        {
          hours: formatMobileV2Number(h, displayLocale),
          minutes: formatMobileV2Number(m, displayLocale),
        },
        displayLocale,
      );
    }
    return formatFieldOpsTemplate(
      tripsCopy.etaMinutes,
      { minutes: formatMobileV2Number(m, displayLocale) },
      displayLocale,
    );
  }
  if (etaMin === 0) {
    return tripsCopy.etaNow;
  }
  return formatFieldOpsTemplate(
    tripsCopy.etaLate,
    { minutes: formatMobileV2Number(Math.abs(etaMin), displayLocale) },
    displayLocale,
  );
}

function formatTodayArrivals(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["inboundDockScreen"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  const template =
    category === "zero"
      ? copy.todayArrivalsZero
      : category === "one"
        ? copy.todayArrivalsOne
        : category === "two"
          ? copy.todayArrivalsTwo
          : category === "few"
            ? copy.todayArrivalsFew
            : category === "many"
              ? copy.todayArrivalsMany
              : copy.todayArrivalsOther;
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

function formatParcelCount(
  count: number,
  displayLocale: string,
  returnsCopy: FieldOpsStrings["returnsScreen"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  const template =
    category === "zero"
      ? returnsCopy.parcelCountZero
      : category === "one"
        ? returnsCopy.parcelCountOne
        : category === "two"
          ? returnsCopy.parcelCountTwo
          : category === "few"
            ? returnsCopy.parcelCountFew
            : category === "many"
              ? returnsCopy.parcelCountMany
              : returnsCopy.parcelCountOther;
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

export function MobileV2InboundDockScreen(
  props: MobileV2InboundDockScreenProps,
): React.ReactElement {
  const { theme, trucks } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.inboundDockScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
          rowGap: MOBILE_V2_SPACING["3xl"],
          paddingBottom: 96,
        }}
      >
        {/* Chrome hero */}
        <View
          style={{
            backgroundColor: theme.chrome,
            borderRadius: MOBILE_V2_RADII.card,
            padding: MOBILE_V2_SPACING["3xl"],
          }}
        >
          <FxCol gap={4}>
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
              }}
            >
              {props.dockLabel}
            </Text>
            <Text
              style={{
                fontSize: 24,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                color: theme.onChrome,
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {formatTodayArrivals(trucks.length, displayLocale, copy)}
            </Text>
            <Text
              style={{
                fontSize: 12,
                color: theme.onChrome,
                opacity: 0.7,
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {copy.heroHint}
            </Text>
          </FxCol>
        </View>

        {/* Truck cards */}
        <FxCol gap={MOBILE_V2_SPACING.xl}>
          {trucks.map((tr) => {
            const stageTone = STAGE_TONE[tr.stage];
            const stageCta = copy.stageCta[tr.stage];
            const stageLabel =
              tr.stageLabel.trim().length > 0 ? tr.stageLabel : strings.trips.stage[tr.stage];
            return (
              <Pressable
                key={tr.id}
                onPress={() => props.onSelectTruck?.(tr.id)}
                accessibilityRole="button"
                accessibilityLabel={formatFieldOpsTemplate(
                  copy.truckCardA11y,
                  { id: tr.id, action: stageCta },
                  displayLocale,
                )}
              >
                <FxCard theme={theme} padding={0}>
                  {/* Body — design source FxRow uses the default center
                      cross-axis alignment, so the truck-icon disk and the
                      ETA column sit centered against the multi-line middle
                      content (not pinned to the top). */}
                  <View style={{ paddingHorizontal: 14, paddingVertical: 12 }}>
                    <FxRow gap={MOBILE_V2_SPACING["2xl"]}>
                      <View
                        style={{
                          width: 42,
                          height: 42,
                          borderRadius: 11,
                          backgroundColor: theme.surfaceAlt,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <FxIcon name="truck" size={20} color={theme.muted} />
                      </View>
                      <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                        <FxRow gap={MOBILE_V2_SPACING.md} align="center">
                          <FxLtrText
                            style={{
                              fontSize: 10.5,
                              color: theme.muted,
                              fontFamily: MOBILE_V2_FONT_MONO,
                              fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                            }}
                            numberOfLines={1}
                          >
                            {tr.id}
                          </FxLtrText>
                          <FxChip theme={theme} tone={stageTone} dense>
                            {stageLabel}
                          </FxChip>
                        </FxRow>
                        <Text
                          style={{
                            fontSize: 13.5,
                            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                            marginTop: 2,
                            color: theme.ink,
                            fontFamily: MOBILE_V2_FONT_SANS,
                            writingDirection,
                          }}
                          numberOfLines={2}
                        >
                          {tr.leg}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11.5,
                            color: theme.muted,
                            fontFamily: MOBILE_V2_FONT_SANS,
                            writingDirection,
                          }}
                          // Design canvas ScrInbound wraps the
                          // vehicle/parcels/seal line to a second
                          // visual line at narrow card widths (e.g.
                          // "TR-8821 · 412 parcels · seal SEAL-44102"
                          // breaks before the seal id). Allow up to 2
                          // lines instead of truncating with ellipsis
                          // so impl mirrors design wrap behavior.
                          numberOfLines={2}
                        >
                          {formatFieldOpsTemplate(
                            copy.truckMeta,
                            {
                              vehicle: tr.vehicle,
                              parcels: formatParcelCount(
                                tr.totalParcels,
                                displayLocale,
                                strings.returnsScreen,
                              ),
                              seal: tr.sealNo ?? copy.sealPending,
                            },
                            displayLocale,
                          )}
                        </Text>
                      </FxCol>
                      <FxCol gap={2} style={{ alignItems: "flex-end" }}>
                        <Text
                          style={{
                            fontSize: 10,
                            color: theme.muted,
                            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                            letterSpacing: 0.6,
                            textTransform: "uppercase",
                            fontFamily: MOBILE_V2_FONT_SANS,
                            writingDirection,
                          }}
                        >
                          {strings.trips.eta}
                        </Text>
                        <Text
                          style={{
                            fontSize: 13,
                            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                            color: theme.ink,
                            fontFamily: MOBILE_V2_FONT_MONO,
                            writingDirection,
                          }}
                        >
                          {formatEta(tr.etaMin, displayLocale, strings.trips)}
                        </Text>
                      </FxCol>
                    </FxRow>
                  </View>

                  {/* Footer hint row */}
                  <View
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 8,
                      backgroundColor: theme.surfaceAlt,
                      borderTopColor: theme.border,
                      borderTopWidth: 1,
                      borderBottomLeftRadius: MOBILE_V2_RADII.card - 1,
                      borderBottomRightRadius: MOBILE_V2_RADII.card - 1,
                    }}
                  >
                    <FxRow justify="space-between" align="center">
                      <Text
                        style={{
                          fontSize: 11,
                          color: theme.muted,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          flex: 1,
                          minWidth: 0,
                          writingDirection,
                        }}
                        numberOfLines={1}
                      >
                        {formatFieldOpsTemplate(
                          copy.driverPlannedArrive,
                          { driver: tr.driver, time: tr.plannedArrive },
                          displayLocale,
                        )}
                      </Text>
                      <Text
                        style={{
                          fontSize: 11.5,
                          color: theme.accent,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                        }}
                      >
                        {formatFieldOpsTemplate(copy.ctaWithArrow, { cta: stageCta }, displayLocale)}
                      </Text>
                    </FxRow>
                  </View>
                </FxCard>
              </Pressable>
            );
          })}

          {trucks.length === 0 ? (
            <FxCard theme={theme} padding={20}>
              <FxCol gap={MOBILE_V2_SPACING.sm} style={{ alignItems: "center" }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {copy.emptyTitle}
                </Text>
                <Text
                  style={{
                    fontSize: 11.5,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {copy.emptyBody}
                </Text>
              </FxCol>
            </FxCard>
          ) : null}
        </FxCol>
      </ScrollView>
    </View>
  );
}
