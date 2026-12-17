// Mobile V2 CashDrop inline sheet — port of design source flow-extras.jsx
// `SheetCashDrop`. The driver hands the day's COD cash to the hub safe:
// a single counted amount entered on an on-screen numberpad, an optional
// sealed-envelope photo, and an optional hub-cashier acknowledgement — all
// gated by `mobile_cash_policy` (requirePhoto / requireCounterSig come from
// props so nothing is hardcoded). Variance against the expected total is
// surfaced inline and auto-flagged for supervisor approval.

import * as React from "react";
import { Text as NativeText, TextInput, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText, resolveFieldOpsInputStyle } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "./i18n";
import {
  FxButton,
  FxCard,
  FxCol,
  FxField,
  FxNumberPad,
  FxPhotoCapture,
  FxRow,
} from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import {
  formatMobileV2Amount,
  formatMobileV2CurrencyCompact,
  resolveMobileV2CurrencySymbol,
} from "./mobile-v2-ops-helpers";
import {
  computeMobileV2CashDropVariance,
  isMobileV2CashDropReady,
} from "./mobile-v2-sheet-readiness";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2CashDropSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  /** Total cash expected (resolved upstream from open COD). */
  readonly expectedSar: number;
  /**
   * ISO currency code resolved upstream from `mobile_cash_policy`. The
   * sheet does not embed a literal currency symbol — per AGENTS.md it
   * resolves the symbol via `formatMobileV2CurrencyCompact` keyed by
   * this code.
   */
  readonly currency: string;
  /** Counted-amount digit string driving the numberpad readout. */
  readonly countedValue: string;
  readonly onCountedChange: (next: string) => void;
  /** mobile_cash_policy flags — resolved upstream, never hardcoded here. */
  readonly requirePhoto: boolean;
  readonly requireCounterSig: boolean;
  readonly photoCaptured: boolean;
  readonly onCapturePhoto: () => void;
  /** Hub-cashier employee id acknowledging the hand-over. */
  readonly cashierId: string;
  readonly onCashierIdChange: (next: string) => void;
  readonly locale?: string;
  readonly onSubmit: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2CashDropSheet(
  props: MobileV2CashDropSheetProps,
): React.ReactElement {
  const { theme } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).cashDropSheet;
  const writingDirection = resolveDirectionForLocale(locale);
  // Currency symbol resolved through the centralized formatter (SAR → SAR,
  // AED → د.إ) so no currency literal is hardcoded here (#2063).
  const currency = props.currency;
  const currencySymbol = resolveMobileV2CurrencySymbol(currency);
  const counted = Number.parseInt(props.countedValue, 10);
  const countedSar = Number.isFinite(counted) && counted > 0 ? counted : 0;
  const variance = computeMobileV2CashDropVariance(countedSar, props.expectedSar);
  const exact = variance === 0;
  const ready = isMobileV2CashDropReady({
    countedSar,
    requirePhoto: props.requirePhoto,
    photoCaptured: props.photoCaptured,
    requireCounterSig: props.requireCounterSig,
    cashierId: props.cashierId,
  });

  const expectedAmountLabel = formatMobileV2CurrencyCompact(props.expectedSar, currency, {
    locale: displayLocale,
  });
  const varianceAmountLabel = formatMobileV2Amount(Math.abs(variance), displayLocale);
  const varianceCurrencyLabel = formatMobileV2CurrencyCompact(Math.abs(variance), currency, {
    locale: displayLocale,
  });

  const countedHint = exact
    ? copy.exactMatchHint
    : formatFieldOpsTemplate(
        variance > 0 ? copy.overByHint : copy.shortByHint,
        { amount: varianceAmountLabel },
        displayLocale,
      );

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      subtitle={formatFieldOpsTemplate(
        copy.subtitle,
        { amount: expectedAmountLabel },
        displayLocale,
      )}
      style={props.style}
      primary={
        <FxButton
          theme={theme}
          variant={ready ? "success" : "soft"}
          full
          size="lg"
          icon="cash"
          disabled={!ready}
          onPress={props.onSubmit}
          accessibilityLabel={copy.submitA11y}
        >
          {ready ? copy.submitReadyCta : copy.submitIncompleteCta}
        </FxButton>
      }
    >
      <FxCol gap={14} style={{ paddingTop: MOBILE_V2_SPACING.lg }}>
        <FxField theme={theme} label={copy.cashCountedLabel} hint={countedHint}>
          <FxNumberPad
            theme={theme}
            value={props.countedValue}
            onChange={props.onCountedChange}
            suffix={currencySymbol}
          />
        </FxField>

        {props.requirePhoto ? (
          <FxField theme={theme} label={copy.envelopePhotoLabel}>
            <FxPhotoCapture
              theme={theme}
              taken={props.photoCaptured}
              onCapture={props.onCapturePhoto}
              label={copy.envelopePhotoPrompt}
              accessibilityLabel={
                props.photoCaptured
                  ? copy.envelopePhotoRetakeA11y
                  : copy.envelopePhotoCaptureA11y
              }
            />
          </FxField>
        ) : null}

        {props.requireCounterSig ? (
          <FxField theme={theme} label={copy.hubCashierLabel}>
            <TextInput
              value={props.cashierId}
              onChangeText={props.onCashierIdChange}
              placeholder={copy.cashierIdPlaceholder}
              placeholderTextColor={theme.muted}
              accessibilityLabel={copy.cashierIdA11y}
              style={resolveFieldOpsInputStyle(
                {
                  paddingVertical: 10,
                  paddingHorizontal: 12,
                  fontSize: 13,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  backgroundColor: theme.surface,
                  borderColor: theme.border,
                  borderWidth: 1,
                  borderRadius: 10,
                  color: theme.ink,
                  writingDirection,
                },
                props.cashierId,
                copy.cashierIdPlaceholder,
              )}
            />
          </FxField>
        ) : null}

        {!exact ? (
          <FxCard
            theme={theme}
            padding={12}
            style={{ backgroundColor: theme.warningSoft, borderColor: theme.warning }}
          >
            <FxRow gap={MOBILE_V2_SPACING.lg} align="center">
              <FxIcon name="alert" size={16} color={theme.warning} />
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.caption,
                  color: theme.warning,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  flex: 1,
                  writingDirection,
                }}
              >
                {formatFieldOpsTemplate(
                  variance > 0 ? copy.surplusBanner : copy.shortageBanner,
                  { amount: varianceCurrencyLabel },
                  displayLocale,
                )}
              </Text>
            </FxRow>
          </FxCard>
        ) : null}
      </FxCol>
    </MobileV2BottomSheet>
  );
}
