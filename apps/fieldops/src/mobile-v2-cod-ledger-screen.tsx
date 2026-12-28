// Mobile V2 COD Ledger screen — pixel-faithful port of design source
// flow-pod.jsx ScrCOD. Driver inspects collected vs expected cash in one
// summary card (Collected / Expected / Left with a progress line), a list by
// stop keyed by paid/pending state, and a primary "Hand over to cashier"
// CTA. All amounts arrive as props (resolver output); the screen formats
// via formatMobileV2CurrencyCompact so no currency symbol is hardcoded.

import * as React from "react";
import {
  FlatList,
  Text as NativeText,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  StatusAnnouncer,
  statusAnnouncementProps,
} from "./mobile-status-announcement";
import {
  formatFieldOpsSubmittedTime,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import {
  FxButton,
  FxCard,
  FxCol,
  FxLtrText,
  FxRow,
} from "./mobile-v2-primitives";
import {
  AK_SCREEN,
  AkFigure,
  AkFooter,
  AkGroup,
  AkLabel,
  AkNote,
  AkRow,
  AkTile,
  akText,
} from "./mobile-v2-account-kit";
import type { MobileV2CashDropLastDrop } from "./mobile-v2-cash-drop-screen";
import {
  formatMobileV2Amount,
  formatMobileV2CurrencyCompact,
  isolateFieldOpsValue,
  MOBILE_V2_LEGACY_CASH_DROP_CURRENCY,
  resolveSavedCashDropLines,
  totalMobileV2CodByCurrency,
  type MobileV2CodHandover,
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
  const paid = totalMobileV2CodByCurrency(
    stops.filter((s) => s.state === "paid").map(entry),
  );
  return Object.freeze(
    totalMobileV2CodByCurrency(stops.map(entry)).map((t) => {
      const collected =
        paid.find((p) => p.currency === t.currency)?.amount ?? 0;
      return Object.freeze({
        currency: t.currency,
        collected,
        expected: t.amount,
        armedExpected: collected,
      });
    }),
  );
}

export interface MobileV2CodLedgerScreenProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly timeZone: string | null;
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
  /** Independent saved handoff readbacks per currency on mixed routes. */
  readonly lastHandoffs?: ReadonlyArray<MobileV2CashDropLastDrop>;
  /** Server-backed per-currency handover entries (one button per recorded currency on mixed routes). */
  readonly handoverOptions?: ReadonlyArray<MobileV2CodHandover>;
  /** Recorded ISO currency code for the single-currency summary. */
  readonly currency?: string | null;
  readonly hasUnrecordedCash?: boolean;
  readonly submitting?: boolean;
  readonly onHandOver?: (currency?: string) => void;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2CodLedgerScreen(
  props: MobileV2CodLedgerScreenProps,
): React.ReactElement {
  const { theme, collected, expected, stops } = props;
  const lastHandoff = props.lastHandoff ?? null;
  const savedHandoffs: ReadonlyArray<MobileV2CashDropLastDrop> =
    props.lastHandoffs !== undefined
      ? props.lastHandoffs
      : lastHandoff !== null
        ? [lastHandoff]
        : [];
  const currency = props.currency ?? null;
  const unrecorded = stops.filter(
    (stop) =>
      stop.amount > 0 &&
      (stop.currency === null ||
        (stop.currency === undefined && currency === null)),
  );
  const unrecordedPaid =
    props.hasUnrecordedCash === true ||
    unrecorded.some((stop) => stop.state === "paid");
  const locale = resolveLocaleCode(props.locale);
  const strings = getStrings(locale);
  // Digits follow the full display locale (ar-AE Latin, ar-SA Arabic-Indic); the language picks only the catalog.
  const displayLocale = props.locale ?? locale;
  const amount = (
    value: number,
    options?: Parameters<typeof formatMobileV2Amount>[2],
  ) => formatMobileV2Amount(value, displayLocale, options);
  const money = (
    value: number,
    code: string | null | undefined,
    exact = false,
    signDisplay?: Intl.NumberFormatOptions["signDisplay"],
  ) =>
    formatMobileV2CurrencyCompact(value, code, {
      locale: displayLocale,
      exact,
      signDisplay,
    });
  const signed = (value: number, code?: string) =>
    code === undefined
      ? amount(value, { signDisplay: "exceptZero" })
      : money(value, code, false, "exceptZero");
  const copy = strings.codLedgerCard;
  const savedHandoffEntries = savedHandoffs.map((drop) => ({
    drop,
    currency: drop.currency ?? MOBILE_V2_LEGACY_CASH_DROP_CURRENCY,
    lines: resolveSavedCashDropLines(
      drop,
      formatFieldOpsSubmittedTime(
        drop.submittedAt,
        displayLocale,
        props.timeZone,
      ),
      displayLocale,
    ),
  }));
  // Variance compares against the *armed* expected (cash that completed
  // stops imply you should hold), not the route total. At day start the
  // armed value is 0, so variance=0 (green/success) — the driver only
  // sees a signed value when actual collected diverges from what their
  // completed stops imply. Matches design canvas ScrCOD semantics.
  const armedExpected = props.armedExpected ?? 0;
  const variance = collected - armedExpected;
  // #600: mixed currencies get one hero line per currency, never a sum.
  const mixed = (props.codTotals?.length ?? 0) > 1;
  const handoverOptions: ReadonlyArray<MobileV2CodHandover> =
    unrecordedPaid
      ? []
      : props.handoverOptions !== undefined
        ? props.handoverOptions
        : mixed
          ? (props.codTotals ?? []).map((t) => ({
              currency: t.currency,
              amount: Math.max(0, Math.round(t.collected > 0 ? t.collected : t.expected)),
            }))
          : [];
  const showPerCurrencyHandover =
    !unrecordedPaid && (mixed || handoverOptions.length > 1) && handoverOptions.length > 1;
  const noHandoverAvailable =
    props.handoverOptions !== undefined && handoverOptions.length === 0;
  const heroLines = mixed
    ? (props.codTotals ?? []).map((t) => {
        const v = t.collected - t.armedExpected;
        return {
          key: t.currency,
          collected: money(t.collected, t.currency),
          expected: money(t.expected, t.currency),
          left: money(Math.max(0, t.expected - t.collected), t.currency),
          difference: v,
          variance: signed(v, t.currency),
        };
      })
    : [
        {
          key: currency ?? "total",
          collected: amount(collected),
          expected: amount(expected),
          left: amount(Math.max(0, expected - collected)),
          difference: variance,
          variance: signed(variance),
        },
      ];
  const differences = heroLines.filter((line) => line.difference !== 0);
  const direction = resolveDirectionForLocale(locale);
  const text = akText(theme, direction);
  type HeroLine = (typeof heroLines)[number];
  const renderHeroValues = (
    pick: (l: HeroLine) => string,
    style: (l: HeroLine) => TextStyle,
    ltr = mixed,
  ) =>
    heroLines.map((l) => {
      const valueStyle: TextStyle = {
        fontSize: mixed ? 16 : 22,
        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
        fontFamily: MOBILE_V2_FONT_MONO,
        ...style(l),
      };
      // Pin each currency run, and every signed variance, LTR as the
      // per-stop amount does, so RTL cannot move the sign or the code.
      return ltr ? (
        <FxLtrText key={l.key} dir="ltr" style={valueStyle}>
          {pick(l)}
        </FxLtrText>
      ) : (
        <Text key={l.key} style={valueStyle}>
          {pick(l)}
        </Text>
      );
    });

  const renderStop = ({ item: s }: { item: MobileV2CodLedgerStop }) => {
    const isPaid = s.state === "paid";
    const stopCurrency = s.currency === undefined ? currency : s.currency;
    const seq = formatMobileV2Amount(s.seq, displayLocale, {
      useGrouping: false,
    });
    return (
        <AkRow
          theme={theme}
          dir={direction}
          leading={
            <AkTile
              theme={theme}
              size={36}
              tone={isPaid ? "success" : "neutral"}
            >
              {seq}
            </AkTile>
          }
          title={s.customer}
          sub={copy.stopRef
            .replace("{id}", () => s.id)
            .replace("{seq}", () => seq)}
          right={
            <FxCol gap={2} style={{ alignItems: "flex-end", flexShrink: 1 }}>
              <FxLtrText style={{ ...text.value, fontSize: 15 }}>
                {money(s.amount, stopCurrency, true)}
              </FxLtrText>
              <Text
                style={{
                  ...text.sub,
                  fontSize: 12,
                  color: isPaid ? theme.success : theme.muted,
                }}
              >
                {stopCurrency === null
                  ? strings.eor.cashUnassigned
                  : isPaid
                    ? copy.stopCollected
                    : copy.stopToCollect}
              </Text>
            </FxCol>
          }
        />
    );
  };

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <FlatList
        data={stops}
        renderItem={renderStop}
        keyExtractor={(item) => item.id}
        getItemLayout={(_, index) => ({ length: 56, offset: 56 * index, index })}
        initialNumToRender={12}
        maxToRenderPerBatch={12}
        windowSize={9}
        removeClippedSubviews
        contentContainerStyle={AK_SCREEN}
        ListHeaderComponent={
          <>
            <AkGroup theme={theme}>
              <View style={{ padding: 14, rowGap: 12 }}>
                <FxRow gap={20} align="flex-start" wrap>
                  <AkFigure
                    theme={theme}
                    dir={direction}
                    label={strings.codLedger.collected}
                  >
                    {renderHeroValues(
                      (l) => l.collected,
                      () => ({ color: theme.ink }),
                    )}
                  </AkFigure>
                  <AkFigure
                    theme={theme}
                    dir={direction}
                    label={strings.codLedger.expected}
                  >
                    {renderHeroValues(
                      (l) => l.expected,
                      () => ({ color: theme.muted }),
                    )}
                  </AkFigure>
                  <AkFigure
                    theme={theme}
                    dir={direction}
                    label={strings.codLedger.left}
                  >
                    {renderHeroValues(
                      (l) => l.left,
                      () => ({ color: theme.warning }),
                    )}
                  </AkFigure>
                </FxRow>
                {mixed || expected <= 0 ? null : (
                  <View
                    style={{
                      height: 5,
                      borderRadius: 3,
                      backgroundColor: theme.borderStrong,
                      overflow: "hidden",
                    }}
                  >
                    <View
                      style={{
                        height: "100%",
                        width: `${Math.min(100, Math.max(0, (collected / expected) * 100))}%`,
                        backgroundColor: theme.accent,
                      }}
                    />
                  </View>
                )}
                {/* Shown only when the cash held is not what the finished stops add up to. */}
                {differences.map((line) => (
                  <FxRow key={line.key} justify="space-between" align="center">
                    <Text style={text.sub}>{strings.codLedger.variance}</Text>
                    <FxLtrText
                      dir="ltr"
                      style={{
                        ...text.value,
                        fontSize: 16,
                        color: theme.warning,
                      }}
                    >
                      {line.variance}
                    </FxLtrText>
                  </FxRow>
                ))}
              </View>
            </AkGroup>

            {/* Latest backend handoff readback(s) */}
            {savedHandoffEntries.length > 0 ? (
              <AkGroup theme={theme}>
                {savedHandoffEntries.map(({ drop, currency: dropCurrency, lines }) => (
                  <AkRow
                    key={`${dropCurrency}-${drop.decisionLogId}`}
                    testID={`mobile-v2-cod-ledger-handoff-${dropCurrency}`}
                    theme={theme}
                    dir={direction}
                    icon="check"
                    tone="success"
                    title={copy.handoffSaved}
                    sub={lines.state}
                    right={
                      <FxLtrText dir="ltr" style={{ ...text.value, fontSize: 16 }}>
                        {money(drop.actualSar, dropCurrency, true)}
                      </FxLtrText>
                    }
                    below={
                      <>
                        <Text style={text.sub}>
                          {strings.codLedger.expected}{" "}
                          <FxLtrText dir="ltr">
                            {money(drop.expectedSar, dropCurrency, true)}
                          </FxLtrText>
                        </Text>
                        <Text
                          style={{
                            ...text.sub,
                            color:
                              drop.varianceSar === 0
                                ? theme.success
                                : theme.warning,
                          }}
                        >
                          {strings.codLedger.variance}{" "}
                          {amount(drop.varianceSar, {
                            exact: true,
                            signDisplay: "exceptZero",
                          })}
                        </Text>
                        <Text style={{ ...text.sub, fontSize: 12 }}>
                          {lines.decision}
                        </Text>
                      </>
                    }
                  />
                ))}
              </AkGroup>
            ) : null}

            {stops.length === 0 ? null : (
              <AkLabel theme={theme} dir={direction}>
                {copy.perStop}
              </AkLabel>
            )}
          </>
        }
      />
      <AkFooter theme={theme}>
        {unrecorded.length > 0 || unrecordedPaid ? (
          <AkNote theme={theme} dir={direction} icon="alert" tone="warning">
            {strings.today.codExcluded}{" "}
            {unrecordedPaid
              ? strings.cashDrop.currencyRequiredToSign
              : strings.stop.collectionCurrencyRecovery}
          </AkNote>
        ) : null}
        {mixed && !unrecordedPaid ? (
          <FxCard
            theme={theme}
            padding={MOBILE_V2_SPACING.xl}
            style={{
              backgroundColor: theme.warningSoft,
              borderColor: theme.warning,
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
              <StatusAnnouncer
                message={getStrings(locale).liveReads.codMixedCurrencyHandover}
              />
            </FxRow>
          </FxCard>
        ) : null}
        {showPerCurrencyHandover ? (
          handoverOptions.map((entry) => {
            const formatted = isolateFieldOpsValue(money(entry.amount, entry.currency));
            const buttonText = copy.handOverCurrency.replace("{amount}", () => formatted);
            const buttonLabel = copy.handOverCurrencyLabel.replace("{amount}", () => formatted);
            return (
              <FxButton
                key={entry.currency}
                testID={`mobile-v2-cod-ledger-handover-${entry.currency}`}
                theme={theme}
                variant="primary"
                full
                size="lg"
                icon="cash"
                onPress={() => props.onHandOver?.(entry.currency)}
                disabled={props.submitting === true}
                accessibilityLabel={buttonLabel}
              >
                {buttonText}
              </FxButton>
            );
          })
        ) : (
          <FxButton
            theme={theme}
            variant="primary"
            full
            size="lg"
            icon="cash"
            onPress={() => props.onHandOver?.()}
            disabled={unrecordedPaid || noHandoverAvailable || (currency === null && !mixed) || props.submitting === true}
            accessibilityLabel={copy.handOverLabel}
          >
            {copy.handOver}
          </FxButton>
        )}
      </AkFooter>
    </View>
  );
}

/** Helpers exported for tests / preview wiring. */
export function computeMobileV2CodVariance(
  collected: number,
  expected: number,
): number {
  const safeCollected = Number.isFinite(collected) ? collected : 0;
  const safeExpected = Number.isFinite(expected) ? expected : 0;
  return safeCollected - safeExpected;
}
