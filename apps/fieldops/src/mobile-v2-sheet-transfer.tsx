// Mobile V2 Transfer sheet — pixel-faithful port of design source
// flow-extras.jsx SheetTransfer. Inter-bay/hub transfer scan: loader
// picks parcels from a source bay and selects a target bay; selected-
// count + target chip drive the primary CTA. Parcel and bay lists are
// resolved upstream (`mobile_loader_transfer_v1`).

import * as React from "react";
import { Pressable, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxButton, FxCard, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { StatusText } from "./mobile-status-announcement";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2TransferParcel {
  readonly id: string;
  readonly sku: string;
  readonly dest: string;
}

export interface MobileV2TransferBay {
  readonly id: string;
  readonly label: string;
}

/**
 * Inter-hub transfer destination. Used when the sheet is bound in
 * `inter-hub` mode (outbound to another hub) — design canvas surface.
 */
export interface MobileV2TransferHub {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly etaLabel: string;
}

export type MobileV2TransferMode = "inter-bay" | "inter-hub";

export interface MobileV2TransferSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly bayLabel: string;
  readonly parcels: ReadonlyArray<MobileV2TransferParcel>;
  readonly selectedIds: ReadonlyArray<string>;
  readonly targetBays: ReadonlyArray<MobileV2TransferBay>;
  readonly targetBayId: string | null;
  readonly onToggleParcel: (id: string) => void;
  readonly onSelectBay: (id: string) => void;
  readonly onConfirm: () => void;
  readonly isBusy?: boolean;
  readonly errorMessage?: string;
  /**
   * `inter-bay` (default, legacy contract): loader picks parcels from
   * the current bay plus a target bay chip.
   * `inter-hub`: loader picks a destination hub from the resolved hub
   * list — no parcel selection in this view (parcels are reconciled
   * upstream of the sheet). Mirrors the design canvas
   * `s-sheet-transfer` artboard.
   */
  readonly mode?: MobileV2TransferMode;
  readonly hubDestinations?: ReadonlyArray<MobileV2TransferHub>;
  readonly selectedHubId?: string | null;
  readonly onSelectHub?: (id: string) => void;
  /** Optional title override (default per-mode). */
  readonly title?: string;
  /** Optional subtitle override (default per-mode). */
  readonly subtitle?: string;
  /** Optional display locale (defaults to theme context locale or "en"). */
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

function formatTransferParcelsCta(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["transferSheet"],
): string {
  const template = selectFieldOpsPluralForm(
    copy,
    "transferParcels",
    displayLocale,
    count,
  );
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

export function MobileV2TransferSheet(
  props: MobileV2TransferSheetProps,
): React.ReactElement {
  const { theme } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).transferSheet;
  const writingDirection = resolveDirectionForLocale(locale);
  const mode: MobileV2TransferMode = props.mode ?? "inter-bay";
  const isInterHub = mode === "inter-hub";
  const hubs = props.hubDestinations ?? [];
  const selectedHubId = props.selectedHubId ?? null;
  const ready = isInterHub
    ? selectedHubId !== null
    : props.selectedIds.length > 0 && props.targetBayId !== null;
  const title =
    props.title ?? (isInterHub ? copy.interHubTitle : copy.interBayTitle);
  const subtitle =
    props.subtitle
    ?? (isInterHub
      ? copy.interHubSubtitle
      : formatFieldOpsTemplate(
          copy.interBaySubtitle,
          { bay: props.bayLabel },
          displayLocale,
        ));
  const selectedCountLabel = formatMobileV2Number(props.selectedIds.length, displayLocale);
  const totalCountLabel = formatMobileV2Number(props.parcels.length, displayLocale);
  const parcelsProgress = `${selectedCountLabel}/${totalCountLabel}`;

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={title}
      subtitle={subtitle}
      style={props.style}
      primary={
        <FxButton
          theme={theme}
          variant={ready ? "primary" : "soft"}
          full
          size="lg"
          icon="truck"
          disabled={!ready || props.isBusy === true}
          onPress={props.onConfirm}
          accessibilityLabel={
            isInterHub ? copy.openManifestA11y : copy.confirmTransferA11y
          }
        >
          {isInterHub
            ? copy.openManifestCta
            : ready
              ? formatTransferParcelsCta(props.selectedIds.length, displayLocale, copy)
              : copy.pickParcelsAndBayCta}
        </FxButton>
      }
    >
      <FxCol gap={MOBILE_V2_SPACING.md} style={{ paddingVertical: MOBILE_V2_SPACING.lg }}>
        {props.errorMessage !== undefined ? (
          <StatusText politeness="assertive" style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: theme.danger, fontFamily: MOBILE_V2_FONT_SANS, writingDirection }}>
            {props.errorMessage}
          </StatusText>
        ) : null}
        {isInterHub ? (
          <FxCol gap={MOBILE_V2_SPACING.md}>
            {hubs.map((h) => {
              const on = selectedHubId === h.id;
              return (
                <Pressable
                  key={h.id}
                  onPress={() => props.onSelectHub?.(h.id)}
                  accessibilityRole="button"
                  accessibilityLabel={formatFieldOpsTemplate(
                    copy.selectHubA11y,
                    { hub: h.name },
                    displayLocale,
                  )}
                  accessibilityState={{ selected: on }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    columnGap: MOBILE_V2_SPACING["2xl"],
                    paddingVertical: MOBILE_V2_SPACING["2xl"],
                    paddingHorizontal: MOBILE_V2_SPACING["3xl"],
                    backgroundColor: on ? theme.accentSoft : theme.surface,
                    borderColor: on ? theme.accent : theme.border,
                    borderWidth: 1,
                    borderRadius: MOBILE_V2_RADII.card,
                  }}
                >
                  <FxIcon
                    name="truck"
                    size={18}
                    color={on ? theme.accent : theme.muted}
                  />
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        fontSize: MOBILE_V2_TYPE_SIZES.body,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                    >
                      {h.name}
                    </Text>
                    <Text
                      style={{
                        fontSize: MOBILE_V2_TYPE_SIZES.label,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        writingDirection,
                      }}
                    >
                      {formatFieldOpsTemplate(
                        copy.hubMeta,
                        { code: h.code, eta: h.etaLabel },
                        displayLocale,
                      )}
                    </Text>
                  </FxCol>
                </Pressable>
              );
            })}

          </FxCol>
        ) : null}

        {/* Parcel selector */}
        {!isInterHub ? (
        <>
        <FxCol gap={MOBILE_V2_SPACING.md}>
          <FxRow justify="space-between" align="center">
            <Text
              style={{
                fontSize: MOBILE_V2_TYPE_SIZES.label,
                color: theme.muted,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                letterSpacing: 0.4,
                textTransform: "uppercase",
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {formatFieldOpsTemplate(
                selectFieldOpsPluralForm(copy, "parcelsSelectedHeading", displayLocale, props.parcels.length),
                { progress: parcelsProgress },
                displayLocale,
              )}
            </Text>
          </FxRow>
          <FxCol gap={MOBILE_V2_SPACING.sm}>
            {props.parcels.map((p) => {
              const on = props.selectedIds.includes(p.id);
              return (
                <Pressable
                  key={p.id}
                  onPress={() => props.onToggleParcel(p.id)}
                  accessibilityRole="checkbox"
                  accessibilityLabel={formatFieldOpsTemplate(
                    copy.toggleParcelA11y,
                    { sku: p.sku },
                    displayLocale,
                  )}
                  accessibilityState={{ checked: on }}
                  aria-checked={on}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    columnGap: MOBILE_V2_SPACING["2xl"],
                    paddingVertical: MOBILE_V2_SPACING.xl,
                    paddingHorizontal: MOBILE_V2_SPACING["3xl"],
                    backgroundColor: on ? theme.accentSoft : theme.surface,
                    borderColor: on ? theme.accent : theme.border,
                    borderWidth: 1,
                    borderRadius: MOBILE_V2_RADII.card,
                  }}
                >
                  <View
                    style={{
                      width: 18,
                      height: 18,
                      borderRadius: 5,
                      borderWidth: 2,
                      borderColor: on ? theme.accent : theme.border,
                      backgroundColor: on ? theme.accent : "transparent",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    {on ? <FxIcon name="check" size={12} color={theme.accentInk} /> : null}
                  </View>
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        fontSize: MOBILE_V2_TYPE_SIZES.body,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                    >
                      {p.sku}
                    </Text>
                    <Text
                      style={{
                        fontSize: MOBILE_V2_TYPE_SIZES.label,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        writingDirection,
                      }}
                    >
                      {formatFieldOpsTemplate(
                        copy.parcelRouteMeta,
                        { id: p.id, dest: p.dest },
                        displayLocale,
                      )}
                    </Text>
                  </FxCol>
                </Pressable>
              );
            })}
          </FxCol>
        </FxCol>

        {/* Target bay */}
        <FxCol gap={MOBILE_V2_SPACING.md}>
          <Text
            style={{
              fontSize: MOBILE_V2_TYPE_SIZES.label,
              color: theme.muted,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
              letterSpacing: 0.4,
              textTransform: "uppercase",
              fontFamily: MOBILE_V2_FONT_SANS,
              writingDirection,
            }}
          >
            {copy.targetBayHeading}
          </Text>
          <FxRow gap={MOBILE_V2_SPACING.sm} wrap>
            {props.targetBays.map((b) => {
              const on = props.targetBayId === b.id;
              return (
                <Pressable
                  key={b.id}
                  onPress={() => props.onSelectBay(b.id)}
                  accessibilityRole="button"
                  accessibilityLabel={formatFieldOpsTemplate(
                    copy.selectTargetBayA11y,
                    { bay: b.label },
                    displayLocale,
                  )}
                  accessibilityState={{ selected: on }}
                >
                  <FxChip theme={theme} tone={on ? "accent" : "neutral"} icon="layers">
                    {b.label}
                  </FxChip>
                </Pressable>
              );
            })}
          </FxRow>
        </FxCol>

        <FxCard theme={theme} soft>
          <FxRow gap={MOBILE_V2_SPACING.md} align="center">
            <FxIcon name="info" size={14} color={theme.info} />
            <Text
              style={{
                fontSize: MOBILE_V2_TYPE_SIZES.caption,
                color: theme.ink,
                fontFamily: MOBILE_V2_FONT_SANS,
                flex: 1,
                writingDirection,
              }}
            >
              {copy.eodReconcileHint}
            </Text>
          </FxRow>
        </FxCard>

        </>
        ) : null}
      </FxCol>
    </MobileV2BottomSheet>
  );
}
