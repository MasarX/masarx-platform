// Mobile V2 End-of-Route screen — pixel-faithful port of design source
// flow-system.jsx ScrEOR. Driver wraps the shift at the hub: summary
// metric strip (Delivered / Failed / On-time%), hand-back checklist
// (returned parcels, COD handover, devices, final sync), shift-performance
// callout, and primary CTA that flips success when all checks are done.

import * as React from "react";
import {
  Pressable,
  ScrollView,
  Text as NativeText,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { AK_SCREEN, AkCheck, AkFooter, AkGroup, AkLabel, AkRow, AkTile, akText } from "./mobile-v2-account-kit";
import { FxButton, FxCard, FxCol, FxMetric, FxRow } from "./mobile-v2-primitives";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { resolveFormattedNumber } from "./mobile-rtl-numerals";
import {
  formatMobileV2Amount,
  formatMobileV2CurrencyCompact,
  isolateFieldOpsValue,
  MOBILE_V2_LEGACY_CASH_DROP_CURRENCY,
} from "./mobile-v2-ops-helpers";
import { formatFieldOpsSubmittedTime, getStrings, resolveDirectionForLocale, resolveLocaleCode, selectFieldOpsPluralForm } from "./i18n";
import {
  MOBILE_V2_SPACING,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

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
  readonly timeZone: string | null;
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
    Object.hasOwn(copy.reconStates, state) ? copy.reconStates[state as keyof typeof copy.reconStates] : copy.reconStateFallback;
  const direction = resolveDirectionForLocale(locale);
  const text = akText(theme, direction);
  const stepsLeft = checklist.filter((i) => !checked.has(i.id)).length;
  const allDone = checklist.every((i) => checked.has(i.id));
  const denom = Math.max(1, summary.delivered + summary.failed);
  const successPct = Math.round((summary.delivered / denom) * 100);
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
    isolateFieldOpsValue(
      formatMobileV2CurrencyCompact(amount, code, { locale: displayLocale, currencyDisplay: "intl-code" }),
    );
  const formatLegacyCount = (amount: number) =>
    copy.legacyCashCounted.replace("{amount}", () => isolateFieldOpsValue(formatMobileV2Amount(amount, displayLocale, { exact: true })));
  const cashSubtitle = cashByCurrency === null
    ? copy.cashCurrencyUnavailable
    : cashByCurrency?.length === 0
      ? copy.noCashCollected
      : cashByCurrency?.map(({ currency, declared }) =>
          copy.cashCollected.replace("{amount}", () => formatCash(declared, currency)),
        ).join("\n");
  const formatParcelsSubtitle = (rawSub: string): string => {
    const match = /^(\d+)\s+parcels?\s+in\s+vehicle$/i.exec(rawSub.trim());
    const count = match !== null
      ? Number(match[1])
      : Math.max(0, summary.total - summary.delivered);
    const template = selectFieldOpsPluralForm(copy, "checklistParcels", locale, count);
    return template.replace("{count}", () => number(count));
  };
  const formatCashFallbackSubtitle = (rawSub: string): string => {
    const trimmed = rawSub.trim();
    if (trimmed.length === 0 || /^see\s+cash\s+drop$/i.test(trimmed)) {
      return copy.seeCashDrop;
    }
    if (/^no\s+cod(?:\s+cash)?\s+collected$/i.test(trimmed)) {
      return copy.noCashCollected;
    }
    const suffixMatch = /\s+collected$/i.exec(trimmed);
    if (suffixMatch !== null) {
      const body = trimmed.slice(0, suffixMatch.index).trim();
      const parts = body.split(/,\s+/).map((part) => part.trim());
      const currencyEntries = parts.map((part) => /^(-?\d+(?:,\d+)*(?:\.\d+)?)\s+([A-Z]{3})$/.exec(part));
      if (currencyEntries.length > 0 && currencyEntries.every((entry): entry is RegExpExecArray => entry !== null)) {
        return currencyEntries
          .map((entry) => {
            const amount = Number(entry[1]!.replace(/,/g, ""));
            return copy.cashCollected.replace("{amount}", () => formatCash(amount, entry[2]!));
          })
          .join("\n");
      }
      const compactMatch = /^(-?\d+(?:,\d+)*(?:\.\d+)?)(?:\s*(\uFDFC))?$/.exec(body);
      if (compactMatch !== null) {
        const amount = Number(compactMatch[1]!.replace(/,/g, ""));
        const resolvedCurrency = compactMatch[2] ? (currency || MOBILE_V2_LEGACY_CASH_DROP_CURRENCY) : currency;
        const formatted = resolvedCurrency
          ? formatMobileV2CurrencyCompact(amount, resolvedCurrency, { locale: displayLocale, exact: true })
          : formatMobileV2Amount(amount, displayLocale, { exact: true });
        return copy.cashCollected.replace("{amount}", () => isolateFieldOpsValue(formatted));
      }
    }
    return trimmed;
  };
  const formatSyncSubtitle = (rawSub: string): string => {
    const trimmed = rawSub.trim();
    const pendingMatch = /^(\d+)\s+writes?\s+pending$/i.exec(trimmed);
    if (pendingMatch !== null) {
      const count = Number(pendingMatch[1]);
      const template = selectFieldOpsPluralForm(copy, "checklistSyncPending", locale, count);
      return template.replace("{count}", () => number(count));
    }
    if (trimmed.length === 0 || /^outbox\s+check$/i.test(trimmed)) {
      return copy.checklistSyncOutboxCheck;
    }
    return rawSub;
  };

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={AK_SCREEN}
      >
        <FxRow gap={8} align="stretch">
          <FxCard theme={theme} padding={12} style={{ flex: 1, borderColor: theme.borderStrong }}>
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
          <FxCard theme={theme} padding={12} style={{ flex: 1, borderColor: theme.borderStrong }}>
            <View style={{ alignItems: "center" }}>
              <FxMetric
                theme={theme}
                label={copy.failed}
                value={number(summary.failed)}
                tone="danger"
              />
            </View>
          </FxCard>
          <FxCard theme={theme} padding={12} style={{ flex: 1, borderColor: theme.borderStrong }}>
            <View style={{ alignItems: "center" }}>
              <FxMetric
                theme={theme}
                label={copy.successRate}
                value={number(successPct)}
                unit="%"
              />
            </View>
          </FxCard>
        </FxRow>

        <AkLabel theme={theme} dir={direction}>{copy.checklist}</AkLabel>
        <AkGroup theme={theme}>
          {checklist.map((item) => {
            const on = checked.has(item.id);
            const cash = item.id === "cash";
            const isSync = item.id === "sync" || item.id === "final_sync" || item.id === "final-sync";
            const label = cash
              ? copy.cashHandover
              : item.id === "parcels"
                ? copy.checklistParcels
                : item.id === "devices"
                  ? copy.checklistDevices
                  : isSync
                    ? copy.checklistSync
                    : item.label;
            const subtitle = cash
              ? [
                  cashSubtitle ?? formatCashFallbackSubtitle(item.sub),
                  props.legacyCashCounted === undefined ? undefined : formatLegacyCount(props.legacyCashCounted),
                  cashRecovery,
                ].filter(Boolean).join("\n")
              : item.id === "parcels"
                ? formatParcelsSubtitle(item.sub)
                : item.id === "devices"
                  ? (item.sub.trim().length === 0 || /^battery\s+report\s+uploaded$/i.test(item.sub.trim())
                      ? copy.checklistDevicesSub
                      : item.sub)
                  : isSync
                    ? formatSyncSubtitle(item.sub)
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
              >
                <AkRow
                  theme={theme}
                  dir={direction}
                  leading={(
                    <>
                      <AkCheck theme={theme} checked={on} />
                      <AkTile theme={theme} size={36} icon={item.icon} />
                    </>
                  )}
                  title={label}
                  sub={subtitle}
                />
              </Pressable>
            );
          })}
        </AkGroup>

        {lastRecon !== null ? (
          <AkGroup theme={theme} testID="mobile-v2-eor-last-recon">
            <FxCol gap={10} style={{ padding: 14 }}>
              <AkRow
                theme={theme}
                dir={direction}
                icon="check-double"
                tone="success"
                title={copy.reconSaved}
                sub={`${reconState(lastRecon.state)} · ${formatFieldOpsSubmittedTime(lastRecon.submittedAt, displayLocale, props.timeZone)}`}
                style={{ paddingHorizontal: 0, paddingVertical: 0, minHeight: 0 }}
              />

              <FxRow gap={MOBILE_V2_SPACING.sm} align="stretch">
                <FxCard theme={theme} soft padding={10} style={{ flex: 1 }}>
                  <FxMetric
                    theme={theme}
                    label={copy.parcels}
                    value={number(lastRecon.parcelsCount)}
                    unit={lastRecon.mismatchCount > 0 ? selectFieldOpsPluralForm(copy, "mismatchUnit", displayLocale, lastRecon.mismatchCount).replace("{count}", () => number(lastRecon.mismatchCount)) : ""}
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

              {showLegacyCash ? <Text style={text.sub}>
                {copy.cashLine
                  .replace("{declared}", () => formatMobileV2CurrencyCompact(lastRecon.cashDeclared, currency, { locale: displayLocale, exact: true }))
                  .replace("{counted}", () => formatMobileV2CurrencyCompact(lastRecon.cashCounted, currency, { locale: displayLocale, exact: true }))
                  .replace("{wallet}", () => walletLabel)}
              </Text> : (
                <FxCol gap={MOBILE_V2_SPACING.xs}>
                  {lastCash?.map(({ currency, declared, counted }) => (
                    <Text key={currency} style={text.sub}>
                      {copy.cashCurrencyLine
                        .replace("{declared}", () => formatCash(declared, currency))
                        .replace("{counted}", () => counted !== null ? formatCash(counted, currency)
                          : lastRecon.legacyCashCounted === undefined ? copy.cashUnavailable : copy.cashUnassigned)
                        .replace("{variance}", () => counted === null ? copy.cashUnavailable : formatCash(counted - declared, currency))}
                    </Text>
                  ))}
                  {lastRecon.legacyCashCounted === undefined ? null : (
                    <Text style={text.sub}>
                      {formatLegacyCount(lastRecon.legacyCashCounted)}
                    </Text>
                  )}
                  <Text style={text.sub}>
                    {lastCash === undefined || lastCash === null ? copy.cashCurrencyUnavailable : lastCash.length === 0 ? copy.noCashCollected : null}
                    {lastCash?.length === 0 || lastCash == null ? "\n" : null}
                    {copy.walletLine.replace("{wallet}", () => walletLabel)}
                  </Text>
                </FxCol>
              )}
            </FxCol>
          </AkGroup>
        ) : null}

        {props.performanceNote !== undefined ? (
          <AkGroup theme={theme}>
            <AkRow theme={theme} dir={direction} icon="star" tone="accent" title={copy.performance} sub={props.performanceNote} />
          </AkGroup>
        ) : null}
      </ScrollView>
      <AkFooter theme={theme}>
        <FxButton
          theme={theme}
          variant={allDone ? "success" : "soft"}
          full
          size="lg"
          icon="flag"
          onPress={props.onComplete}
          disabled={props.isCompleting === true || cashRecovery !== undefined}
          accessibilityLabel={allDone ? copy.handBackLabel : copy.completeChecklist}
        >
          {props.isCompleting === true
            ? copy.saving
            : allDone
              ? copy.handBack
              : selectFieldOpsPluralForm(copy, "stepsLeft", displayLocale, stepsLeft).replace("{count}", () => number(stepsLeft))}
        </FxButton>
      </AkFooter>
    </View>
  );
}
