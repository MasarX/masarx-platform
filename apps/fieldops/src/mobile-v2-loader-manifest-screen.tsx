// Mobile V2 Loader Manifest screen — pixel-faithful port of design source
// flow-loader.jsx ScrLoaderManifest. Wave-level manifest grouped by stop
// destination: top chip strip (cold-chain, weight, scanned, pending) and
// per-destination cards with header (stop id, parcels, kg) + scanned ratio
// chip + parcel rows (mono id, sku · size · kg, optional Cold chip).
//
// Parcels and totals are computed from input props — caller resolves the
// manifest source upstream (no inline business literals here).

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import { formatMobileV2Number, formatMobileV2ParcelCount } from "./mobile-v2-ops-helpers";
import { FxButton, FxCard, FxChip, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2LoaderManifestParcel {
  readonly id: string;
  /** The number shown to the loader; defaults to `id`. */
  readonly code?: string;
  readonly sku?: string;
  readonly destStopId: string;
  /** Group heading. Groups keep the server's order when it is set. */
  readonly stopLabel?: string;
  readonly size?: string;
  /** Null when no weight is recorded. */
  readonly weightKg: number | null;
  readonly cold: boolean;
  readonly scanned: boolean;
  readonly missing?: boolean;
}

export interface MobileV2LoaderManifestScreenProps {
  readonly theme: MobileV2Theme;
  readonly parcels: ReadonlyArray<MobileV2LoaderManifestParcel>;
  /** Marks a pending parcel missing, or takes the mark back. */
  readonly onToggleMissing?: (parcel: MobileV2LoaderManifestParcel) => void;
  readonly onScanNext?: () => void;
  readonly isMarking?: boolean;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

interface ManifestGroup {
  readonly stopId: string;
  readonly items: ReadonlyArray<MobileV2LoaderManifestParcel>;
  readonly weightKg: number;
  readonly scannedCount: number;
}

function groupByDest(
  parcels: ReadonlyArray<MobileV2LoaderManifestParcel>,
): ReadonlyArray<ManifestGroup> {
  const map = new Map<string, MobileV2LoaderManifestParcel[]>();
  for (const p of parcels) {
    const arr = map.get(p.destStopId);
    if (arr === undefined) {
      map.set(p.destStopId, [p]);
    } else {
      arr.push(p);
    }
  }
  const stops = Array.from(map.keys());
  if (parcels.every((p) => p.stopLabel === undefined)) stops.sort();
  return stops.map((stopId) => {
    const items = map.get(stopId) ?? [];
    const weightKg = items.reduce((n, p) => n + (p.weightKg ?? 0), 0);
    const scannedCount = items.filter((p) => p.scanned).length;
    return { stopId, items, weightKg, scannedCount };
  });
}

function formatWeightKg(weightKg: number, displayLocale: string): string {
  return formatMobileV2Number(weightKg, displayLocale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

function parcelLine(
  p: MobileV2LoaderManifestParcel,
  displayLocale: string,
  strings: FieldOpsStrings,
  unit: string,
): string {
  if (p.sku !== undefined && p.size !== undefined && p.weightKg !== null) {
    return formatFieldOpsTemplate(
      strings.loaderManifestScreen.parcelMeta,
      { sku: p.sku, size: p.size, weight: formatMobileV2Number(p.weightKg, displayLocale), unit },
      displayLocale,
    );
  }
  const state = p.scanned
    ? strings.manifestDetailScreen.statusNotes.scanned
    : p.missing === true
      ? strings.manifestDetailScreen.statusNotes.missing
      : strings.routeLoad.pending;
  return p.weightKg === null
    ? state
    : formatFieldOpsTemplate(
        strings.lookupScreen.metaPair,
        { primary: state, secondary: `${formatMobileV2Number(p.weightKg, displayLocale)} ${unit}` },
        displayLocale,
      );
}

export function MobileV2LoaderManifestScreen(
  props: MobileV2LoaderManifestScreenProps,
): React.ReactElement {
  const { theme, parcels } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.loaderManifestScreen;
  // The one kg unit label (also used by the stop detail weight line).
  const unit = strings.routeStopDetail.kg;
  const writingDirection = resolveDirectionForLocale(locale);
  const groups = React.useMemo(() => groupByDest(parcels), [parcels]);
  const coldCount = parcels.filter((p) => p.cold).length;
  const totalWeight = parcels.reduce((n, p) => n + (p.weightKg ?? 0), 0);
  const scanned = parcels.filter((p) => p.scanned).length;
  const missing = parcels.filter((p) => p.missing === true).length;
  const pending = parcels.length - scanned - missing;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          // Design splits the screen into a chip block (padding 12px 16px)
          // and a card block (padding 4px 16px 16px): screen top is 12px
          // and the chip-row→card-column gap nets to 12+4=16px.
          paddingTop: MOBILE_V2_SPACING["2xl"],
          paddingHorizontal: MOBILE_V2_SPACING["4xl"],
          rowGap: MOBILE_V2_SPACING["4xl"],
          paddingBottom: 96,
        }}
      >
        {/* Summary chips — design canvas s-loader-manifest fits all 4
            chips on one row (Cold-chain N · Total Xkg · Scanned N ·
            Pending N). Use the smaller `sm` gap so chips don't wrap to
            a 2nd row inside the 380px artboard, matching the design's
            single-line chip strip. */}
        <FxRow gap={MOBILE_V2_SPACING.sm} wrap>
          <FxChip theme={theme} tone="info" dense icon="package">
            {formatFieldOpsTemplate(
              copy.coldChainChip,
              { count: formatMobileV2Number(coldCount, displayLocale) },
              displayLocale,
            )}
          </FxChip>
          <FxChip theme={theme} dense>
            {formatFieldOpsTemplate(
              copy.totalWeightChip,
              { weight: formatWeightKg(totalWeight, displayLocale), unit },
              displayLocale,
            )}
          </FxChip>
          <FxChip theme={theme} tone="success" dense icon="check">
            {formatFieldOpsTemplate(
              copy.scannedChip,
              { count: formatMobileV2Number(scanned, displayLocale) },
              displayLocale,
            )}
          </FxChip>
          <FxChip theme={theme} tone="warning" dense>
            {formatFieldOpsTemplate(
              copy.pendingChip,
              { count: formatMobileV2Number(pending, displayLocale) },
              displayLocale,
            )}
          </FxChip>
          {missing > 0 ? (
            <FxChip theme={theme} tone="danger" dense icon="alert">
              {formatFieldOpsTemplate(
                copy.missingChip,
                { count: formatMobileV2Number(missing, displayLocale) },
                displayLocale,
              )}
            </FxChip>
          ) : null}
        </FxRow>

        {/* Grouped cards */}
        <FxCol gap={MOBILE_V2_SPACING["2xl"]}>
          {groups.map((g) => (
            <FxCard key={g.stopId} theme={theme} padding={0}>
              {/* Group header */}
              <View
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  backgroundColor: theme.surfaceAlt,
                  borderBottomColor: theme.border,
                  borderBottomWidth: 1,
                  borderTopLeftRadius: MOBILE_V2_RADII.card - 1,
                  borderTopRightRadius: MOBILE_V2_RADII.card - 1,
                }}
              >
                <FxRow justify="space-between" align="center">
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    {g.items[0]?.stopLabel !== undefined ? (
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                          color: theme.ink,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                        }}
                        numberOfLines={1}
                      >
                        {g.items[0].stopLabel}
                      </Text>
                    ) : (
                      <FxLtrText
                        style={{
                          fontSize: 13,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                          color: theme.ink,
                          fontFamily: MOBILE_V2_FONT_MONO,
                          alignSelf: "flex-start",
                        }}
                        numberOfLines={1}
                      >
                        {g.stopId}
                      </FxLtrText>
                    )}
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                      numberOfLines={1}
                    >
                      {formatFieldOpsTemplate(
                        copy.groupSummary,
                        {
                          parcels: formatMobileV2ParcelCount(g.items.length, displayLocale),
                          weight: formatWeightKg(g.weightKg, displayLocale),
                          unit,
                        },
                        displayLocale,
                      )}
                    </Text>
                  </FxCol>
                  <FxChip
                    theme={theme}
                    tone={g.scannedCount === g.items.length ? "success" : "warning"}
                    dense
                    mono
                    dir="ltr"
                  >
                    {`${formatMobileV2Number(g.scannedCount, displayLocale)}/${formatMobileV2Number(g.items.length, displayLocale)}`}
                  </FxChip>
                </FxRow>
              </View>

              {/* Parcel rows — design source gives EVERY row (incl. the
                  last) a 1px bottom border, so the card is 1px taller per
                  group than a last-row-borderless variant. */}
              <FxCol>
                {g.items.map((p) => (
                  <View
                    key={p.id}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 10,
                      borderBottomColor: theme.border,
                      borderBottomWidth: 1,
                    }}
                  >
                    <FxRow gap={MOBILE_V2_SPACING.xl} align="center">
                      <View
                        style={{
                          width: 28,
                          height: 28,
                          borderRadius: 8,
                          backgroundColor: p.scanned ? theme.successSoft : p.missing === true ? theme.dangerSoft : theme.surfaceAlt,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <FxIcon
                          name={p.scanned ? "check" : p.missing === true ? "alert" : "package"}
                          size={14}
                          color={p.scanned ? theme.success : p.missing === true ? theme.danger : theme.muted}
                          stroke={2.2}
                        />
                      </View>
                      <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                        <FxLtrText
                          style={{
                            fontSize: 12.5,
                            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                            fontFamily: MOBILE_V2_FONT_MONO,
                            color: theme.ink,
                            alignSelf: "flex-start",
                          }}
                          numberOfLines={1}
                        >
                          {p.code ?? p.id}
                        </FxLtrText>
                        <Text
                          style={{
                            fontSize: 11,
                            color: theme.muted,
                            fontFamily: MOBILE_V2_FONT_SANS,
                            writingDirection,
                          }}
                          numberOfLines={1}
                        >
                          {parcelLine(p, displayLocale, strings, unit)}
                        </Text>
                      </FxCol>
                      {p.cold ? (
                        <FxChip theme={theme} tone="info" dense icon="package">
                          {copy.coldChip}
                        </FxChip>
                      ) : null}
                      {props.onToggleMissing !== undefined && !p.scanned ? (
                        <FxButton
                          theme={theme}
                          variant="soft"
                          disabled={props.isMarking}
                          onPress={() => props.onToggleMissing?.(p)}
                          accessibilityLabel={formatFieldOpsTemplate(
                            p.missing === true ? copy.undoMissingA11y : strings.manifestDetailScreen.markMissingA11y,
                            { parcelId: p.code ?? p.id },
                            displayLocale,
                          )}
                        >
                          {p.missing === true ? strings.loaderScan.undo : strings.routeLoad.markMissing}
                        </FxButton>
                      ) : null}
                    </FxRow>
                  </View>
                ))}
              </FxCol>
            </FxCard>
          ))}

          {groups.length === 0 ? (
            <FxCard theme={theme} padding={24}>
              <Text
                style={{
                  textAlign: "center",
                  fontSize: 12,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.emptyManifest}
              </Text>
            </FxCard>
          ) : null}
        </FxCol>

        {/* Design canvas s-loader-manifest artboard ends after the
            grouped cards with no trailing summary line. Earlier "N
            parcels · M stops" footer was an audit placeholder that
            inflated the artboard footer area and dominated bottom-
            tile pixel-diff. */}
        {props.onScanNext !== undefined && pending > 0 ? (
          <FxButton theme={theme} variant="primary" full size="lg" icon="scan" onPress={props.onScanNext}>
            {formatFieldOpsTemplate(copy.scanNext, { count: formatMobileV2Number(pending, displayLocale) }, displayLocale)}
          </FxButton>
        ) : null}
      </ScrollView>
    </View>
  );
}
