// The parcels of one trip or waybill: how many are scanned, what is left, and
// the actions on each parcel. Parcel state arrives as data.

import * as React from "react";
import Svg, { Circle } from "react-native-svg";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { formatFieldOpsTemplate, getStrings, resolveLocaleCode, type FieldOpsStrings } from "./i18n";
import type { MobileV2IconName } from "./mobile-v2-icon";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import {
  FxButton,
  FxCard,
  FxChip,
  FxChipButton,
  FxListCard,
  FxListRow,
  FxRow,
  FxSectionHead,
} from "./mobile-v2-primitives";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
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

export type MobileV2ManifestLineStatus = "scanned" | "pending" | "missing" | "extra";

export interface MobileV2ManifestLine {
  readonly id: string;
  /** The parcel number shown to the driver; defaults to `id`. */
  readonly code?: string;
  readonly status: MobileV2ManifestLineStatus;
}

export interface MobileV2ManifestDetailScreenProps {
  readonly theme: MobileV2Theme;
  readonly manifestId: string;
  /** Left out for a trip, which carries parcels of many merchants. */
  readonly originMerchant?: string;
  readonly originCity?: string;
  readonly waybillId?: string;
  /** Shown in place of the merchant: where the trip goes. */
  readonly tripLeg?: string;
  readonly lines: ReadonlyArray<MobileV2ManifestLine>;
  readonly locale?: string;
  readonly onScanParcel?: () => void;
  readonly onMarkMissing?: (parcelId: string) => void;
  readonly onUndoMissing?: (parcelId: string) => void;
  /** The person may see this manifest but not change it: no actions are shown. */
  readonly readOnly?: boolean;
  readonly isBusy?: boolean;
  readonly onReportDiscrepancy?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

// Status notes come only from the catalog, by status key ("pending" reuses
// routeLoad.pending); the line carries no display text of its own.
function lineMeta(
  status: MobileV2ManifestLineStatus,
  strings: FieldOpsStrings,
): { readonly tone: FxChipTone; readonly icon: MobileV2IconName; readonly note: string } {
  const notes = strings.manifestDetailScreen.statusNotes;
  switch (status) {
    case "scanned":
      return { tone: "success", icon: "check", note: notes.scanned };
    case "missing":
      return { tone: "danger", icon: "alert", note: notes.missing };
    case "extra":
      return { tone: "warning", icon: "alert", note: notes.extra };
    case "pending":
      return { tone: "warning", icon: "package", note: strings.routeLoad.pending };
  }
}

const RING = 72;
const RING_RADIUS = 31;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

export function MobileV2ManifestDetailScreen(
  props: MobileV2ManifestDetailScreenProps,
): React.ReactElement {
  const { theme, lines } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const strings = getStrings(resolveLocaleCode(displayLocale));
  const copy = strings.manifestDetailScreen;
  const number = (value: number): string => formatMobileV2Number(value, displayLocale);
  const [scannedOnly, setScannedOnly] = React.useState(false);
  const scanned = lines.filter((line) => line.status === "scanned");
  const left = lines.filter((line) => line.status !== "scanned");
  const share = lines.length === 0 ? 0 : scanned.length / lines.length;
  const isComplete = lines.length > 0 && left.length === 0;
  const muted = { color: theme.muted, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS } as const;

  const row = (line: MobileV2ManifestLine): React.ReactElement => {
    const meta = lineMeta(line.status, strings);
    const code = line.code ?? line.id;
    const showMissingCta = props.readOnly !== true && line.status !== "scanned" && line.status !== "missing"
      && !(props.tripLeg !== undefined && line.status === "extra");
    const showUndo = props.readOnly !== true && props.onUndoMissing !== undefined && line.status === "missing";
    return (
      <FxListRow
        key={line.id}
        theme={theme}
        icon={meta.icon}
        tone={meta.tone}
        title={code}
        titleMono
        sub={meta.note}
        right={showMissingCta ? (
          <FxButton
            theme={theme}
            variant="ghost"
            size="sm"
            icon="alert"
            disabled={props.isBusy}
            onPress={() => props.onMarkMissing?.(line.id)}
            accessibilityLabel={formatFieldOpsTemplate(copy.markMissingA11y, { parcelId: code }, displayLocale)}
          >
            {strings.routeLoad.markMissing}
          </FxButton>
        ) : showUndo ? (
          <FxButton
            theme={theme}
            variant="ghost"
            size="sm"
            icon="undo"
            disabled={props.isBusy}
            onPress={() => props.onUndoMissing?.(line.id)}
            accessibilityLabel={formatFieldOpsTemplate(strings.loaderManifestScreen.undoMissingA11y, { parcelId: code }, displayLocale)}
          >
            {strings.loaderScan.undo}
          </FxButton>
        ) : undefined}
      />
    );
  };

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: MOBILE_V2_SPACING["4xl"], rowGap: MOBILE_V2_SPACING["2xl"] }}
      >
        <FxCard theme={theme}>
          <FxRow gap={MOBILE_V2_SPACING["2xl"]} align="center">
            <View style={{ flex: 1, minWidth: 0 }}>
              <FxSectionHead theme={theme} label={strings.pod.scanned} style={{ paddingTop: 0 }} />
              <View {...({ dir: "ltr" } as object)} style={{ flexDirection: "row", direction: "ltr", alignSelf: "flex-start" }}>
                <Text style={{ color: theme.ink, fontSize: 34, fontFamily: MOBILE_V2_FONT_MONO, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold }}>
                  {number(scanned.length)}
                </Text>
                <Text style={{ color: theme.muted, fontSize: 34, fontFamily: MOBILE_V2_FONT_MONO }}>{`/${number(lines.length)}`}</Text>
              </View>
              {left.length > 0 ? (
                <Text style={{ ...muted, color: theme.warning }}>{copy.notScanned.replace("{count}", () => number(left.length))}</Text>
              ) : isComplete ? (
                <FxRow><FxChip theme={theme} tone="success" icon="check">{copy.complete}</FxChip></FxRow>
              ) : null}
            </View>
            <View style={{ width: RING, height: RING, alignItems: "center", justifyContent: "center" }}>
              <Svg width={RING} height={RING} style={{ position: "absolute" }}>
                <Circle cx={RING / 2} cy={RING / 2} r={RING_RADIUS} fill="none" stroke={theme.borderStrong} strokeWidth={6} />
                <Circle
                  cx={RING / 2}
                  cy={RING / 2}
                  r={RING_RADIUS}
                  fill="none"
                  stroke={isComplete ? theme.success : theme.accent}
                  strokeWidth={6}
                  strokeDasharray={`${RING_LENGTH * share} ${RING_LENGTH}`}
                  transform={`rotate(-90 ${RING / 2} ${RING / 2})`}
                />
              </Svg>
              <Text style={{ color: theme.ink, fontSize: 14, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
                {strings.sortationScreen.percentShort.replace("{pct}", () => number(Math.round(share * 100)))}
              </Text>
            </View>
          </FxRow>
          <View style={{ marginTop: MOBILE_V2_SPACING.lg, rowGap: 2 }}>
            <Text numberOfLines={1} style={{ color: theme.ink, fontSize: 15, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
              {props.tripLeg ?? formatFieldOpsTemplate(
                strings.lookupScreen.metaPair,
                { primary: props.originMerchant ?? "", secondary: props.originCity ?? "" },
                displayLocale,
              )}
            </Text>
            <Text numberOfLines={1} style={muted}>
              {props.waybillId === undefined
                ? props.manifestId
                : formatFieldOpsTemplate(copy.waybillSealedAtHub, { waybillId: props.waybillId }, displayLocale)}
            </Text>
          </View>
        </FxCard>

        {lines.length === 0 ? (
          <FxCard theme={theme}><Text style={{ ...muted, textAlign: "center" }}>{copy.emptyParcels}</Text></FxCard>
        ) : (
          <>
            <FxRow gap={MOBILE_V2_SPACING.md} wrap>
              {([[false, copy.leftFilter, left.length], [true, strings.loaderManifestScreen.scannedChip, scanned.length]] as const).map(([only, label, count]) => {
                const text = label.replace("{count}", () => number(count));
                return (
                  <FxChipButton
                    key={label}
                    theme={theme}
                    label={text}
                    accessibilityLabel={text}
                    selectable
                    active={scannedOnly === only}
                    onPress={() => setScannedOnly(only)}
                  />
                );
              })}
            </FxRow>
            {!scannedOnly && left.length > 0 ? <FxListCard theme={theme}>{left.map(row)}</FxListCard> : null}
            {scanned.length > 0 ? (
              <>
                {scannedOnly ? null : <FxSectionHead theme={theme} label={strings.pod.scanned} style={{ paddingVertical: 0 }} />}
                <FxListCard theme={theme}>{scanned.map(row)}</FxListCard>
              </>
            ) : null}
          </>
        )}
      </ScrollView>

      {props.readOnly === true ? null : (
        <View
          style={{
            paddingHorizontal: MOBILE_V2_SPACING["4xl"],
            paddingVertical: MOBILE_V2_SPACING["2xl"],
            rowGap: MOBILE_V2_SPACING.md,
            borderTopWidth: 1,
            borderTopColor: theme.border,
            backgroundColor: theme.surface,
          }}
        >
          {props.tripLeg !== undefined && props.onScanParcel === undefined ? null : (
            <FxButton theme={theme} variant="primary" full size="lg" icon="scan" onPress={props.onScanParcel}>
              {left.length > 0 ? strings.loaderManifestScreen.scanNext.replace("{count}", () => number(left.length)) : strings.detail.scanParcel}
            </FxButton>
          )}
          <FxButton theme={theme} variant="outline-danger" full size="md" onPress={props.onReportDiscrepancy}>
            {copy.reportDiscrepancy}
          </FxButton>
        </View>
      )}
    </View>
  );
}
