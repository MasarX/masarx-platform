// The parcels of one trip or merchant pickup against its list: how many are
// loaded, each parcel's state, and the scan and report actions.

import * as React from "react";
import type { StyleProp, ViewStyle } from "react-native";

import type { FieldOpsStrings } from "./i18n";
import {
  HkFigure,
  HkLabel,
  HkList,
  HkRing,
  HkRow,
  HkScreen,
  HkTile,
  useHkLocale,
  type HkTone,
} from "./mobile-v2-hub-kit";
import { FxButton } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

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

function lineMeta(
  status: MobileV2ManifestLineStatus,
  strings: FieldOpsStrings,
): { readonly tone: HkTone; readonly icon: "check" | "package" | "alert"; readonly note: string } {
  const notes = strings.manifestDetailScreen.statusNotes;
  switch (status) {
    case "scanned":
      return { tone: "success", icon: "check", note: notes.scanned };
    case "missing":
      return { tone: "danger", icon: "alert", note: notes.missing };
    case "extra":
      return { tone: "warning", icon: "alert", note: notes.extra };
    case "pending":
      return { tone: "neutral", icon: "package", note: strings.loaderManifestScreen.notLoaded };
  }
}

export function MobileV2ManifestDetailScreen(
  props: MobileV2ManifestDetailScreenProps,
): React.ReactElement {
  const { theme, lines } = props;
  const { strings, num, fill, pair } = useHkLocale(props.locale);
  const copy = strings.manifestDetailScreen;
  const isTrip = props.tripLeg !== undefined;
  // Extra parcels are not part of the list being counted.
  const listed = lines.filter((l) => l.status !== "extra").length;
  const scanned = lines.filter((l) => l.status === "scanned").length;
  const pct = listed > 0 ? Math.round((scanned / listed) * 100) : 0;
  const from = props.waybillId === undefined
    ? props.manifestId
    : fill(copy.waybillSealedAtHub, { waybillId: props.waybillId });

  return (
    <HkScreen
      theme={theme}
      locale={props.locale}
      style={props.style}
      footer={props.readOnly === true ? undefined : (
        <>
          {isTrip && props.onScanParcel === undefined ? null : (
            <FxButton theme={theme} variant="primary" size="lg" full icon="scan" onPress={props.onScanParcel}>
              {strings.detail.scanParcel}
            </FxButton>
          )}
          <FxButton theme={theme} variant="soft" size="lg" full icon="flag" onPress={props.onReportDiscrepancy}>
            {copy.reportDiscrepancy}
          </FxButton>
        </>
      )}
    >
      <HkFigure
        theme={theme}
        label={isTrip ? strings.manifestDetailScreen.statusNotes.scanned : copy.originMerchant}
        value={num(scanned)}
        total={num(listed)}
        sub={isTrip ? props.tripLeg : pair(pair(props.originMerchant ?? "", props.originCity ?? ""), from)}
        right={<HkRing theme={theme} pct={pct} label={`${num(pct)}%`} />}
      />
      <HkLabel theme={theme}>{strings.trips.parcels}</HkLabel>
      <HkList theme={theme}>
        {lines.length === 0 ? <HkRow theme={theme} title={copy.emptyParcels} titleTone="muted" /> : lines.map((line) => {
          const meta = lineMeta(line.status, strings);
          const code = line.code ?? line.id;
          const canMark = props.readOnly !== true && line.status !== "scanned" && line.status !== "missing"
            && !(isTrip && line.status === "extra");
          const canUndo = props.readOnly !== true && props.onUndoMissing !== undefined && line.status === "missing";
          return (
            <HkRow
              key={line.id}
              theme={theme}
              lead={<HkTile theme={theme} icon={meta.icon} tone={meta.tone} />}
              title={code}
              code
              sub={meta.note}
              right={!canMark && !canUndo ? undefined : (
                <FxButton
                  theme={theme}
                  variant="soft"
                  disabled={props.isBusy}
                  onPress={() => (canUndo ? props.onUndoMissing : props.onMarkMissing)?.(line.id)}
                  accessibilityLabel={fill(
                    canUndo ? strings.loaderManifestScreen.undoMissingA11y : copy.markMissingA11y,
                    { parcelId: code },
                  )}
                >
                  {canUndo ? strings.loaderScan.undo : strings.loaderManifestScreen.markMissing}
                </FxButton>
              )}
            />
          );
        })}
      </HkList>
    </HkScreen>
  );
}
