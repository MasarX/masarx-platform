// Mobile V2 Returns to hub screen — pixel-faithful port of design source
// flow-network-extras.jsx ScrReturns. Driver returns failed/RTO stops to
// the hub: chrome hero (count + scan), failed list with mark-returned,
// returned list (read-only), empty state, and cash-drop CTA at bottom.
// Inputs are row-driven via props; production sources via
// resolve_fieldops_returns_v1.

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
} from "./i18n";
import { AK_SCREEN, AkFooter, AkGroup, AkLabel, AkRow, AkTile, akText } from "./mobile-v2-account-kit";
import { FxButton, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
  formatMobileV2ParcelCount,
  shortFieldOpsId,
} from "./mobile-v2-ops-helpers";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import { MOBILE_V2_TYPE_WEIGHTS, type MobileV2Theme } from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2ReturnsStop {
  readonly id: string;
  readonly seq: number;
  readonly customer: string;
  readonly addr: string;
  readonly parcels: number;
  readonly failReason: string;
}

export interface MobileV2ReturnsRtoStop {
  readonly id: string;
  readonly stopId?: string;
  readonly customer: string;
  readonly parcels: number;
}

export interface MobileV2ReturnsReadback {
  readonly decisionLogId: string;
  readonly stopId: string;
  readonly returnedId: string;
  readonly customer: string;
  readonly parcels: number;
}

export interface MobileV2ReturnsScreenProps {
  readonly theme: MobileV2Theme;
  readonly failed: ReadonlyArray<MobileV2ReturnsStop>;
  readonly returned: ReadonlyArray<MobileV2ReturnsRtoStop>;
  readonly latestReturn?: MobileV2ReturnsReadback | null;
  readonly returningStopId?: string | null;
  /** Amount of cash collected today (raw number). Currency-agnostic. */
  readonly codCollected: number;
  /** Recorded ISO currency code, if present. */
  readonly currency?: string;
  readonly locale?: string;
  readonly onMarkReturned: (stopId: string) => void;
  readonly onScanPress?: () => void;
  readonly onCashDropPress?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2ReturnsScreen(
  props: MobileV2ReturnsScreenProps,
): React.ReactElement {
  const { theme, failed, returned } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).returnsScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const text = akText(theme, writingDirection);
  // Only what is still on the vehicle; returned parcels are listed below.
  const parcelsToReturn = failed.reduce((n, s) => n + s.parcels, 0);
  const parcelUnit = selectFieldOpsPluralForm(copy, "parcelUnit", displayLocale, parcelsToReturn);
  const heroScanHint = selectFieldOpsPluralForm(copy, "heroScanHint", displayLocale, failed.length)
    .replace("{count}", () => formatMobileV2Number(failed.length, displayLocale));
  const codAmountLabel = formatMobileV2CurrencyCompact(props.codCollected, props.currency, {
    locale: displayLocale,
  });

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={AK_SCREEN}>
        {failed.length > 0 ? (
          <AkGroup theme={theme}>
            <View style={{ padding: 14, rowGap: 6 }}>
              <AkLabel theme={theme} dir={writingDirection}>{copy.bringBackToHub}</AkLabel>
              <FxRow gap={6} align="flex-end">
                <Text style={{ ...text.value, fontSize: 32, lineHeight: 38 }}>
                  {formatMobileV2Number(parcelsToReturn, displayLocale)}
                </Text>
                <Text style={{ ...text.sub, fontSize: 14, paddingBottom: 5 }}>{parcelUnit}</Text>
              </FxRow>
              <Text style={text.sub}>{heroScanHint}</Text>
            </View>
          </AkGroup>
        ) : null}

        {failed.length > 0 ? (
          <AkLabel theme={theme} dir={writingDirection}>
            {formatFieldOpsTemplate(
              copy.failedDeliveryHeading,
              { count: formatMobileV2Number(failed.length, displayLocale) },
              displayLocale,
            )}
          </AkLabel>
        ) : null}
        {failed.length > 0 ? (
          <AkGroup theme={theme}>
            {failed.map((s) => (
              <AkRow
                key={s.id}
                theme={theme}
                dir={writingDirection}
                leading={<AkTile theme={theme} tone="warning">{formatMobileV2Number(s.seq, displayLocale)}</AkTile>}
                title={s.customer}
                titleLines={1}
                sub={<Text style={text.sub} numberOfLines={1}>{s.addr}</Text>}
                below={(
                  <Text style={{ ...text.sub, fontSize: 12, color: theme.inkSoft, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }} numberOfLines={2}>
                    {formatFieldOpsTemplate(
                      copy.failedStopMeta,
                      {
                        parcels: formatMobileV2ParcelCount(s.parcels, displayLocale),
                        reason: s.failReason,
                      },
                      displayLocale,
                    )}
                  </Text>
                )}
                right={(
                  <FxButton
                    theme={theme}
                    variant="soft"
                    size="md"
                    onPress={() => props.onMarkReturned(s.id)}
                    disabled={props.returningStopId === s.id}
                    accessibilityLabel={formatFieldOpsTemplate(
                      copy.markReturnedA11y,
                      { customer: s.customer },
                      displayLocale,
                    )}
                    style={{ borderWidth: 1, borderColor: theme.borderStrong }}
                  >
                    {props.returningStopId === s.id ? copy.saving : copy.markReturned}
                  </FxButton>
                )}
              />
            ))}
          </AkGroup>
        ) : null}

        {returned.length > 0 ? (
          <AkLabel theme={theme} dir={writingDirection}>
            {formatFieldOpsTemplate(
              copy.returnedHeading,
              { count: formatMobileV2Number(returned.length, displayLocale) },
              displayLocale,
            )}
          </AkLabel>
        ) : null}
        {returned.length > 0 ? (
          <AkGroup theme={theme}>
            {returned.map((s) => (
              <AkRow
                key={s.id}
                theme={theme}
                dir={writingDirection}
                icon="check"
                tone="success"
                title={s.customer}
                titleLines={1}
                sub={formatFieldOpsTemplate(
                  copy.returnedStopMeta,
                  { id: s.id, parcels: formatMobileV2ParcelCount(s.parcels, displayLocale) },
                  displayLocale,
                )}
                right={<FxChip theme={theme} tone="success">{copy.returnedBadge}</FxChip>}
              />
            ))}
          </AkGroup>
        ) : null}

        {/* Same-context confirmation for the latest returned stop */}
        {props.latestReturn !== undefined && props.latestReturn !== null ? (
          <AkGroup theme={theme} accent>
            <AkRow
              theme={theme}
              dir={writingDirection}
              icon="check"
              tone="success"
              title={copy.latestReturnSaved}
              sub={formatFieldOpsTemplate(
                copy.latestReturnSummary,
                {
                  customer: props.latestReturn.customer,
                  returnedId: props.latestReturn.returnedId,
                  parcels: formatMobileV2ParcelCount(props.latestReturn.parcels, displayLocale),
                },
                displayLocale,
              )}
              below={(
                <Text style={{ ...text.sub, fontSize: 12 }}>
                  {formatFieldOpsTemplate(
                    copy.latestReturnDecision,
                    {
                      decisionId: shortFieldOpsId(props.latestReturn.decisionLogId),
                      stopId: shortFieldOpsId(props.latestReturn.stopId),
                    },
                    displayLocale,
                  )}
                </Text>
              )}
              right={<FxChip theme={theme} tone="success">{copy.returnedBadge}</FxChip>}
            />
          </AkGroup>
        ) : null}

        {failed.length === 0 && returned.length === 0 ? (
          <FxCol gap={10} style={{ alignItems: "center", paddingVertical: 32 }}>
            <AkTile theme={theme} size={48} icon="check" tone="success" />
            <Text style={text.title}>{copy.emptyTitle}</Text>
            <Text style={{ ...text.sub, textAlign: "center" }}>{copy.emptyBody}</Text>
          </FxCol>
        ) : null}

        {(() => {
          const cashDropText = formatFieldOpsTemplate(copy.cashDropCta, { amount: codAmountLabel }, displayLocale);
          return (
            <FxButton
              theme={theme}
              variant="ghost"
              full
              icon="cash"
              onPress={props.onCashDropPress}
              accessibilityLabel={`${cashDropText} — ${copy.openCashDropA11y}`}
            >
              {cashDropText}
            </FxButton>
          );
        })()}
      </ScrollView>
      <AkFooter theme={theme}>
        <FxButton
          theme={theme}
          variant="primary"
          size="lg"
          full
          icon="scan"
          onPress={props.onScanPress}
          accessibilityLabel={`${copy.scan} — ${copy.scanParcelA11y}`}
        >
          {copy.scan}
        </FxButton>
      </AkFooter>
    </View>
  );
}
