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
  isolateFieldOpsValue,
} from "./i18n";
import { AK_SCREEN, AkGroup, AkLabel, AkRow, akText } from "./mobile-v2-account-kit";
import { FxButton, FxLtrText, FxRow } from "./mobile-v2-primitives";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
  resolveMobileV2CurrencySymbol,
  shortFieldOpsId,
} from "./mobile-v2-ops-helpers";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2WalletBalance {
  readonly balanceSar: number;
  readonly weekToDateSar: number;
  readonly postsToBankLabel: string;
  /** Currency of every amount in the wallet, from the server. */
  readonly currency?: string;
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
  /** How many wallet entries the amount adds up. Older servers do not send it. */
  readonly count?: number;
}

/** A wallet entry in the driver's language. The server names it by id; its own text is only a fallback. */
export function describeWalletEntry(
  row: MobileV2WalletBreakdownRow,
  displayLocale: string,
): { readonly label: string; readonly meta: string } {
  const copy = getStrings(resolveLocaleCode(displayLocale)).walletScreen;
  const key = row.id.replace(/^finance-/, "");
  return {
    label: Object.hasOwn(copy.entryNames, key) ? copy.entryNames[key as keyof typeof copy.entryNames] : row.label,
    meta: typeof row.count === "number"
      ? formatFieldOpsTemplate(copy.entryCount, { count: formatMobileV2Number(row.count, displayLocale) }, displayLocale)
      : row.meta,
  };
}

export interface MobileV2WalletWithdrawal {
  readonly decisionLogId: string;
  readonly requestId: string;
  readonly state: string;
  readonly amountSar: number;
  readonly currency?: string;
  readonly requestedAt: string | null;
  /** Why finance refused it. */
  readonly reason?: string | null;
  /** The transfer or voucher number once it is paid. */
  readonly paymentReference?: string | null;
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
   * ISO currency code of the wallet amounts; amounts show without a currency
   * when it is null or omitted. The currency symbol is resolved via formatMobileV2CurrencyCompact
   * keyed by this code.
   */
  readonly currency?: string | null;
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
  bar: Pick<MobileV2WalletWeekBar, "day" | "weekdayIndex">,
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

/** 0..6 weekday of today in the organization's time zone, matching `weekdayIndex`. */
function resolveTodayWeekdayIndex(locale: string, timeZone: string | null): number {
  try {
    const today = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: timeZone ?? "UTC" }).format(new Date());
    return [0, 1, 2, 3, 4, 5, 6].findIndex((weekdayIndex) =>
      resolveMobileV2WalletDayLabel({ day: "", weekdayIndex }, locale) === today);
  } catch {
    return -1;
  }
}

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
  const text = akText(theme, writingDirection);
  const timeZone = props.timeZone ?? null;

  const todayIndex = resolveTodayWeekdayIndex(displayLocale, timeZone);
  const latestWithdrawal = props.latestWithdrawal ?? null;
  const currency = props.currency ?? "";
  const currencyDisplay = props.currencyDisplay ?? "symbol";
  const currencySuffix =
    currencyDisplay === "code"
      ? currency
      : resolveMobileV2CurrencySymbol(currency);
  const formatAmount = (n: number, code = currency): string =>
    formatMobileV2CurrencyCompact(n, code, {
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
      <ScrollView contentContainerStyle={AK_SCREEN}>
        <AkGroup theme={theme}>
          <View style={{ padding: 14, rowGap: 6 }}>
            <AkLabel theme={theme} dir={writingDirection}>{copy.today}</AkLabel>
            <FxRow justify="space-between" align="center" gap={12}>
              <FxRow gap={6} align="flex-end" style={{ direction: "ltr", flexShrink: 1 }}>
                <FxLtrText style={{ ...text.value, fontSize: 40, lineHeight: 46 }}>
                  {formatMobileV2Number(wallet.balanceSar, displayLocale)}
                </FxLtrText>
                <FxLtrText style={{ ...akText(theme).sub, fontSize: 14, paddingBottom: 6 }}>
                  {currencySuffix}
                </FxLtrText>
              </FxRow>
              <FxButton
                theme={theme}
                variant="primary"
                size="md"
                icon="arrow-up-right"
                disabled={props.withdrawDisabled}
                onPress={props.onWithdrawPress}
                accessibilityLabel={copy.withdrawA11y}
              >
                {copy.withdraw}
              </FxButton>
            </FxRow>
            <Text style={text.sub}>
              {formatFieldOpsTemplate(
                wallet.postsToBankLabel.trim().length > 0 ? copy.heroSubtitle : copy.weekSubtitle,
                {
                  postsToBank: wallet.postsToBankLabel,
                  amount: formatAmount(wallet.weekToDateSar),
                },
                displayLocale,
              )}
            </Text>
          </View>
        </AkGroup>

        {latestWithdrawal !== null ? (
          <AkGroup theme={theme}>
            <AkRow
              theme={theme}
              dir={writingDirection}
              icon="cash"
              tone="info"
              title={copy.latestWithdrawalHeading}
              sub={formatWalletWithdrawalState(latestWithdrawal.state, copy)}
              right={<FxLtrText style={{ ...text.value, fontSize: 16 }}>{formatAmount(latestWithdrawal.amountSar, latestWithdrawal.currency)}</FxLtrText>}
              below={(
                <>
                  <Text style={text.sub}>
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
                  {latestWithdrawal.reason ? (
                    <Text style={text.sub}>
                      {formatFieldOpsTemplate(copy.refusalReason, { reason: isolateFieldOpsValue(latestWithdrawal.reason, displayLocale) }, displayLocale)}
                    </Text>
                  ) : null}
                  {latestWithdrawal.paymentReference ? (
                    <Text style={text.sub}>
                      {formatFieldOpsTemplate(copy.paymentRef, { id: isolateFieldOpsValue(latestWithdrawal.paymentReference, displayLocale) }, displayLocale)}
                    </Text>
                  ) : null}
                  <Text style={{ ...text.sub, fontSize: 12 }}>
                    {formatFieldOpsTemplate(
                      copy.requestRef,
                      { id: shortFieldOpsId(latestWithdrawal.requestId.trim()) },
                      displayLocale,
                    )}
                  </Text>
                  <Text style={{ ...text.sub, fontSize: 12 }}>
                    {formatFieldOpsTemplate(
                      copy.decisionRef,
                      { id: shortFieldOpsId(latestWithdrawal.decisionLogId.trim()) },
                      displayLocale,
                    )}
                  </Text>
                </>
              )}
            />
          </AkGroup>
        ) : null}

        <AkGroup theme={theme}>
          <View style={{ padding: 14, rowGap: 10 }}>
            <AkLabel theme={theme} dir={writingDirection}>{copy.thisWeekHeading}</AkLabel>
            <View style={{ flexDirection: "row", columnGap: 6, height: 92 }}>
              {week.map((d) => {
                const isToday = d.weekdayIndex === todayIndex;
                return (
                  <View
                    key={`${d.weekdayIndex ?? "x"}-${d.day}`}
                    style={{ flex: 1, minWidth: 0, alignItems: "center", rowGap: 6 }}
                  >
                    <View style={{ flex: 1, alignSelf: "stretch", alignItems: "center", justifyContent: "flex-end" }}>
                      <View
                        style={{
                          width: 24,
                          height: `${Math.max(5, (d.sar / maxSar) * 100)}%`,
                          backgroundColor: d.sar <= 0 ? theme.borderStrong : isToday ? theme.accent : theme.mutedSoft,
                          borderTopLeftRadius: 5,
                          borderTopRightRadius: 5,
                        }}
                      />
                    </View>
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 12,
                        lineHeight: 16,
                        color: isToday ? theme.ink : theme.muted,
                        fontWeight: isToday ? MOBILE_V2_TYPE_WEIGHTS.semibold : MOBILE_V2_TYPE_WEIGHTS.regular,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                    >
                      {resolveMobileV2WalletDayLabel(d, displayLocale)}
                    </Text>
                  </View>
                );
              })}
            </View>
          </View>
        </AkGroup>

        {breakdown.length === 0 ? null : <AkLabel theme={theme} dir={writingDirection}>{copy.todayBreakdownHeading}</AkLabel>}
        {breakdown.length === 0 ? null : (
          <AkGroup theme={theme}>
            {breakdown.map((b) => (
              <AkRow
                key={b.id}
                theme={theme}
                dir={writingDirection}
                title={describeWalletEntry(b, displayLocale).label}
                sub={describeWalletEntry(b, displayLocale).meta}
                right={(
                  <FxLtrText style={{ ...text.value, fontSize: 15, color: b.sar < 0 ? theme.warning : theme.success }}>
                    {formatMobileV2Number(b.sar, displayLocale, { signDisplay: "always" })}
                  </FxLtrText>
                )}
              />
            ))}
          </AkGroup>
        )}

        <FxButton
          theme={theme}
          variant="ghost"
          full
          icon="doc"
          onPress={props.onStatementPress}
          accessibilityLabel={copy.downloadStatementA11y}
        >
          {copy.downloadStatement}
        </FxButton>
      </ScrollView>
    </View>
  );
}
