// Mobile V2 Wallet screen — pixel-faithful port of design source
// flow-network-extras.jsx ScrWallet. Driver pay + earnings view with
// chrome hero (today balance), 7-day bar chart, today's breakdown,
// and statement download CTA. Row-driven inputs (no hardcoded SAR values
// in the screen — caller supplies wallet, weekBars, breakdown from
// resolve_fieldops_wallet_v1).

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsDateTime,
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { FxButton, FxCard, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
  resolveMobileV2CurrencySymbol,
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

export interface MobileV2WalletBalance {
  readonly balanceSar: number;
  readonly weekToDateSar: number;
  readonly postsToBankLabel: string;
}

export interface MobileV2WalletWeekBar {
  /**
   * Short day label fallback (Sat/Sun/Mon/…) used when locale isn't
   * provided or when Intl.DateTimeFormat is unavailable on the runtime.
   */
  readonly day: string;
  /**
   * 0..6 weekday index (0=Sun, 1=Mon, …, 6=Sat). When present, the
   * screen renders the day label via Intl.DateTimeFormat(locale,
   * { weekday: "short" }) so Arabic/Urdu locales render localized
   * abbreviations instead of the English fallback.
   */
  readonly weekdayIndex?: number;
  readonly sar: number;
}

export interface MobileV2WalletBreakdownRow {
  readonly id: string;
  readonly label: string;
  readonly meta: string;
  readonly sar: number;
}

export interface MobileV2WalletWithdrawal {
  readonly decisionLogId: string;
  readonly requestId: string;
  readonly state: string;
  readonly amountSar: number;
  readonly requestedAt: string | null;
}

export interface MobileV2WalletScreenProps {
  readonly theme: MobileV2Theme;
  readonly wallet: MobileV2WalletBalance;
  readonly week: ReadonlyArray<MobileV2WalletWeekBar>;
  readonly breakdown: ReadonlyArray<MobileV2WalletBreakdownRow>;
  readonly latestWithdrawal?: MobileV2WalletWithdrawal | null;
  /** Optional BCP-47 locale; controls labels, numerals, and weekday formatting. */
  readonly locale?: string;
  /** Organization time zone (`me.timezone`) for withdrawal timestamps; UTC when null/omitted. */
  readonly timeZone?: string | null;
  /**
   * ISO currency code. Defaults to "SAR". Per AGENTS.md zero-hardcoding,
   * the currency symbol is resolved via formatMobileV2CurrencyCompact
   * keyed by this code.
   */
  readonly currency?: string;
  /**
   * Currency display mode for in-screen value suffixes.
   *
   * - `"symbol"` (default, legacy contract): uses the symbol resolved by
   *   `formatMobileV2CurrencyCompact` (e.g. SAR → "SAR"). Matches the
   *   row-driven canonical currency rendering used by the route / COD /
   *   today surfaces.
   * - `"code"`: prints the ISO code literal (e.g. "SAR"). Mirrors the
   *   design `ScrWallet` artboard which renders "SAR" plainly alongside
   *   the value rather than a currency symbol.
   */
  readonly currencyDisplay?: "symbol" | "code";
  readonly withdrawDisabled?: boolean;
  readonly onWithdrawPress?: () => void;
  readonly onStatementPress?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Resolve a weekday label for the wallet chart. When the row carries a
 * `weekdayIndex` (0=Sun..6=Sat) and Intl.DateTimeFormat is available,
 * format with `{ weekday: "short" }` so Arabic / Urdu / other locales
 * render localized abbreviations. Falls back to the row's literal
 * `day` string otherwise.
 */
export function resolveMobileV2WalletDayLabel(
  bar: MobileV2WalletWeekBar,
  locale: string | undefined,
): string {
  if (bar.weekdayIndex === undefined || locale === undefined) return bar.day;
  if (typeof Intl === "undefined" || typeof Intl.DateTimeFormat !== "function") {
    return bar.day;
  }
  const idx = ((bar.weekdayIndex % 7) + 7) % 7;
  // 2024-01-07 is a Sunday; offset by idx to land on the target weekday.
  const sundayUtc = new Date(Date.UTC(2024, 0, 7));
  sundayUtc.setUTCDate(sundayUtc.getUTCDate() + idx);
  try {
    return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(sundayUtc);
  } catch {
    return bar.day;
  }
}

const SECTION_HEAD_STYLE = {
  fontSize: 10,
  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
  letterSpacing: 0.8,
  textTransform: "uppercase" as const,
  fontFamily: MOBILE_V2_FONT_SANS,
  paddingHorizontal: MOBILE_V2_SPACING.sm,
};

function formatWalletWithdrawalState(
  state: string,
  copy: FieldOpsStrings["walletScreen"],
): string {
  const normalized = state.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized.length === 0) return copy.withdrawalStates.requested;
  if (Object.hasOwn(copy.withdrawalStates, normalized)) {
    return copy.withdrawalStates[normalized as keyof FieldOpsStrings["walletScreen"]["withdrawalStates"]];
  }
  return state.trim();
}

function formatWalletWithdrawalRequestedAt(
  value: string | null,
  displayLocale: string,
  timeZone: string | null,
  justNowLabel: string,
): string {
  if (value === null || value.trim().length === 0) return justNowLabel;
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return justNowLabel;
  return formatFieldOpsDateTime(value, displayLocale, timeZone);
}

export function MobileV2WalletScreen(props: MobileV2WalletScreenProps): React.ReactElement {
  const { theme, wallet, week, breakdown } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).walletScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const textAlign = writingDirection === "rtl" ? "right" : "left";
  const timeZone = props.timeZone ?? null;

  const latestWithdrawal = props.latestWithdrawal ?? null;
  const currency = props.currency ?? "SAR";
  const currencyDisplay = props.currencyDisplay ?? "symbol";
  const currencySuffix =
    currencyDisplay === "code"
      ? currency
      : resolveMobileV2CurrencySymbol(currency);
  const formatAmount = (n: number): string =>
    formatMobileV2CurrencyCompact(n, currency, {
      locale: displayLocale,
      currencyDisplay,
      grouped: currencyDisplay !== "code",
    });
  const maxSar = React.useMemo(() => {
    let m = 1;
    for (const w of week) {
      if (w.sar > m) m = w.sar;
    }
    return m;
  }, [week]);

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: 16,
          rowGap: 18,
          paddingBottom: 96,
        }}
      >
        {/* Chrome hero — Today balance + Withdraw */}
        <View
          style={{
            backgroundColor: theme.chrome,
            borderRadius: 22,
            padding: MOBILE_V2_SPACING["3xl"],
          }}
        >
          <FxRow justify="space-between" align="flex-start" gap={MOBILE_V2_SPACING.lg}>
            <FxCol gap={MOBILE_V2_SPACING.sm} style={{ flex: 1, minWidth: 0 }}>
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
                {copy.today}
              </Text>
              <FxRow
                gap={MOBILE_V2_SPACING.md}
                align="center"
                style={{ direction: "ltr", alignSelf: "flex-start" }}
              >
                <FxLtrText
                  style={{
                    fontSize: 36,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    color: theme.onChrome,
                    letterSpacing: -1,
                  }}
                >
                  {formatMobileV2Number(wallet.balanceSar, displayLocale)}
                </FxLtrText>
                <FxLtrText
                  style={{
                    fontSize: 14,
                    color: theme.onChrome,
                    opacity: 0.6,
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {currencySuffix}
                </FxLtrText>
              </FxRow>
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
                  copy.heroSubtitle,
                  {
                    postsToBank: wallet.postsToBankLabel,
                    amount: formatAmount(wallet.weekToDateSar),
                  },
                  displayLocale,
                )}
              </Text>
            </FxCol>
            <FxButton
              theme={theme}
              variant="primary"
              size="sm"
              icon="arrow-up-right"
              disabled={props.withdrawDisabled}
              onPress={props.onWithdrawPress}
              accessibilityLabel={copy.withdrawA11y}
            >
              {copy.withdraw}
            </FxButton>
          </FxRow>
        </View>

        {/* Latest withdrawal readback */}
        {latestWithdrawal !== null ? (
          <FxCard theme={theme} padding={14}>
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
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.latestWithdrawalHeading}
                  </Text>
                  <Text
                    style={{
                      fontSize: 13,
                      color: theme.ink,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {formatWalletWithdrawalState(latestWithdrawal.state, copy)}
                  </Text>
                </FxCol>
                <FxLtrText
                  style={{
                    fontSize: 18,
                    color: theme.ink,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    fontFamily: MOBILE_V2_FONT_MONO,
                  }}
                >
                  {formatAmount(latestWithdrawal.amountSar)}
                </FxLtrText>
              </FxRow>
              <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.md}>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {formatFieldOpsTemplate(
                    copy.requestRef,
                    { id: shortFieldOpsId(latestWithdrawal.requestId.trim()) },
                    displayLocale,
                  )}
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {formatFieldOpsTemplate(
                    copy.decisionRef,
                    { id: shortFieldOpsId(latestWithdrawal.decisionLogId.trim()) },
                    displayLocale,
                  )}
                </Text>
              </FxRow>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                  textAlign,
                }}
              >
                {formatFieldOpsTemplate(
                  copy.savedAt,
                  {
                    time: formatWalletWithdrawalRequestedAt(
                      latestWithdrawal.requestedAt,
                      displayLocale,
                      timeZone,
                      copy.justNow,
                    ),
                  },
                  displayLocale,
                )}
              </Text>
            </FxCol>
          </FxCard>
        ) : null}

        <FxCol gap={MOBILE_V2_SPACING.lg}>
          <Text style={[SECTION_HEAD_STYLE, { color: theme.muted, writingDirection, textAlign }]}>
            {copy.thisWeekHeading}
          </Text>
          <FxCard theme={theme} padding={14}>
            <FxRow gap={MOBILE_V2_SPACING.sm} align="flex-end" style={{ height: 80 }}>
              {week.map((d) => {
                const pct = Math.max(4, (d.sar / maxSar) * 100);
                const filled = d.sar > 0;
                const label = resolveMobileV2WalletDayLabel(d, displayLocale);
                return (
                  <View
                    key={`${d.weekdayIndex ?? "x"}-${d.day}`}
                    style={{
                      flex: 1,
                      alignItems: "center",
                      justifyContent: "flex-end",
                      height: "100%",
                      rowGap: 4,
                    }}
                  >
                    <View
                      style={{
                        width: "100%",
                        maxWidth: 24,
                        height: `${pct}%`,
                        backgroundColor: filled ? theme.accent : theme.surfaceAlt,
                        borderTopLeftRadius: 4,
                        borderTopRightRadius: 4,
                        minHeight: 4,
                      }}
                    />
                    <Text
                      style={{
                        fontSize: 10,
                        color: theme.muted,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                    >
                      {label}
                    </Text>
                  </View>
                );
              })}
            </FxRow>
          </FxCard>
        </FxCol>

        {/* Today's breakdown */}
        <FxCol gap={MOBILE_V2_SPACING.lg}>
          <Text style={[SECTION_HEAD_STYLE, { color: theme.muted, writingDirection, textAlign }]}>
            {copy.todayBreakdownHeading}
          </Text>
          <FxCard theme={theme} padding={0}>
            {breakdown.map((b, idx) => (
              <FxRow
                key={b.id}
                justify="space-between"
                align="center"
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  borderBottomColor: theme.border,
                  borderBottomWidth: idx === breakdown.length - 1 ? 0 : 1,
                }}
              >
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {b.label}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {b.meta}
                  </Text>
                </FxCol>
                <FxLtrText
                  style={{
                    fontSize: 14,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    color: theme.ink,
                  }}
                >
                  {formatMobileV2Number(b.sar, displayLocale, { signDisplay: "always" })}
                </FxLtrText>
              </FxRow>
            ))}
          </FxCard>
        </FxCol>

        {/* Statement CTA — design places an 8px spacer before the button,
            so cancel 10px of the 18px section rowGap. */}
        <FxButton
          theme={theme}
          variant="ghost"
          full
          icon="doc"
          onPress={props.onStatementPress}
          accessibilityLabel={copy.downloadStatementA11y}
          style={{ marginTop: -10 }}
        >
          {copy.downloadStatement}
        </FxButton>
      </ScrollView>
    </View>
  );
}
