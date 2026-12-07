// Mobile V2 Returns to hub screen — pixel-faithful port of design source
// flow-network-extras.jsx ScrReturns. Driver returns failed/RTO stops to
// the hub: chrome hero (count + scan), failed list with mark-returned,
// returned list (read-only), empty state, and cash-drop CTA at bottom.
// Inputs are row-driven via props; production sources via
// resolve_fieldops_returns_v1.

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralCategory,
  type FieldOpsStrings,
} from "./i18n";
import { FxButton, FxCard, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
  shortFieldOpsId,
} from "./mobile-v2-ops-helpers";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2ReturnsStop {
  readonly id: string;
  readonly seq: number;
  readonly customer: string;
  readonly addr: string;
  readonly parcels: number;
  readonly failReason: string;
}

export interface MobileV2ReturnsRtoStop {
  readonly id: string;
  readonly stopId?: string;
  readonly customer: string;
  readonly parcels: number;
}

export interface MobileV2ReturnsReadback {
  readonly decisionLogId: string;
  readonly stopId: string;
  readonly returnedId: string;
  readonly customer: string;
  readonly parcels: number;
}

export interface MobileV2ReturnsScreenProps {
  readonly theme: MobileV2Theme;
  readonly failed: ReadonlyArray<MobileV2ReturnsStop>;
  readonly returned: ReadonlyArray<MobileV2ReturnsRtoStop>;
  readonly latestReturn?: MobileV2ReturnsReadback | null;
  readonly returningStopId?: string | null;
  /** Amount of cash collected today (raw number). Currency-agnostic. */
  readonly codCollected: number;
  /** Recorded ISO currency code, if present. */
  readonly currency?: string;
  readonly locale?: string;
  readonly onMarkReturned: (stopId: string) => void;
  readonly onScanPress?: () => void;
  readonly onCashDropPress?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

const SECTION_HEAD_STYLE = {
  fontSize: 10,
  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
  letterSpacing: 0.8,
  textTransform: "uppercase" as const,
  fontFamily: MOBILE_V2_FONT_SANS,
  paddingHorizontal: MOBILE_V2_SPACING.xs,
};

function resolveStopUnit(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["returnsScreen"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  if (category === "zero") return copy.stopUnitZero;
  if (category === "one") return copy.stopUnitOne;
  if (category === "two") return copy.stopUnitTwo;
  if (category === "few") return copy.stopUnitFew;
  if (category === "many") return copy.stopUnitMany;
  return copy.stopUnitOther;
}

function formatParcelCount(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["returnsScreen"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  const template =
    category === "zero"
      ? copy.parcelCountZero
      : category === "one"
        ? copy.parcelCountOne
        : category === "two"
          ? copy.parcelCountTwo
          : category === "few"
            ? copy.parcelCountFew
            : category === "many"
              ? copy.parcelCountMany
              : copy.parcelCountOther;
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

export function MobileV2ReturnsScreen(
  props: MobileV2ReturnsScreenProps,
): React.ReactElement {
  const { theme, failed, returned } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).returnsScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const failParcels = failed.reduce((n, s) => n + s.parcels, 0);
  const rtoParcels = returned.reduce((n, s) => n + s.parcels, 0);
  const totalStops = failed.length + returned.length;
  const totalParcels = failParcels + rtoParcels;
  const formattedTotalStops = formatMobileV2Number(totalStops, displayLocale);
  const stopsUnit = resolveStopUnit(totalStops, displayLocale, copy);
  const heroScanHint = formatFieldOpsTemplate(
    copy.heroScanHint,
    { parcels: formatParcelCount(totalParcels, displayLocale, copy) },
    displayLocale,
  );
  const codAmountLabel = formatMobileV2CurrencyCompact(props.codCollected, props.currency, {
    locale: displayLocale,
  });

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["3xl"],
          rowGap: MOBILE_V2_SPACING["3xl"],
          paddingBottom: 96,
        }}
      >
        {/* Chrome hero */}
        <View
          style={{
            backgroundColor: theme.chrome,
            borderRadius: 22,
            padding: MOBILE_V2_SPACING["3xl"],
          }}
        >
          <FxRow justify="space-between" align="flex-start" gap={MOBILE_V2_SPACING.lg}>
            <FxCol gap={MOBILE_V2_SPACING.xs} style={{ flex: 1, minWidth: 0 }}>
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
                {copy.bringBackToHub}
              </Text>
              <FxRow gap={6} align="flex-end">
                <Text
                  style={{
                    fontSize: 32,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    color: theme.onChrome,
                    letterSpacing: -1,
                    writingDirection,
                  }}
                >
                  {formattedTotalStops}
                </Text>
                <Text
                  style={{
                    fontSize: 18,
                    color: theme.onChrome,
                    opacity: 0.45,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    paddingBottom: 4,
                    writingDirection,
                  }}
                >
                  {stopsUnit}
                </Text>
              </FxRow>
              <Text
                style={{
                  fontSize: 12,
                  color: theme.onChrome,
                  opacity: 0.7,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {heroScanHint}
              </Text>
            </FxCol>
            <FxButton
              theme={theme}
              variant="primary"
              size="sm"
              icon="scan"
              onPress={props.onScanPress}
              accessibilityLabel={copy.scanParcelA11y}
            >
              {copy.scan}
            </FxButton>
          </FxRow>
        </View>

        {/* Failed delivery section */}
        {failed.length > 0 ? (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            <Text style={[SECTION_HEAD_STYLE, { color: theme.muted, writingDirection }]}>
              {formatFieldOpsTemplate(
                copy.failedDeliveryHeading,
                { count: formatMobileV2Number(failed.length, displayLocale) },
                displayLocale,
              )}
            </Text>
            <FxCol gap={MOBILE_V2_SPACING.sm}>
              {failed.map((s) => (
                <FxCard key={s.id} theme={theme} padding={0}>
                  <FxRow
                    gap={MOBILE_V2_SPACING.md}
                    align="center"
                    style={{ paddingHorizontal: 14, paddingVertical: 12 }}
                  >
                    <View
                      style={{
                        width: 36,
                        height: 36,
                        borderRadius: 10,
                        backgroundColor: theme.warningSoft,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text
                        style={{
                          color: theme.warning,
                          fontFamily: MOBILE_V2_FONT_MONO,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                          fontSize: 13,
                          writingDirection,
                        }}
                      >
                        {formatMobileV2Number(s.seq, displayLocale)}
                      </Text>
                    </View>
                    <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                      <Text
                        style={{
                          fontSize: 13.5,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                          color: theme.ink,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                        }}
                        numberOfLines={1}
                      >
                        {s.customer}
                      </Text>
                      <Text
                        style={{
                          fontSize: 11.5,
                          color: theme.muted,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                        }}
                        numberOfLines={1}
                      >
                        {s.addr}
                      </Text>
                      <Text
                        style={{
                          fontSize: 10.5,
                          color: theme.muted,
                          fontFamily: MOBILE_V2_FONT_MONO,
                          writingDirection,
                        }}
                        numberOfLines={1}
                      >
                        {formatFieldOpsTemplate(
                          copy.failedStopMeta,
                          {
                            parcels: formatParcelCount(s.parcels, displayLocale, copy),
                            reason: s.failReason,
                          },
                          displayLocale,
                        )}
                      </Text>
                    </FxCol>
                    <FxButton
                      theme={theme}
                      variant="primary"
                      size="sm"
                      icon="check"
                      onPress={() => props.onMarkReturned(s.id)}
                      disabled={props.returningStopId === s.id}
                      accessibilityLabel={formatFieldOpsTemplate(
                        copy.markReturnedA11y,
                        { customer: s.customer },
                        displayLocale,
                      )}
                    >
                      {props.returningStopId === s.id ? copy.saving : copy.markReturned}
                    </FxButton>
                  </FxRow>
                </FxCard>
              ))}
            </FxCol>
          </FxCol>
        ) : null}

        {/* Returned section */}
        {returned.length > 0 ? (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            <Text style={[SECTION_HEAD_STYLE, { color: theme.muted, writingDirection }]}>
              {formatFieldOpsTemplate(
                copy.returnedHeading,
                { count: formatMobileV2Number(returned.length, displayLocale) },
                displayLocale,
              )}
            </Text>
            <FxCard theme={theme} padding={0}>
              {returned.map((s, idx) => (
                <FxRow
                  key={s.id}
                  gap={MOBILE_V2_SPACING.md}
                  align="center"
                  style={{
                    paddingHorizontal: 14,
                    paddingVertical: 10,
                    borderBottomColor: theme.border,
                    borderBottomWidth: idx === returned.length - 1 ? 0 : 1,
                  }}
                >
                  <View
                    style={{
                      width: 30,
                      height: 30,
                      borderRadius: 8,
                      backgroundColor: theme.successSoft,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FxIcon name="check" size={14} color={theme.success} />
                  </View>
                  <FxCol gap={1} style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        fontSize: 12.5,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                      numberOfLines={1}
                    >
                      {s.customer}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        writingDirection,
                      }}
                      numberOfLines={1}
                    >
                      {formatFieldOpsTemplate(
                        copy.returnedStopMeta,
                        {
                          id: s.id,
                          parcels: formatParcelCount(s.parcels, displayLocale, copy),
                        },
                        displayLocale,
                      )}
                    </Text>
                  </FxCol>
                  <Text
                    style={{
                      fontSize: 10.5,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                    }}
                  >
                    {copy.returnedBadge}
                  </Text>
                </FxRow>
              ))}
            </FxCard>
          </FxCol>
        ) : null}

        {/* Same-context confirmation for the latest returned stop */}
        {props.latestReturn !== undefined && props.latestReturn !== null ? (
          <FxCard theme={theme} padding={MOBILE_V2_SPACING["3xl"]} accent>
            <FxRow gap={MOBILE_V2_SPACING.lg} align="flex-start">
              <View
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 10,
                  backgroundColor: theme.successSoft,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <FxIcon name="check" size={16} color={theme.success} />
              </View>
              <FxCol gap={MOBILE_V2_SPACING.sm} style={{ flex: 1, minWidth: 0 }}>
                <FxRow gap={MOBILE_V2_SPACING.sm} align="center" wrap>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                    }}
                  >
                    {copy.latestReturnSaved}
                  </Text>
                  <FxChip theme={theme} tone="success" dense>
                    {copy.returnedBadge}
                  </FxChip>
                </FxRow>
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                  numberOfLines={2}
                >
                  {formatFieldOpsTemplate(
                    copy.latestReturnSummary,
                    {
                      customer: props.latestReturn.customer,
                      returnedId: props.latestReturn.returnedId,
                      parcels: formatParcelCount(props.latestReturn.parcels, displayLocale, copy),
                    },
                    displayLocale,
                  )}
                </Text>
                <Text
                  style={{
                    fontSize: 10.5,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    writingDirection,
                  }}
                  numberOfLines={1}
                >
                  {formatFieldOpsTemplate(
                    copy.latestReturnDecision,
                    {
                      decisionId: shortFieldOpsId(props.latestReturn.decisionLogId),
                      stopId: shortFieldOpsId(props.latestReturn.stopId),
                    },
                    displayLocale,
                  )}
                </Text>
              </FxCol>
            </FxRow>
          </FxCard>
        ) : null}

        {/* Empty state */}
        {failed.length === 0 && returned.length === 0 ? (
          <FxCard theme={theme} padding={20}>
            <FxCol gap={MOBILE_V2_SPACING.md} style={{ alignItems: "center" }}>
              <View
                style={{
                  width: 48,
                  height: 48,
                  borderRadius: 14,
                  backgroundColor: theme.successSoft,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <FxIcon name="check" size={22} color={theme.success} />
              </View>
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.emptyTitle}
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  textAlign: "center",
                  writingDirection,
                }}
              >
                {copy.emptyBody}
              </Text>
            </FxCol>
          </FxCard>
        ) : null}

        {/* Divider + cash drop */}
        <View style={{ height: 1, backgroundColor: theme.border, marginVertical: 4 }} />
        <FxButton
          theme={theme}
          variant="soft"
          full
          icon="cash"
          onPress={props.onCashDropPress}
          accessibilityLabel={copy.openCashDropA11y}
        >
          {formatFieldOpsTemplate(copy.cashDropCta, { amount: codAmountLabel }, displayLocale)}
        </FxButton>
      </ScrollView>
    </View>
  );
}
