// Mobile V2 End-of-Route screen — pixel-faithful port of design source
// flow-system.jsx ScrEOR. Driver wraps the shift at the hub: summary
// metric strip (Delivered / Failed / On-time%), hand-back checklist
// (returned parcels, COD handover, devices, final sync), shift-performance
// callout, and primary CTA that flips success when all checks are done.

import * as React from "react";
import {
  Pressable,
  ScrollView,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";

import { FxButton, FxCard, FxCol, FxMetric, FxRow, FxSectionHead } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { resolveFormattedNumber } from "./mobile-rtl-numerals";
import { formatMobileV2Amount, formatMobileV2CurrencyCompact, isolateFieldOpsValue } from "./mobile-v2-ops-helpers";
import { formatFieldOpsSubmittedTime, getStrings, resolveDirectionForLocale, resolveLocaleCode } from "./i18n";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

export interface MobileV2EorChecklistItem {
  readonly id: string;
  readonly icon: MobileV2IconName;
  readonly label: string;
  readonly sub: string;
}

export interface MobileV2EorSummary {
  readonly delivered: number;
  readonly total: number;
  readonly failed: number;
}

export interface MobileV2EorCash {
  readonly currency: string;
  readonly declared: number;
  readonly counted: number | null;
}

export interface MobileV2EorLastReconView {
  readonly decisionLogId: string;
  readonly state: string;
  readonly parcelsCount: number;
  readonly mismatchCount: number;
  readonly cashDeclared: number;
  readonly cashCounted: number;
  readonly cashVariance: number;
  readonly legacyCashCounted?: number;
  readonly cashByCurrency?: ReadonlyArray<MobileV2EorCash> | null;
  readonly walletStatus: string;
  readonly submittedAt: string | null;
}

export interface MobileV2EorScreenProps {
  readonly theme: MobileV2Theme;
  readonly summary: MobileV2EorSummary;
  readonly checklist: ReadonlyArray<MobileV2EorChecklistItem>;
  readonly cashByCurrency?: ReadonlyArray<MobileV2EorCash> | null | undefined;
  readonly legacyCashCounted?: number | undefined;
  readonly checked: ReadonlySet<string>;
  readonly lastRecon?: MobileV2EorLastReconView | null;
  readonly currency?: string;
  readonly performanceNote?: string;
  readonly isCompleting?: boolean;
  readonly onToggle: (id: string) => void;
  readonly onComplete?: () => void;
  readonly locale?: string;
  readonly timeZone?: string | null;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2EorScreen(props: MobileV2EorScreenProps): React.ReactElement {
  const { theme, summary, checklist, checked, cashByCurrency } = props;
  const locale = resolveLocaleCode(props.locale);
  const strings = getStrings(locale);
  // Digits follow the full display locale (ar-AE Latin, ar-SA Arabic-Indic); the language picks only the catalog.
  const displayLocale = props.locale ?? locale;
  const copy = strings.eor;
  const number = (value: number) => resolveFormattedNumber(value, displayLocale);
  const reconState = (state: string) =>
    Object.hasOwn(copy.reconStates, state) ? copy.reconStates[state as keyof typeof copy.reconStates] : strings.codLedgerCard.savedState;
  const direction = resolveDirectionForLocale(locale);
  const allDone = checklist.every((i) => checked.has(i.id));
  const denom = Math.max(1, summary.delivered + summary.failed);
  const onTimePct = Math.round((summary.delivered / denom) * 100);
  const lastRecon = props.lastRecon ?? null;
  const currency = props.currency ?? "";
  const lastCash = lastRecon?.cashByCurrency;
  const showLegacyCash = lastCash === undefined;
  const cashCountIncomplete = props.legacyCashCounted === undefined &&
    cashByCurrency?.some(({ counted }) => counted === null);
  const cashRecovery = cashByCurrency === null ? copy.cashCurrencyRecovery
    : cashCountIncomplete ? copy.cashCountRecovery
      : undefined;
  const walletStatus = lastRecon?.walletStatus;
  const walletLabel = walletStatus === "synced" ? copy.walletSynced
    : walletStatus === "stale" ? copy.walletStale
      : walletStatus === "offline" ? copy.walletOffline
        : copy.cashUnavailable;
  const formatCash = (amount: number, code: string) =>
    isolateFieldOpsValue(resolveFormattedNumber(amount, displayLocale, undefined, {
      style: "currency", currency: code, currencyDisplay: "code",
    }));
  const formatLegacyCount = (amount: number) =>
    copy.legacyCashCounted.replace("{amount}", () => isolateFieldOpsValue(formatMobileV2Amount(amount, displayLocale, { exact: true })));
  const cashSubtitle = cashByCurrency === null
    ? copy.cashCurrencyUnavailable
    : cashByCurrency?.length === 0
      ? copy.noCashCollected
      : cashByCurrency?.map(({ currency, declared }) =>
          copy.cashCollected.replace("{amount}", () => formatCash(declared, currency)),
        ).join("\n");

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["3xl"],
          rowGap: MOBILE_V2_SPACING.lg,
          paddingBottom: 140,
        }}
      >
        {/* Summary metric strip */}
        <FxRow gap={MOBILE_V2_SPACING.sm} align="stretch">
          <FxCard theme={theme} padding={12} style={{ flex: 1 }}>
            <View style={{ alignItems: "center" }}>
              <FxMetric
                theme={theme}
                label={copy.delivered}
                value={number(summary.delivered)}
                unit={`/${number(summary.total)}`}
                tone="success"
              />
            </View>
          </FxCard>
          <FxCard theme={theme} padding={12} style={{ flex: 1 }}>
            <View style={{ alignItems: "center" }}>
              <FxMetric
                theme={theme}
                label={copy.failed}
                value={number(summary.failed)}
                tone="danger"
              />
            </View>
          </FxCard>
          <FxCard theme={theme} padding={12} style={{ flex: 1 }}>
            <View style={{ alignItems: "center" }}>
              <FxMetric
                theme={theme}
                label={copy.onTime}
                value={number(onTimePct)}
                unit="%"
                tone="accent"
              />
            </View>
          </FxCard>
        </FxRow>

        {/* Hand-back checklist */}
        <FxSectionHead theme={theme} label={copy.checklist} />
        <View
          style={{
            backgroundColor: theme.border,
            borderRadius: 14,
            overflow: "hidden",
            rowGap: 1,
          }}
        >
          {checklist.map((item) => {
            const on = checked.has(item.id);
            const cash = item.id === "cash";
            const label = cash ? copy.cashHandover : item.label;
            const subtitle = cash
              ? [
                  cashSubtitle ?? item.sub,
                  props.legacyCashCounted === undefined ? undefined : formatLegacyCount(props.legacyCashCounted),
                  cashRecovery,
                ].filter(Boolean).join("\n")
              : item.sub;
            return (
              <Pressable
                key={item.id}
                onPress={() => props.onToggle(item.id)}
                accessibilityRole="checkbox"
                accessibilityLabel={label}
                accessibilityHint={cash ? subtitle : undefined}
                accessibilityState={{ checked: on }}
                aria-checked={on}
                style={{
                  backgroundColor: theme.surface,
                  paddingHorizontal: 16,
                  paddingVertical: 14,
                  flexDirection: "row",
                  alignItems: "center",
                  columnGap: MOBILE_V2_SPACING.md,
                }}
              >
                <View
                  style={{
                    width: 26,
                    height: 26,
                    borderRadius: 8,
                    backgroundColor: on ? theme.success : theme.surfaceAlt,
                    borderColor: on ? "transparent" : theme.border,
                    borderWidth: 1,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {on ? <FxIcon name="check" size={16} color={theme.bg === "#0E0E10" ? "#0E0E10" : "#FFFFFF"} /> : null}
                </View>
                <View
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: 9,
                    backgroundColor: theme.surfaceAlt,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <FxIcon name={item.icon} size={16} color={theme.muted} />
                </View>
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                  >
                    {label}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection: cash ? direction : undefined,
                    }}
                  >
                    {subtitle}
                  </Text>
                </FxCol>
              </Pressable>
            );
          })}
        </View>

        {lastRecon !== null ? (
          <FxCard theme={theme} accent testID="mobile-v2-eor-last-recon">
            <FxCol gap={MOBILE_V2_SPACING.md}>
              <FxRow gap={MOBILE_V2_SPACING.md} align="center">
                <View
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: 10,
                    backgroundColor: theme.success,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <FxIcon name="check-double" size={18} color={theme.bg === "#0E0E10" ? "#0E0E10" : "#FFFFFF"} />
                </View>
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                  >
                    {copy.reconSaved}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11.5,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                  >
                    {`${reconState(lastRecon.state)} · ${formatFieldOpsSubmittedTime(lastRecon.submittedAt, displayLocale, props.timeZone)}`}
                  </Text>
                </FxCol>
              </FxRow>

              <FxRow gap={MOBILE_V2_SPACING.sm} align="stretch">
                <FxCard theme={theme} soft padding={10} style={{ flex: 1 }}>
                  <FxMetric
                    theme={theme}
                    label={copy.parcels}
                    value={number(lastRecon.parcelsCount)}
                    unit={lastRecon.mismatchCount > 0 ? copy.mismatchUnit.replace("{count}", () => number(lastRecon.mismatchCount)) : ""}
                    tone={lastRecon.mismatchCount > 0 ? "warning" : "success"}
                  />
                </FxCard>
                {showLegacyCash ? <FxCard theme={theme} soft padding={10} style={{ flex: 1 }}>
                  <FxMetric
                    theme={theme}
                    label={copy.cashVariance}
                    value={formatMobileV2CurrencyCompact(lastRecon.cashVariance, currency, { locale: displayLocale, exact: true })}
                    tone={lastRecon.cashVariance === 0 ? "success" : "warning"}
                  />
                </FxCard> : null}
              </FxRow>

              {showLegacyCash ? <Text
                style={{
                  fontSize: 11,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {copy.cashLine
                  .replace("{declared}", () => formatMobileV2CurrencyCompact(lastRecon.cashDeclared, currency, { locale: displayLocale, exact: true }))
                  .replace("{counted}", () => formatMobileV2CurrencyCompact(lastRecon.cashCounted, currency, { locale: displayLocale, exact: true }))
                  .replace("{wallet}", () => walletLabel)}
              </Text> : (
                <FxCol gap={MOBILE_V2_SPACING.xs}>
                  {lastCash?.map(({ currency, declared, counted }) => (
                    <Text key={currency} style={{ color: theme.ink, writingDirection: direction }}>
                      {copy.cashCurrencyLine
                        .replace("{declared}", () => formatCash(declared, currency))
                        .replace("{counted}", () => counted !== null ? formatCash(counted, currency)
                          : lastRecon.legacyCashCounted === undefined ? copy.cashUnavailable : copy.cashUnassigned)
                        .replace("{variance}", () => counted === null ? copy.cashUnavailable : formatCash(counted - declared, currency))}
                    </Text>
                  ))}
                  {lastRecon.legacyCashCounted === undefined ? null : (
                    <Text style={{ color: theme.ink, writingDirection: direction }}>
                      {formatLegacyCount(lastRecon.legacyCashCounted)}
                    </Text>
                  )}
                  <Text style={{ color: theme.ink, writingDirection: direction }}>
                    {lastCash === undefined || lastCash === null ? copy.cashCurrencyUnavailable : lastCash.length === 0 ? copy.noCashCollected : null}
                    {lastCash?.length === 0 || lastCash == null ? "\n" : null}
                    {copy.walletLine.replace("{wallet}", () => walletLabel)}
                  </Text>
                </FxCol>
              )}
            </FxCol>
          </FxCard>
        ) : null}

        {/* Shift performance callout */}
        {props.performanceNote !== undefined ? (
          <FxCard theme={theme} soft>
            <FxRow gap={MOBILE_V2_SPACING.md} align="center">
              <FxIcon name="star" size={18} color={theme.ink} />
              <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {copy.performance}
                </Text>
                <Text
                  style={{
                    fontSize: 11.5,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {props.performanceNote}
                </Text>
              </FxCol>
            </FxRow>
          </FxCard>
        ) : null}

        {/* Primary CTA */}
        <FxButton
          theme={theme}
          variant={allDone ? "success" : "soft"}
          full
          size="lg"
          icon={allDone ? "check-double" : "alert"}
          onPress={props.onComplete}
          disabled={props.isCompleting === true || cashRecovery !== undefined}
          accessibilityLabel={allDone ? copy.handBackLabel : copy.completeChecklist}
          style={{ marginTop: MOBILE_V2_SPACING.md }}
        >
          {props.isCompleting === true
            ? copy.saving
            : allDone
              ? copy.handBack
              : copy.completeChecklist}
        </FxButton>
      </ScrollView>
    </View>
  );
}
