// Mobile V2 settlement ledger screen. Drivers see the backend-confirmed
// settlement batches they are allowed to read through settlement access policy.

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsDateTime,
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralCategory,
  type FieldOpsStrings,
} from "./i18n";
import { formatSettlementState } from "./mobile-shell-surface-helpers";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
  shortFieldOpsId,
} from "./mobile-v2-ops-helpers";
import {
  FxButton,
  FxCard,
  FxCol,
  FxLtrText,
  FxRow,
  FxSectionHead,
  FxStatusDot,
} from "./mobile-v2-primitives";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2SettlementLedgerRow {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly scopeType: string;
  readonly status: string;
  readonly expectedAmount: number;
  readonly collectedAmount: number;
  readonly remittedAmount: number;
  readonly varianceAmount: number;
  readonly currency: string;
  readonly windowLabel: string;
  readonly updatedAt: string | null;
}

export interface MobileV2SettlementLedgerSummary {
  readonly count: number;
  readonly expectedAmount: number;
  readonly collectedAmount: number;
  readonly remittedAmount: number;
  readonly varianceAmount: number;
  readonly currency: string;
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
    currency: "SAR",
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
  readonly locale?: string;
  readonly timeZone?: string | null;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

function statusKind(status: string): "done" | "current" | "pending" | "failed" | "sla" {
  const normalized = status.trim().toLowerCase();
  if (normalized === "posted" || normalized === "approved") return "done";
  if (normalized === "locked") return "current";
  if (normalized === "canceled" || normalized === "rejected" || normalized === "failed") {
    return "failed";
  }
  return "pending";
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

function formatSettlementAmount(
  value: number,
  currency: string,
  locale?: string,
  signed = false,
): string {
  return formatMobileV2CurrencyCompact(value, currency, {
    locale,
    signDisplay: signed ? "exceptZero" : undefined,
  });
}

function formatStatusBatches(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["settlements"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  const template =
    category === "zero"
      ? copy.statusBatchesZero
      : category === "one"
        ? copy.statusBatchesOne
        : category === "two"
          ? copy.statusBatchesTwo
          : category === "few"
            ? copy.statusBatchesFew
            : category === "many"
              ? copy.statusBatchesMany
              : copy.statusBatchesOther;
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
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
  const currency = data.summary.currency;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).settlements;
  const writingDirection = resolveDirectionForLocale(locale);
  const timeZone = props.timeZone ?? null;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
          rowGap: MOBILE_V2_SPACING.lg,
        }}
      >
        <View
          style={{
            backgroundColor: theme.chrome,
            borderRadius: 14,
            padding: 14,
          }}
        >
          <FxRow gap={18} align="flex-start" wrap>
            <FxCol gap={MOBILE_V2_SPACING.xs}>
              <Text
                style={{
                  color: theme.onChrome,
                  opacity: 0.65,
                  fontSize: 10,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.expectedLabel}
              </Text>
              <FxLtrText
                style={{
                  color: theme.onChrome,
                  fontSize: 24,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                }}
              >
                {formatSettlementAmount(data.summary.expectedAmount, currency, displayLocale)}
              </FxLtrText>
            </FxCol>
            <FxCol gap={MOBILE_V2_SPACING.xs}>
              <Text
                style={{
                  color: theme.onChrome,
                  opacity: 0.65,
                  fontSize: 10,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.remittedLabel}
              </Text>
              <FxLtrText
                style={{
                  color: theme.onChrome,
                  fontSize: 24,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                }}
              >
                {formatSettlementAmount(data.summary.remittedAmount, currency, displayLocale)}
              </FxLtrText>
            </FxCol>
            <FxCol gap={MOBILE_V2_SPACING.xs}>
              <Text
                style={{
                  color: theme.onChrome,
                  opacity: 0.65,
                  fontSize: 10,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.varianceLabel}
              </Text>
              <FxLtrText
                style={{
                  color: data.summary.varianceAmount === 0 ? theme.success : theme.warning,
                  fontSize: 24,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                }}
              >
                {formatSettlementAmount(data.summary.varianceAmount, currency, displayLocale, true)}
              </FxLtrText>
            </FxCol>
          </FxRow>
        </View>

        <FxCard theme={theme} padding={14} testID="mobile-v2-settlements-readback-card">
          <FxCol gap={MOBILE_V2_SPACING.md}>
            <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.lg}>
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
                  }}
                >
                  {copy.updateConfirmed}
                </Text>
                <Text
                  style={{
                    fontSize: 13,
                    color: theme.ink,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {formatStatusBatches(data.readback.count, displayLocale, copy)}
                </Text>
              </FxCol>
              <FxButton
                theme={theme}
                variant="ghost"
                size="sm"
                icon="refresh"
                disabled={props.refreshing === true}
                onPress={props.onRefresh}
                accessibilityLabel={copy.refreshStatusA11y}
              >
                {copy.refresh}
              </FxButton>
            </FxRow>
            <Text
              style={{
                fontSize: 11,
                color: theme.muted,
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {formatFieldOpsTemplate(
                copy.lastResolved,
                {
                  time: formatUpdatedAt(
                    data.readback.resolvedAt,
                    displayLocale,
                    timeZone,
                    copy.updatePending,
                  ),
                },
                displayLocale,
              )}
            </Text>
          </FxCol>
        </FxCard>

        <FxSectionHead theme={theme} label={copy.batchesHeading} />
        {data.settlements.length === 0 ? (
          <FxCard theme={theme} soft padding={16}>
            <FxCol gap={MOBILE_V2_SPACING.sm}>
              <Text
                style={{
                  color: theme.ink,
                  fontSize: 14,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.emptyTitle}
              </Text>
              <Text
                style={{
                  color: theme.muted,
                  fontSize: 12,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.emptyBody}
              </Text>
            </FxCol>
          </FxCard>
        ) : (
          <FxCol gap={MOBILE_V2_SPACING.md}>
            {data.settlements.map((row) => (
              <FxCard key={row.id} theme={theme} padding={14}>
                <FxCol gap={MOBILE_V2_SPACING.md}>
                  <FxRow justify="space-between" align="flex-start" gap={MOBILE_V2_SPACING.lg}>
                    <FxCol gap={3} style={{ flex: 1, minWidth: 0 }}>
                      <Text
                        style={{
                          color: theme.ink,
                          fontSize: 14,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                        }}
                        numberOfLines={2}
                      >
                        {row.title}
                      </Text>
                      <Text
                        style={{
                          color: theme.muted,
                          fontSize: 11,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                        }}
                        numberOfLines={1}
                      >
                        {formatFieldOpsTemplate(
                          copy.batchMeta,
                          {
                            kind: formatSettlementKind(row.kind, copy),
                            scope: formatSettlementScopeType(row.scopeType, copy),
                            window: row.windowLabel,
                          },
                          displayLocale,
                        )}
                      </Text>
                    </FxCol>
                    <FxRow gap={MOBILE_V2_SPACING.sm} align="center">
                      <FxStatusDot theme={theme} kind={statusKind(row.status)} />
                      <Text
                        style={{
                          color: theme.muted,
                          fontSize: 11,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                        }}
                      >
                        {formatSettlementState(row.status, copy)}
                      </Text>
                    </FxRow>
                  </FxRow>
                  <FxRow justify="space-between" gap={MOBILE_V2_SPACING.lg} wrap>
                    <AmountColumn
                      theme={theme}
                      label={copy.expectedLabel}
                      value={row.expectedAmount}
                      currency={row.currency}
                      locale={displayLocale}
                      writingDirection={writingDirection}
                    />
                    <AmountColumn
                      theme={theme}
                      label={copy.collectedLabel}
                      value={row.collectedAmount}
                      currency={row.currency}
                      locale={displayLocale}
                      writingDirection={writingDirection}
                    />
                    <AmountColumn
                      theme={theme}
                      label={copy.remittedLabel}
                      value={row.remittedAmount}
                      currency={row.currency}
                      locale={displayLocale}
                      writingDirection={writingDirection}
                    />
                    <AmountColumn
                      theme={theme}
                      label={copy.varianceLabel}
                      value={row.varianceAmount}
                      currency={row.currency}
                      locale={displayLocale}
                      writingDirection={writingDirection}
                      tone={row.varianceAmount === 0 ? "success" : "warning"}
                      signed
                    />
                  </FxRow>
                  <Text
                    style={{
                      color: theme.muted,
                      fontSize: 11,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                    }}
                  >
                    {formatFieldOpsTemplate(
                      copy.batchUpdated,
                      {
                        id: shortFieldOpsId(row.id),
                        time: formatUpdatedAt(
                          row.updatedAt,
                          displayLocale,
                          timeZone,
                          copy.updatePending,
                        ),
                      },
                      displayLocale,
                    )}
                  </Text>
                </FxCol>
              </FxCard>
            ))}
          </FxCol>
        )}
      </ScrollView>
    </View>
  );
}

function AmountColumn(props: {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly value: number;
  readonly currency: string;
  readonly locale?: string;
  readonly writingDirection: "ltr" | "rtl";
  readonly tone?: "success" | "warning";
  readonly signed?: boolean;
}): React.ReactElement {
  const color =
    props.tone === "success"
      ? props.theme.success
      : props.tone === "warning"
        ? props.theme.warning
        : props.theme.ink;
  const value = formatSettlementAmount(props.value, props.currency, props.locale, props.signed === true);
  return (
    <FxCol gap={MOBILE_V2_SPACING.xs} style={{ minWidth: 96 }}>
      <Text
        style={{
          color: props.theme.muted,
          fontSize: 10,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
          letterSpacing: 0.6,
          textTransform: "uppercase",
          fontFamily: MOBILE_V2_FONT_SANS,
          writingDirection: props.writingDirection,
        }}
      >
        {props.label}
      </Text>
      <FxLtrText
        style={{
          color,
          fontSize: 14,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
          fontFamily: MOBILE_V2_FONT_MONO,
        }}
      >
        {value}
      </FxLtrText>
    </FxCol>
  );
}
