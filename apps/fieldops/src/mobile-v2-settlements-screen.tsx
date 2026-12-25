// Mobile V2 settlement ledger screen. Drivers see the backend-confirmed
// settlement batches they are allowed to read through settlement access policy.

import * as React from "react";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  createFieldOpsTimeFormatter,
  formatFieldOpsDateTime,
  formatFieldOpsTemplate,
  getStrings,
  isolateFieldOpsValue,
  resolveDirectionForLocale,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { formatSettlementState } from "./mobile-shell-surface-helpers";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
  shortFieldOpsId,
} from "./mobile-v2-ops-helpers";
import {
  AK_SCREEN,
  AkFigure,
  AkGroup,
  AkPills,
  AkRow,
  akText,
} from "./mobile-v2-account-kit";
import { FxChip, FxCol, FxIconButton, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import type { MobileV2Theme } from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2SettlementLedgerRow {
  readonly id: string;
  /** Null when the settlement has no title of its own. */
  readonly title: string | null;
  readonly kind: string;
  readonly scopeType: string;
  readonly status: string;
  readonly expectedAmount: number;
  readonly collectedAmount: number;
  readonly remittedAmount: number;
  readonly varianceAmount: number;
  readonly currency: string | null;
  /** The server's own words for the window, when it has any. */
  readonly windowLabel: string | null;
  readonly windowStart?: string | null;
  readonly windowEnd?: string | null;
  readonly updatedAt: string | null;
}

export interface MobileV2SettlementLedgerSummary {
  readonly count: number;
  readonly expectedAmount: number;
  readonly collectedAmount: number;
  readonly remittedAmount: number;
  readonly varianceAmount: number;
  readonly currency: string | null;
}

export interface MobileV2SettlementLedgerReadback {
  readonly source: string;
  readonly count: number;
  readonly resolvedAt: string | null;
}

export interface MobileV2SettlementLedgerEnvelope {
  readonly settlements: ReadonlyArray<MobileV2SettlementLedgerRow>;
  readonly summary: MobileV2SettlementLedgerSummary;
  readonly readback: MobileV2SettlementLedgerReadback;
}

export const EMPTY_MOBILE_V2_SETTLEMENT_LEDGER: MobileV2SettlementLedgerEnvelope = Object.freeze({
  settlements: Object.freeze([]),
  summary: Object.freeze({
    count: 0,
    expectedAmount: 0,
    collectedAmount: 0,
    remittedAmount: 0,
    varianceAmount: 0,
    currency: null,
  }),
  readback: Object.freeze({
    source: "resolve_fieldops_settlements_v1",
    count: 0,
    resolvedAt: null,
  }),
});

export interface MobileV2SettlementsScreenProps {
  readonly theme: MobileV2Theme;
  readonly data: MobileV2SettlementLedgerEnvelope;
  /** The organization's currency for amounts that record none; null when unknown. */
  readonly currency?: string | null;
  readonly locale?: string;
  readonly timeZone?: string | null;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

type SettlementFilter = "all" | "open" | "closed";
const SETTLEMENT_FILTERS: ReadonlyArray<SettlementFilter> = ["all", "open", "closed"];

/** Posted and canceled settlements can no longer change. */
function isClosedSettlement(row: MobileV2SettlementLedgerRow): boolean {
  return ["posted", "canceled"].includes(row.status.trim().toLowerCase());
}

function statusTone(status: string): "success" | "info" | "danger" | "warning" {
  const normalized = status.trim().toLowerCase();
  if (normalized === "posted" || normalized === "approved") return "success";
  if (normalized === "locked") return "info";
  if (normalized === "canceled" || normalized === "rejected" || normalized === "failed") {
    return "danger";
  }
  return "warning";
}

function formatUpdatedAt(
  value: string | null,
  displayLocale: string,
  timeZone: string | null,
  pendingLabel: string,
): string {
  if (value === null || value.trim().length === 0) return pendingLabel;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return pendingLabel;
  return formatFieldOpsDateTime(value, displayLocale, timeZone);
}

function formatSettlementWindow(
  row: MobileV2SettlementLedgerRow,
  displayLocale: string,
  timeZone: string | null,
  copy: FieldOpsStrings["settlements"],
): string {
  if (row.windowLabel !== null) return row.windowLabel;
  const [start, end] = [row.windowStart, row.windowEnd].map((value) => {
    const at = new Date(value ?? "");
    return Number.isNaN(at.getTime()) ? null : at;
  }) as [Date | null, Date | null];
  const clock = createFieldOpsTimeFormatter(displayLocale, timeZone, true);
  if (start !== null && end !== null) return clock.formatRange(start, end);
  const only = start ?? end;
  return only === null ? copy.windowNotSet : clock.format(only);
}

function formatSettlementAmount(
  value: number,
  currency: string | null,
  locale?: string,
  signed = false,
): string {
  return formatMobileV2CurrencyCompact(value, currency, {
    locale,
    signDisplay: signed ? "exceptZero" : undefined,
  });
}

function formatSettlementKind(
  kind: string,
  copy: FieldOpsStrings["settlements"],
): string {
  const normalized = kind.trim().toLowerCase();
  if (Object.hasOwn(copy.kinds, normalized)) {
    return copy.kinds[normalized as keyof FieldOpsStrings["settlements"]["kinds"]];
  }
  return kind;
}

function formatSettlementScopeType(
  scopeType: string,
  copy: FieldOpsStrings["settlements"],
): string {
  const normalized = scopeType.trim().toLowerCase();
  if (Object.hasOwn(copy.scopeTypes, normalized)) {
    return copy.scopeTypes[normalized as keyof FieldOpsStrings["settlements"]["scopeTypes"]];
  }
  return scopeType;
}

export function MobileV2SettlementsScreen(
  props: MobileV2SettlementsScreenProps,
): React.ReactElement {
  const { theme, data } = props;
  const configuredCurrency = props.currency ?? null;
  const currency = data.summary.currency ?? configuredCurrency;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).settlements;
  const writingDirection = resolveDirectionForLocale(locale);
  const timeZone = props.timeZone ?? null;

  const text = akText(theme, writingDirection);
  const [filter, setFilter] = React.useState<SettlementFilter>("all");
  const closedCount = data.settlements.filter(isClosedSettlement).length;
  const filterCounts: Readonly<Record<SettlementFilter, number>> = {
    all: data.settlements.length,
    open: data.settlements.length - closedCount,
    closed: closedCount,
  };
  const filterLabels: Readonly<Record<SettlementFilter, string>> = {
    all: copy.filterAll,
    open: copy.filterOpen,
    closed: copy.filterClosed,
  };
  const rows = data.settlements.filter((row) => filter === "all" || isClosedSettlement(row) === (filter === "closed"));
  const summaryLine = (label: string, value: string, color: string): React.ReactElement => (
    <FxRow justify="space-between" align="center" gap={12}>
      <Text style={{ ...text.title, fontSize: 14 }}>{label}</Text>
      <FxLtrText style={{ ...text.value, fontSize: 18, color }}>{value}</FxLtrText>
    </FxRow>
  );

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={AK_SCREEN}>
        <AkGroup theme={theme} testID="mobile-v2-settlements-readback-card">
          <View style={{ padding: 14, rowGap: 10 }}>
            <FxRow gap={24} align="flex-start" wrap>
              <AkFigure theme={theme} dir={writingDirection} label={copy.collectedLabel}>
                <FxLtrText style={{ ...text.value, fontSize: 18 }}>
                  {formatSettlementAmount(data.summary.collectedAmount, currency, displayLocale)}
                </FxLtrText>
              </AkFigure>
              <AkFigure theme={theme} dir={writingDirection} label={copy.remittedLabel}>
                <FxLtrText style={{ ...text.value, fontSize: 18 }}>
                  {formatSettlementAmount(data.summary.remittedAmount, currency, displayLocale)}
                </FxLtrText>
              </AkFigure>
            </FxRow>
            {summaryLine(
              copy.expectedLabel,
              formatSettlementAmount(data.summary.expectedAmount, currency, displayLocale),
              theme.muted,
            )}
            {summaryLine(
              copy.withYou,
              formatSettlementAmount(data.summary.collectedAmount - data.summary.remittedAmount, currency, displayLocale),
              data.summary.collectedAmount === data.summary.remittedAmount ? theme.success : theme.warning,
            )}
            {summaryLine(
              copy.varianceLabel,
              formatSettlementAmount(data.summary.varianceAmount, currency, displayLocale, true),
              data.summary.varianceAmount === 0 ? theme.success : theme.warning,
            )}
          </View>
        </AkGroup>

        <FxRow justify="space-between" align="center" gap={12}>
          <Text style={{ ...text.sub, flex: 1, minWidth: 0 }}>
            {formatFieldOpsTemplate(
              copy.lastResolved,
              { time: formatUpdatedAt(data.readback.resolvedAt, displayLocale, timeZone, copy.updatePending) },
              displayLocale,
            )}
          </Text>
          <FxIconButton
            icon="refresh"
            iconSize={20}
            slot={MIN_TOUCH_TARGET_PX}
            color={theme.ink}
            tile={{ backgroundColor: theme.surfaceAlt, borderRadius: 12, borderColor: theme.borderStrong }}
            disabled={props.refreshing === true}
            onPress={props.onRefresh}
            accessibilityLabel={copy.refreshStatusA11y}
          />
        </FxRow>

        {data.settlements.length === 0 ? (
          <AkGroup theme={theme}>
            <AkRow theme={theme} dir={writingDirection} icon="cash" title={copy.emptyTitle} sub={copy.emptyBody} />
          </AkGroup>
        ) : (
          <>
            <AkPills
              theme={theme}
              activeKey={filter}
              onSelect={(key) => setFilter(key as SettlementFilter)}
              pills={SETTLEMENT_FILTERS.map((key) => ({
                key,
                label: `${filterLabels[key]} ${formatMobileV2Number(filterCounts[key], displayLocale)}`,
              }))}
            />
            {rows.map((row) => (
              <AkGroup key={row.id} theme={theme}>
                <View style={{ padding: 14, rowGap: 10 }}>
                  <FxRow justify="space-between" align="flex-start" gap={10}>
                    <Text style={{ ...text.title, flex: 1, minWidth: 0 }} numberOfLines={2}>{row.title ?? copy.titleWithId.replace("{id}", () => isolateFieldOpsValue(shortFieldOpsId(row.id), displayLocale))}</Text>
                    <FxChip theme={theme} tone={statusTone(row.status)} icon={statusTone(row.status) === "success" ? "check" : undefined}>
                      {formatSettlementState(row.status, copy)}
                    </FxChip>
                  </FxRow>
                  <FxRow gap={18} align="flex-start" wrap>
                    <AmountColumn theme={theme} label={copy.collectedLabel} value={row.collectedAmount} currency={row.currency ?? configuredCurrency} locale={displayLocale} writingDirection={writingDirection} />
                    <AmountColumn theme={theme} label={copy.remittedLabel} value={row.remittedAmount} currency={row.currency ?? configuredCurrency} locale={displayLocale} writingDirection={writingDirection} />
                    <AmountColumn
                      theme={theme}
                      label={copy.varianceLabel}
                      value={row.varianceAmount}
                      currency={row.currency ?? configuredCurrency}
                      locale={displayLocale}
                      writingDirection={writingDirection}
                      tone={row.varianceAmount === 0 ? "success" : "warning"}
                      signed
                    />
                  </FxRow>
                  <FxCol gap={2}>
                    <Text style={text.sub}>
                      {copy.expectedLabel}{" "}
                      <FxLtrText>{formatSettlementAmount(row.expectedAmount, row.currency ?? configuredCurrency, displayLocale)}</FxLtrText>
                    </Text>
                    <Text style={text.sub}>
                      {formatFieldOpsTemplate(
                        copy.batchMeta,
                        {
                          kind: formatSettlementKind(row.kind, copy),
                          scope: formatSettlementScopeType(row.scopeType, copy),
                          window: formatSettlementWindow(row, displayLocale, timeZone, copy),
                        },
                        displayLocale,
                      )}
                    </Text>
                    <Text style={{ ...text.sub, fontSize: 12 }}>
                      {formatFieldOpsTemplate(
                        copy.batchUpdated,
                        {
                          id: shortFieldOpsId(row.id),
                          time: formatUpdatedAt(row.updatedAt, displayLocale, timeZone, copy.updatePending),
                        },
                        displayLocale,
                      )}
                    </Text>
                  </FxCol>
                </View>
              </AkGroup>
            ))}
          </>
        )}
      </ScrollView>
    </View>
  );
}

function AmountColumn(props: {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly value: number;
  readonly currency: string | null;
  readonly locale?: string;
  readonly writingDirection: "ltr" | "rtl";
  readonly tone?: "success" | "warning";
  readonly signed?: boolean;
}): React.ReactElement {
  const { theme } = props;
  return (
    <AkFigure theme={theme} dir={props.writingDirection} label={props.label}>
      <FxLtrText
        style={{ ...akText(theme).value, fontSize: 15, color: props.tone === undefined ? theme.ink : theme[props.tone] }}
      >
        {formatSettlementAmount(props.value, props.currency, props.locale, props.signed === true)}
      </FxLtrText>
    </AkFigure>
  );
}
