// Mobile V2 COD Ledger screen — pixel-faithful port of design source
// flow-pod.jsx ScrCOD. Driver inspects collected vs expected cash with a
// chrome hero (Collected / Expected / Variance trio), a per-stop ledger
// list keyed by paid/pending state, and a primary "Hand over to cashier"
// CTA. All amounts arrive as props (resolver output); the screen formats
// via formatMobileV2CurrencyCompact so no currency symbol is hardcoded.

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { StatusAnnouncer, statusAnnouncementProps } from "./mobile-status-announcement";
import { formatFieldOpsSubmittedTime, getStrings, resolveDirectionForLocale, resolveLocaleCode } from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import { FxButton, FxCard, FxCol, FxRow, FxSectionHead, FxStatusDot } from "./mobile-v2-primitives";
import type { MobileV2CashDropLastDrop } from "./mobile-v2-cash-drop-screen";
import {
  formatMobileV2Amount,
  formatMobileV2CurrencyCompact,
  MOBILE_V2_LEGACY_CASH_DROP_CURRENCY,
  resolveSavedCashDropLines,
  totalMobileV2CodByCurrency,
} from "./mobile-v2-ops-helpers";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2CodStopState = "pending" | "paid";

export interface MobileV2CodLedgerStop {
  readonly id: string;
  /** Sequence number within the route (e.g. "stop 17"). */
  readonly seq: number;
  readonly customer: string;
  /** Amount due in `currency`. */
  readonly amount: number;
  /** Null is an unrecorded currency. Showcase rows may use the fixture currency. */
  readonly currency?: string | null;
  readonly state: MobileV2CodStopState;
}

/** #600: the ledger hero values for one currency. */
export interface MobileV2CodLedgerCurrencyTotals {
  readonly currency: string;
  readonly collected: number;
  readonly expected: number;
  readonly armedExpected: number;
}

/**
 * #600: ledger totals per recorded currency. Collected and armed expected are the paid
 * stops. Different currencies are never added together.
 */
export function projectMobileV2CodLedgerTotals(
  stops: ReadonlyArray<MobileV2CodLedgerStop>,
  currency: string | null,
): ReadonlyArray<MobileV2CodLedgerCurrencyTotals> {
  const entry = (s: MobileV2CodLedgerStop) => ({
    currency: s.currency === undefined ? currency : s.currency,
    amount: s.amount,
  });
  const paid = totalMobileV2CodByCurrency(stops.filter((s) => s.state === "paid").map(entry));
  return Object.freeze(
    totalMobileV2CodByCurrency(stops.map(entry)).map((t) => {
      const collected = paid.find((p) => p.currency === t.currency)?.amount ?? 0;
      return Object.freeze({ currency: t.currency, collected, expected: t.amount, armedExpected: collected });
    }),
  );
}

export interface MobileV2CodLedgerScreenProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly timeZone?: string | null;
  /** Cash actually collected so far (sum of paid stops). */
  readonly collected: number;
  /**
   * Total expected for the whole route (sum of every COD stop). Drives
   * the headline "Expected" tile and the subtitle total — this is the
   * driver's end-of-day target.
   */
  readonly expected: number;
  /**
   * Cash *that should have been collected by now* given the stops the
   * driver has completed. Variance is computed against this, not the
   * total `expected`, so the driver sees variance=0 (green) at the
   * start of the day and only sees red when actual collected ≠ what
   * completed stops imply. Defaults to 0 (no completed stops yet).
   * Design canvas equivalent: `state.cod.expected`.
   */
  readonly armedExpected?: number;
  /**
   * #600: one entry per currency, set only when the stops mix currencies.
   * The hero then shows one line per currency instead of `collected`,
   * `expected` and `armedExpected`.
   */
  readonly codTotals?: ReadonlyArray<MobileV2CodLedgerCurrencyTotals>;
  readonly stops: ReadonlyArray<MobileV2CodLedgerStop>;
  readonly lastHandoff?: MobileV2CashDropLastDrop | null;
  /** Recorded ISO currency code for the single-currency summary. */
  readonly currency?: string | null;
  readonly hasUnrecordedCash?: boolean;
  readonly onHandOver?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2CodLedgerScreen(
  props: MobileV2CodLedgerScreenProps,
): React.ReactElement {
  const { theme, collected, expected, stops } = props;
  const lastHandoff = props.lastHandoff ?? null;
  const lastHandoffCurrency = lastHandoff?.currency ?? MOBILE_V2_LEGACY_CASH_DROP_CURRENCY;
  const currency = props.currency ?? null;
  const unrecorded = stops.filter((stop) => stop.amount > 0 && (stop.currency === null || (stop.currency === undefined && currency === null)));
  const unrecordedPaid = props.hasUnrecordedCash === true || unrecorded.some((stop) => stop.state === "paid");
  const locale = resolveLocaleCode(props.locale);
  const strings = getStrings(locale);
  // Digits follow the full display locale (ar-AE Latin, ar-SA Arabic-Indic); the language picks only the catalog.
  const displayLocale = props.locale ?? locale;
  const amount = (value: number) => formatMobileV2Amount(value, displayLocale);
  const money = (value: number, code: string | null | undefined, exact = false) => formatMobileV2CurrencyCompact(value, code, { locale: displayLocale, exact });
  const signed = (value: number, code?: string) =>
    (value > 0 ? "+" : "") + (code === undefined ? amount(value) : money(value, code));
  const copy = strings.codLedgerCard;
  const savedHandoff = lastHandoff === null ? null : resolveSavedCashDropLines(
    lastHandoff, formatFieldOpsSubmittedTime(lastHandoff.submittedAt, displayLocale, props.timeZone), displayLocale,
  );
  // Variance compares against the *armed* expected (cash that completed
  // stops imply you should hold), not the route total. At day start the
  // armed value is 0, so variance=0 (green/success) — the driver only
  // sees a signed value when actual collected diverges from what their
  // completed stops imply. Matches design canvas ScrCOD semantics.
  const armedExpected = props.armedExpected ?? 0;
  const variance = collected - armedExpected;
  // #600: mixed currencies get one hero line per currency, never a sum.
  const mixed = (props.codTotals?.length ?? 0) > 1;
  const heroLines = mixed
    ? (props.codTotals ?? []).map((t) => {
        const v = t.collected - t.armedExpected;
        return {
          key: t.currency,
          collected: money(t.collected, t.currency),
          expected: money(t.expected, t.currency),
          variance: signed(v, t.currency),
        };
      })
    : [{ key: currency ?? "total", collected: amount(collected), expected: amount(expected), variance: signed(variance) }];
  type HeroLine = (typeof heroLines)[number];
  const renderHeroValues = (pick: (l: HeroLine) => string, style: (l: HeroLine) => TextStyle, ltr = mixed) =>
    heroLines.map((l) => (
      <Text
        key={l.key}
        // Pin each currency run, and every signed variance, LTR as the
        // per-stop amount does, so RTL cannot move the sign or the code.
        // @ts-expect-error — `dir` is a valid RN-Web Text prop.
        dir={ltr ? "ltr" : undefined}
        style={{ fontSize: mixed ? 16 : 24, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold, fontFamily: MOBILE_V2_FONT_MONO, ...style(l) }}
      >
        {pick(l)}
      </Text>
    ));

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
        }}
      >
        {/* In-body header strip stripped — the gallery / host ScreenShell now
            renders the title ("COD ledger") and subtitle (cash stops count +
            expected total) via FxAppBar. */}

        {/* Chrome hero: Collected / Expected / Variance */}
        <View
          style={{
            backgroundColor: theme.chrome,
            borderRadius: 14,
            padding: 14,
          }}
        >
          <FxRow gap={20} align="flex-start">
            <FxCol gap={MOBILE_V2_SPACING.xs}>
              <Text
                style={{
                  fontSize: 10,
                  color: theme.onChrome,
                  opacity: 0.6,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {strings.codLedger.collected}
              </Text>
              {renderHeroValues((l) => l.collected, () => ({ color: theme.onChrome }))}
            </FxCol>
            <FxCol gap={MOBILE_V2_SPACING.xs}>
              <Text
                style={{
                  fontSize: 10,
                  color: theme.onChrome,
                  opacity: 0.6,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {strings.codLedger.expected}
              </Text>
              {renderHeroValues((l) => l.expected, () => ({ color: theme.onChrome, opacity: 0.7 }))}
            </FxCol>
            <FxCol gap={MOBILE_V2_SPACING.xs}>
              <Text
                style={{
                  fontSize: 10,
                  color: theme.onChrome,
                  opacity: 0.6,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {strings.codLedger.variance}
              </Text>
              {/* onChrome passes 4.5:1 in every theme; light success and warning
                  do not (#1110). The sign carries over, short or balanced. */}
              {renderHeroValues((l) => l.variance, () => ({ color: theme.onChrome }), true)}
            </FxCol>
          </FxRow>
        </View>

        {/* Latest backend handoff readback */}
        {lastHandoff !== null && savedHandoff !== null ? (
          <FxCard theme={theme} padding={14} style={{ marginTop: MOBILE_V2_SPACING.lg }}>
            <FxCol gap={MOBILE_V2_SPACING.md}>
              <FxRow justify="space-between" align="flex-start" gap={MOBILE_V2_SPACING.lg}>
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 10,
                      color: theme.muted,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      letterSpacing: 0.6,
                      textTransform: "uppercase",
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                  >
                    {copy.handoffSaved}
                  </Text>
                  <Text
                    style={{
                      fontSize: 13,
                      color: theme.ink,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                  >
                    {savedHandoff.state}
                  </Text>
                </FxCol>
                <Text
                  style={{
                    fontSize: 18,
                    color: theme.ink,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    writingDirection: "ltr",
                  }}
                  // @ts-expect-error RN Web Text supports dir.
                  dir="ltr"
                >
                  {money(lastHandoff.actualSar, lastHandoffCurrency, true)}
                </Text>
              </FxRow>
              <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.md}>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {strings.codLedger.expected}{" "}
                  <Text
                    style={{ writingDirection: "ltr" }}
                    // @ts-expect-error RN Web Text supports dir.
                    dir="ltr"
                  >
                    {money(lastHandoff.expectedSar, lastHandoffCurrency, true)}
                  </Text>
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    color: lastHandoff.varianceSar === 0 ? theme.success : theme.warning,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {strings.codLedger.variance} {formatMobileV2Amount(lastHandoff.varianceSar, displayLocale, { exact: true, signDisplay: "exceptZero" })}
                </Text>
              </FxRow>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {savedHandoff.decision}
              </Text>
            </FxCol>
          </FxCard>
        ) : null}

        {/* Per-stop ledger — design FxSectionHead carries its own
            "14px 16px 6px" inset (the impl primitive only has a small
            paddingVertical), so apply the design padding locally. */}
        <FxSectionHead
          theme={theme}
          label={copy.perStop}
          style={{ paddingTop: 14, paddingHorizontal: 16, paddingBottom: 6 }}
        />
        <View
          style={{
            backgroundColor: theme.border,
            borderRadius: 14,
            overflow: "hidden",
            rowGap: 1,
          }}
        >
          {stops.map((s) => {
            const isPaid = s.state === "paid";
            const stopCurrency = s.currency === undefined ? currency : s.currency;
            return (
              <View
                key={s.id}
                style={{
                  backgroundColor: theme.surface,
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  flexDirection: "row",
                  alignItems: "center",
                  columnGap: MOBILE_V2_SPACING.xl,
                }}
              >
                <FxStatusDot theme={theme} kind={isPaid ? "done" : "pending"} />
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                  >
                    {s.customer}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                  >
                    {/* A sequence number is an identifier: app digits, no grouping. */}
                    {copy.stopRef
                      .replace("{id}", () => s.id)
                      .replace("{seq}", () => formatMobileV2Amount(s.seq, displayLocale, { useGrouping: false }))}
                  </Text>
                </FxCol>
                <FxCol gap={2} style={{ alignItems: "flex-end", flexShrink: 1 }}>
                  <Text
                    // Pin the currency run LTR so the strong-RTL rial sign
                    // ﷼ (U+FDFC) cannot flip the amount to symbol-first.
                    // react-native-web forwards `dir` to the DOM node;
                    // RN's TextProps omits it, hence the @ts-expect-error.
                    // @ts-expect-error — `dir` is a valid RN-Web Text prop.
                    dir="ltr"
                    style={{
                      fontSize: 14,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      color: isPaid ? theme.success : theme.muted,
                      fontFamily: MOBILE_V2_FONT_MONO,
                    }}
                  >
                    {money(s.amount, stopCurrency, true)}
                  </Text>
                  {stopCurrency === null ? (
                    <Text style={{ color: theme.muted, writingDirection: resolveDirectionForLocale(locale) }}>
                      {strings.eor.cashUnassigned}
                    </Text>
                  ) : null}
                </FxCol>
              </View>
            );
          })}
        </View>

      </ScrollView>
      {/* Primary CTA — pinned footer. The design ScrCOD artboard shows
          the CTA fully visible above the bottom tab bar; an in-scroll
          CTA was being occluded by BottomTabs once the ledger filled
          the frame. Pinning it as a sibling of the ScrollView keeps it
          reachable regardless of ledger length. */}
      <View
        style={{
          paddingHorizontal: MOBILE_V2_SPACING["4xl"],
          paddingTop: MOBILE_V2_SPACING["5xl"],
          paddingBottom: MOBILE_V2_SPACING["4xl"],
          backgroundColor: theme.bg,
        }}
      >
        {unrecorded.length > 0 || unrecordedPaid ? (
          <Text style={{ color: theme.ink, fontSize: MOBILE_V2_TYPE_SIZES.body, marginBottom: MOBILE_V2_SPACING.md }}>
            {strings.today.codExcluded} {unrecordedPaid
              ? strings.cashDrop.currencyRequiredToSign
              : strings.stop.collectionCurrencyRecovery}
          </Text>
        ) : null}
        {mixed ? (
          <FxCard
            theme={theme}
            padding={MOBILE_V2_SPACING.xl}
            style={{
              backgroundColor: theme.warningSoft,
              borderColor: theme.warning,
              marginBottom: MOBILE_V2_SPACING.lg,
            }}
          >
            <FxRow gap={MOBILE_V2_SPACING.lg} align="center">
              <FxIcon name="alert" size={16} color={theme.warning} />
              <Text
                testID="mobile-v2-cod-ledger-mixed-currency-notice"
                {...statusAnnouncementProps("assertive")}
                style={{
                  flex: 1,
                  minWidth: 0,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  fontSize: MOBILE_V2_TYPE_SIZES.body,
                  writingDirection: resolveDirectionForLocale(locale),
                }}
              >
                {getStrings(locale).liveReads.codMixedCurrencyHandover}
              </Text>
              <StatusAnnouncer message={getStrings(locale).liveReads.codMixedCurrencyHandover} />
            </FxRow>
          </FxCard>
        ) : null}
        <FxButton
          theme={theme}
          variant="success"
          full
          size="lg"
          icon="check-double"
          onPress={props.onHandOver}
          disabled={unrecordedPaid || (currency === null && !mixed)}
          accessibilityLabel={copy.handOverLabel}
        >
          {copy.handOver}
        </FxButton>
      </View>
    </View>
  );
}

/** Helpers exported for tests / preview wiring. */
export function computeMobileV2CodVariance(collected: number, expected: number): number {
  const safeCollected = Number.isFinite(collected) ? collected : 0;
  const safeExpected = Number.isFinite(expected) ? expected : 0;
  return safeCollected - safeExpected;
}
