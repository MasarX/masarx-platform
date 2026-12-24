// Mobile V2 Manifest Detail screen — pixel-faithful port of design source
// flow-network-extras.jsx ScrManifest. Single waybill from a trip: origin
// merchant card (origin label + waybill mono id + complete/short-scan
// chip), parcel rows (mono parcel id + scan state + "Mark missing" CTA
// when not yet scanned), and two stacked footer actions (Scan parcel,
// Report manifest discrepancy in danger tone).
//
// Parcel state arrives as data (scanned/missing/extra). The screen does
// not embed business literals.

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
import { FxButton, FxCard, FxChip, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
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

const SECTION_HEAD_STYLE = {
  fontSize: 11,
  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
  letterSpacing: 0.8,
  textTransform: "uppercase" as const,
  fontFamily: MOBILE_V2_FONT_SANS,
};

interface LineMeta {
  readonly soft: string;
  readonly fg: string;
  readonly icon: "check" | "package" | "alert";
  readonly note: string;
}

// Status notes come only from the catalog, by status key ("pending" reuses
// routeLoad.pending); the line carries no display text of its own.
function lineMeta(
  status: MobileV2ManifestLineStatus,
  theme: MobileV2Theme,
  strings: FieldOpsStrings,
): LineMeta {
  const notes = strings.manifestDetailScreen.statusNotes;
  switch (status) {
    case "scanned":
      return {
        soft: theme.successSoft,
        fg: theme.success,
        icon: "check",
        note: notes.scanned,
      };
    case "missing":
      return {
        soft: theme.dangerSoft,
        fg: theme.danger,
        icon: "alert",
        note: notes.missing,
      };
    case "extra":
      return {
        soft: theme.warningSoft,
        fg: theme.warning,
        icon: "alert",
        note: notes.extra,
      };
    case "pending":
      return {
        soft: theme.surfaceAlt,
        fg: theme.muted,
        icon: "package",
        note: strings.routeLoad.pending,
      };
  }
}

export function MobileV2ManifestDetailScreen(
  props: MobileV2ManifestDetailScreenProps,
): React.ReactElement {
  const { theme, lines } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.manifestDetailScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const total = lines.length;
  const scanned = lines.filter((l) => l.status === "scanned").length;
  const isComplete = scanned === total && total > 0;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
          rowGap: MOBILE_V2_SPACING.lg,
        }}
      >
        {/* In-body header strip stripped — the gallery / host ScreenShell now
            renders the title (manifestId) and subtitle (Manifest · <n>
            parcels) via FxAppBar. The scanned-progress chip used to live here:

              <FxChip theme={theme} dense mono>
                {`${scanned}/${total}`}
              </FxChip>

            The host should re-surface that via the AppBar `right` prop. */}

        {/* Origin merchant */}
        <FxCard theme={theme} padding={14}>
          <FxRow justify="space-between" gap={MOBILE_V2_SPACING.lg}>
            <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
              <Text style={[SECTION_HEAD_STYLE, { color: theme.muted, letterSpacing: 0.6, writingDirection }]}>
                {props.tripLeg === undefined ? copy.originMerchant : strings.trips.manifest}
              </Text>
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
                numberOfLines={1}
              >
                {props.tripLeg ?? formatFieldOpsTemplate(
                  strings.lookupScreen.metaPair,
                  { primary: props.originMerchant ?? "", secondary: props.originCity ?? "" },
                  displayLocale,
                )}
              </Text>
              <Text
                style={{
                  fontSize: 11.5,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  writingDirection,
                }}
                numberOfLines={1}
              >
                {props.waybillId === undefined ? props.manifestId : formatFieldOpsTemplate(
                  copy.waybillSealedAtHub,
                  { waybillId: props.waybillId },
                  displayLocale,
                )}
              </Text>
            </FxCol>
            <FxChip
              theme={theme}
              tone={isComplete ? "success" : "warning"}
              dense
            >
              {isComplete ? copy.complete : copy.shortScan}
            </FxChip>
          </FxRow>
        </FxCard>

        {/* Parcels list */}
        <FxCol gap={MOBILE_V2_SPACING.lg}>
          <Text
            style={[
              SECTION_HEAD_STYLE,
              {
                color: theme.muted,
                marginTop: MOBILE_V2_SPACING.xl,
                marginHorizontal: MOBILE_V2_SPACING.sm,
                writingDirection,
              },
            ]}
          >
            {strings.trips.parcels}
          </Text>
          <FxCard theme={theme} padding={0}>
            {lines.length === 0 ? (
              <View style={{ padding: 20 }}>
                <Text
                  style={{
                    textAlign: "center",
                    fontSize: 12,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                  }}
                >
                  {copy.emptyParcels}
                </Text>
              </View>
            ) : (
              lines.map((line, i) => {
                const meta = lineMeta(line.status, theme, strings);
                const showMissingCta = props.readOnly !== true && line.status !== "scanned" && line.status !== "missing"
                  && !(props.tripLeg !== undefined && line.status === "extra");
                const code = line.code ?? line.id;
                return (
                  <View
                    key={line.id}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 10,
                      borderBottomColor: theme.border,
                      borderBottomWidth: i < lines.length - 1 ? 1 : 0,
                    }}
                  >
                    <FxRow gap={MOBILE_V2_SPACING.xl} align="center">
                      <View
                        style={{
                          width: 30,
                          height: 30,
                          borderRadius: 8,
                          backgroundColor: meta.soft,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <FxIcon name={meta.icon} size={14} color={meta.fg} stroke={2.2} />
                      </View>
                      <FxCol gap={1} style={{ flex: 1, minWidth: 0 }}>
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
                          {code}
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
                          {meta.note}
                        </Text>
                      </FxCol>
                      {showMissingCta ? (
                        // Design canvas "Mark missing" CTA (flow-network-
                        // extras.jsx:426) is a `soft` (neutral) button with
                        // an `alert` icon. A prior workaround used `chrome`
                        // because the impl `soft` variant was yellow-tinted;
                        // with `soft` restored to the design's neutral
                        // tokens this matches the canvas directly.
                        <FxButton
                          theme={theme}
                          variant="soft"
                          icon="alert"
                          disabled={props.isBusy}
                          onPress={() => props.onMarkMissing?.(line.id)}
                          accessibilityLabel={formatFieldOpsTemplate(
                            copy.markMissingA11y,
                            { parcelId: code },
                            displayLocale,
                          )}
                        >
                          {strings.routeLoad.markMissing}
                        </FxButton>
                      ) : null}
                      {props.readOnly !== true && props.onUndoMissing !== undefined && line.status === "missing" ? (
                        <FxButton
                          theme={theme}
                          variant="soft"
                          disabled={props.isBusy}
                          onPress={() => props.onUndoMissing?.(line.id)}
                          accessibilityLabel={formatFieldOpsTemplate(
                            strings.loaderManifestScreen.undoMissingA11y,
                            { parcelId: code },
                            displayLocale,
                          )}
                        >
                          {strings.loaderScan.undo}
                        </FxButton>
                      ) : null}
                    </FxRow>
                  </View>
                );
              })
            )}
          </FxCard>
        </FxCol>

        {/* Stacked actions */}
        {props.readOnly === true ? null : <FxCol gap={MOBILE_V2_SPACING.lg}>
          {props.tripLeg !== undefined && props.onScanParcel === undefined ? null : <FxButton
            theme={theme}
            variant="primary"
            full
            icon="scan"
            onPress={props.onScanParcel}
            accessibilityLabel={strings.detail.scanParcel}
          >
            {strings.detail.scanParcel}
          </FxButton>}
          <FxButton
            theme={theme}
            variant="outline-danger"
            full
            icon="alert"
            onPress={props.onReportDiscrepancy}
            accessibilityLabel={copy.reportDiscrepancy}
          >
            {copy.reportDiscrepancy}
          </FxButton>
        </FxCol>}
      </ScrollView>
    </View>
  );
}
