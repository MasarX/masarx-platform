// Mobile V2 Today (start) screen — pixel-faithful port of design source
// flow-today.jsx ScrToday. Driver home with shift progress hero + SLA
// risk banner + Continue card pointing at the active stop.
// Reference: docs/ops/evidence/2026-05-10/mobile-v2/reference/01-start.png

import * as React from "react";
import { Pressable, ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import Svg, { Circle } from "react-native-svg";

import { getStrings, resolveLocaleCode, selectFieldOpsPluralForm } from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import { FxButton, FxCard, FxChip, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { formatMobileV2Amount, formatMobileV2CurrencyCompact, formatMobileV2Number, formatMobileV2UnrecordedCod, type MobileV2CodTotal } from "./mobile-v2-ops-helpers";
import {
  MOBILE_V2_DIMENSIONS,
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

export interface MobileV2TodayPreShiftBlocker {
  readonly key: string;
  readonly title: string;
}

export interface MobileV2TodayActiveStop {
  readonly id: string;
  readonly seq: number;
  readonly customer: string;
  readonly address: string;
  readonly sla: string;
  readonly cod: number;
  /** The server-resolved stop currency. Null means unrecorded. */
  readonly codCurrency?: string | null;
  readonly fragile: boolean;
  /** Omitted when the live route read carries no parcel count. */
  readonly parcels?: number;
}

export interface MobileV2TodayScreenProps {
  readonly theme: MobileV2Theme;
  /** Display locale; picks the catalog for every label (English by default). */
  readonly locale?: string;
  readonly done: number;
  readonly total: number;
  readonly pending: number;
  readonly failed: number;
  readonly slaRisk: number;
  readonly etaFinish: string;
  /** `null` when no live distance is known; the screen shows a dash. */
  readonly distanceKm: number | null;
  /** COD due in `codCurrency`; `null` when open stops mix currencies (see `codTotals`). */
  readonly codExpected: number | null;
  readonly codCurrency: string | null;
  readonly codUnrecordedCount?: number;
  /** #600: one COD total per currency, present only when open stops mix currencies. */
  readonly codTotals?: ReadonlyArray<MobileV2CodTotal>;
  readonly blockers: ReadonlyArray<MobileV2TodayPreShiftBlocker>;
  readonly activeStop: MobileV2TodayActiveStop | null;
  /** The break row while a shift is open. */
  readonly breakEntry?: React.ReactNode;
  readonly onOpenPreShift?: () => void;
  readonly onOptimizeRoute?: () => void;
  readonly onContinueStop?: (stopId: string) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** The Today values one route read supplies (#600: live, or the showcase fixture). */
export type MobileV2TodaySummary = Pick<
  MobileV2TodayScreenProps,
  "done" | "total" | "pending" | "failed" | "slaRisk" | "etaFinish" | "distanceKm" | "codExpected" | "codCurrency" | "codTotals" | "codUnrecordedCount" | "activeStop"
>;

export function MobileV2TodayScreen(props: MobileV2TodayScreenProps): React.ReactElement {
  const { theme } = props;
  const strings = getStrings(resolveLocaleCode(props.locale));
  const t = strings.today;
  const pct = props.total > 0 ? Math.round((props.done / props.total) * 100) : 0;
  const circumference = 2 * Math.PI * 26;
  const dashLen = (pct / 100) * circumference;
  const locale = props.locale ?? "en";
  const activeCodCurrency = props.activeStop?.codCurrency ?? null;
  const hasExcludedCod = (props.codUnrecordedCount ?? 0) > 0;
  const codAmounts =
    props.codExpected === null
      ? (props.codTotals ?? []).map((t) => formatMobileV2CurrencyCompact(t.amount, t.currency, { locale }))
      : props.codCurrency !== null
        ? [formatMobileV2CurrencyCompact(props.codExpected, props.codCurrency, { locale })]
        : [hasExcludedCod ? "—" : formatMobileV2Amount(props.codExpected, locale)];

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={{ padding: MOBILE_V2_SPACING["4xl"], rowGap: MOBILE_V2_SPACING["3xl"], paddingBottom: 96 }}>
        {/* Pre-shift gate banner */}
        {props.blockers.length > 0 ? (
          <Pressable
            onPress={props.onOpenPreShift}
            accessibilityRole="button"
            accessibilityLabel={t.openPreShift}
          >
            <View
              style={{
                backgroundColor: theme.warningSoft,
                borderColor: theme.warning,
                borderWidth: 1,
                borderRadius: MOBILE_V2_RADII.card,
                padding: MOBILE_V2_SPACING["3xl"],
                flexDirection: "row",
                alignItems: "flex-start",
                columnGap: MOBILE_V2_SPACING.lg,
              }}
            >
              <FxIcon name="alert" size={20} color={theme.warning} />
              <FxCol gap={2} style={{ flex: 1 }}>
                <Text style={{ fontSize: 13, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold, color: theme.warning, fontFamily: MOBILE_V2_FONT_SANS }}>
                  {t.preShiftNeeded.replace("{count}", formatMobileV2Number(props.blockers.length, props.locale))}
                </Text>
                <Text style={{ fontSize: 11.5, color: theme.warning, opacity: 0.85, fontFamily: MOBILE_V2_FONT_SANS }}>
                  {props.blockers.map((b) => b.title).join(" · ")}
                </Text>
              </FxCol>
              <FxIcon name="chevron-right" size={18} color={theme.warning} />
            </View>
          </Pressable>
        ) : null}

        {/* Hero progress on chrome */}
        <View
          style={{
            backgroundColor: theme.chrome,
            borderRadius: MOBILE_V2_RADII.card,
            padding: MOBILE_V2_SPACING["3xl"],
          }}
        >
          <FxRow justify="space-between" align="flex-start">
            <FxCol gap={4} style={{ flex: 1 }}>
              <Text style={{ fontSize: 11, color: theme.onChrome, opacity: 0.7, letterSpacing: 0.6, textTransform: "uppercase", fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold, fontFamily: MOBILE_V2_FONT_SANS }}>
                {t.title}
              </Text>
              {/* Single LTR-pinned fraction run so Arabic RTL keeps
                  done/total order instead of mirroring a split flex row (#1960). */}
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
                {formatMobileV2Number(props.done, props.locale)}
                <Text style={{ color: theme.onChrome, opacity: 0.5 }}>
                  /{formatMobileV2Number(props.total, props.locale)}
                </Text>
              </FxLtrText>
              <Text style={{ fontSize: 12, color: theme.onChrome, opacity: 0.7, fontFamily: MOBILE_V2_FONT_SANS }}>
                {t.pendingFailed
                  .replace("{pending}", () => selectFieldOpsPluralForm(t, "pendingCount", locale, props.pending).replace("{count}", () => formatMobileV2Number(props.pending, props.locale)))
                  .replace("{failed}", () => selectFieldOpsPluralForm(t, "failedCount", locale, props.failed).replace("{count}", () => formatMobileV2Number(props.failed, props.locale)))}
              </Text>
            </FxCol>

            <View
              style={{
                width: MOBILE_V2_DIMENSIONS.progressRing,
                height: MOBILE_V2_DIMENSIONS.progressRing,
                position: "relative",
              }}
            >
              <Svg width={64} height={64} viewBox="0 0 64 64">
                <Circle cx={32} cy={32} r={26} fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth={6} />
                <Circle
                  cx={32}
                  cy={32}
                  r={26}
                  fill="none"
                  stroke={theme.accent}
                  strokeWidth={6}
                  strokeDasharray={`${dashLen} ${circumference}`}
                  strokeLinecap="round"
                  transform="rotate(-90 32 32)"
                />
              </Svg>
              <View
                style={{
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  left: 0,
                  right: 0,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 14,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    color: theme.onChrome,
                  }}
                >
                  {formatMobileV2Number(pct, props.locale)}%
                </Text>
              </View>
            </View>
          </FxRow>

          <View
            style={{
              height: 1,
              backgroundColor: "rgba(255,255,255,0.1)",
              marginVertical: MOBILE_V2_SPACING["2xl"],
            }}
          />

          {/* #1300: the stats wrap to a second line when they do not fit (WCAG 1.4.10 at 320 dp). */}
          <FxRow gap={MOBILE_V2_SPACING["4xl"]} align="flex-start" wrap>
            <FxCol gap={2}>
              <Text style={{ fontSize: 10, color: theme.onChrome, opacity: 0.6, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold, letterSpacing: 0.6, textTransform: "uppercase", fontFamily: MOBILE_V2_FONT_SANS }}>
                {t.etaFinish}
              </Text>
              <Text style={{ fontSize: 14, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold, fontFamily: MOBILE_V2_FONT_MONO, color: theme.onChrome }}>
                {props.etaFinish === "" ? "—" : props.etaFinish}
              </Text>
            </FxCol>
            <FxCol gap={2}>
              <Text style={{ fontSize: 10, color: theme.onChrome, opacity: 0.6, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold, letterSpacing: 0.6, textTransform: "uppercase", fontFamily: MOBILE_V2_FONT_SANS }}>
                {strings.stop.distance}
              </Text>
              <Text style={{ fontSize: 14, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold, fontFamily: MOBILE_V2_FONT_MONO, color: theme.onChrome }}>
                {props.distanceKm === null ? "—" : strings.stop.distanceKm.replace("{km}", formatMobileV2Number(props.distanceKm, props.locale))}
              </Text>
            </FxCol>
            {/* Shrinks to the line width so its amounts wrap instead of running past the edge. */}
            <FxCol gap={2} style={{ flexShrink: 1 }}>
              <Text style={{ fontSize: 10, color: theme.onChrome, opacity: 0.6, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold, letterSpacing: 0.6, textTransform: "uppercase", fontFamily: MOBILE_V2_FONT_SANS }}>
                {t.codDue}
              </Text>
              {/* One item per currency total, so a line breaks between amounts, never inside one.
                  The row keeps LTR order in Arabic, as the joined line did, so each "·" sits between two amounts. */}
              <FxRow gap={MOBILE_V2_SPACING.lg} wrap style={{ direction: "ltr" }}>
                {codAmounts.map((amount, i) => (
                  // Pin LTR so the strong-RTL rial sign ﷼ (U+FDFC) cannot
                  // flip the amount to symbol-first on web or native.
                  <FxLtrText
                    key={amount}
                    style={{ fontSize: 14, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold, fontFamily: MOBILE_V2_FONT_MONO, color: theme.onChrome }}
                  >
                    {i < codAmounts.length - 1 ? `${amount} ·` : amount}
                  </FxLtrText>
                ))}
              </FxRow>
            </FxCol>
          </FxRow>
          {hasExcludedCod ? (
            <Text style={{ color: theme.onChrome, fontSize: MOBILE_V2_TYPE_SIZES.body, marginTop: MOBILE_V2_SPACING.md }}>
              {t.codExcluded}
            </Text>
          ) : null}
        </View>

        {props.breakEntry}

        {/* SLA risk banner */}
        {props.slaRisk > 0 ? (
          <View
            style={{
              backgroundColor: theme.warningSoft,
              borderColor: theme.warning,
              borderWidth: 1,
              borderRadius: MOBILE_V2_RADII.card,
              padding: MOBILE_V2_SPACING["3xl"],
              flexDirection: "row",
              alignItems: "center",
              columnGap: MOBILE_V2_SPACING.lg,
            }}
          >
            <FxIcon name="alert" size={18} color={theme.warning} />
            <FxCol gap={2} style={{ flex: 1 }}>
              <Text style={{ fontSize: 13, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold, color: theme.warning, fontFamily: MOBILE_V2_FONT_SANS }}>
                {selectFieldOpsPluralForm(t, "slaRisk", resolveLocaleCode(props.locale), props.slaRisk).replace("{count}", formatMobileV2Number(props.slaRisk, props.locale))}
              </Text>
              <Text style={{ fontSize: 11.5, color: theme.warning, opacity: 0.85, fontFamily: MOBILE_V2_FONT_SANS }}>
                {t.resequenceHint}
              </Text>
            </FxCol>
            <FxButton theme={theme} variant="soft" size="sm" iconRight="arrow-right" onPress={props.onOptimizeRoute}>
              {t.fix}
            </FxButton>
          </View>
        ) : null}

        {/* Continue card */}
        {props.activeStop !== null ? (
          <Pressable
            onPress={() => props.onContinueStop?.(props.activeStop!.id)}
            accessibilityRole="button"
            accessibilityLabel={t.continueA11y.replace("{seq}", formatMobileV2Number(props.activeStop.seq, props.locale))}
          >
            <FxCard theme={theme} accent>
              <FxRow justify="space-between">
                <Text
                  style={{
                    fontSize: 10,
                    color: theme.accent,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    letterSpacing: 0.6,
                    textTransform: "uppercase",
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {t.continueStop.replace("{seq}", formatMobileV2Number(props.activeStop.seq, props.locale))}
                </Text>
                <FxIcon name="arrow-right" size={18} color={theme.accent} />
              </FxRow>
              <Text
                style={{
                  fontSize: 16,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  marginTop: MOBILE_V2_SPACING.md,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {props.activeStop.customer}
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: theme.muted,
                  marginTop: 2,
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {props.activeStop.address}
              </Text>
              <FxRow gap={MOBILE_V2_SPACING.md} wrap style={{ marginTop: MOBILE_V2_SPACING.lg }}>
                <FxChip theme={theme} tone="neutral" dense mono>
                  {t.sla.replace("{sla}", () => props.activeStop!.sla)}
                </FxChip>
                {props.activeStop.cod > 0 ? (
                  <FxChip theme={theme} tone={activeCodCurrency === null ? "warning" : "accent"} icon="cash" dense mono>
                    {activeCodCurrency === null ? formatMobileV2UnrecordedCod(props.activeStop.cod, locale)
                      : formatMobileV2CurrencyCompact(props.activeStop.cod, activeCodCurrency, { locale })}
                  </FxChip>
                ) : null}
                {props.activeStop.fragile ? (
                  <FxChip theme={theme} tone="info" icon="package" dense>
                    {t.fragile}
                  </FxChip>
                ) : null}
                {props.activeStop.parcels !== undefined ? (
                  <FxChip theme={theme} tone="neutral" dense mono>
                    {t.parcels.replace("{count}", formatMobileV2Number(props.activeStop.parcels, props.locale))}
                  </FxChip>
                ) : null}
              </FxRow>
              {props.activeStop.cod > 0 && activeCodCurrency === null ? (
                <Text style={{ color: theme.ink, fontSize: MOBILE_V2_TYPE_SIZES.body, marginTop: MOBILE_V2_SPACING.sm }}>
                  {strings.pod.currencyRecovery}
                </Text>
              ) : null}
            </FxCard>
          </Pressable>
        ) : null}
      </ScrollView>
    </View>
  );
}
