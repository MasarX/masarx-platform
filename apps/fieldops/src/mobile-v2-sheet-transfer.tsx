// Move parcels to another bay, or send them to another hub.

import * as React from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";

import { selectFieldOpsPluralForm } from "./i18n";
import { StatusText } from "./mobile-status-announcement";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import {
  HkBody,
  HkLabel,
  HkList,
  HkPills,
  HkRow,
  HkTile,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { FxIcon } from "./mobile-v2-icon";
import { FxButton } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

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

function CheckMark({ theme, on }: { readonly theme: MobileV2Theme; readonly on: boolean }): React.ReactElement {
  return (
    <View
      style={{
        width: 24,
        height: 24,
        borderRadius: 7,
        borderWidth: 2,
        borderColor: on ? theme.accent : theme.borderStrong,
        backgroundColor: on ? theme.accent : "transparent",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {on ? <FxIcon name="check" size={14} color={theme.accentInk} /> : null}
    </View>
  );
}

export function MobileV2TransferSheet(
  props: MobileV2TransferSheetProps,
): React.ReactElement {
  const { theme } = props;
  const { locale, strings, num, fill, direction } = useHkLocale(props.locale);
  const copy = strings.transferSheet;
  const interHub = props.mode === "inter-hub";
  const chosen = props.selectedIds.length;
  const hubId = props.selectedHubId ?? null;
  const ready = interHub ? hubId !== null : chosen > 0 && props.targetBayId !== null;

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={props.title ?? (interHub ? copy.interHubTitle : copy.interBayTitle)}
      subtitle={props.subtitle ?? (interHub ? copy.interHubSubtitle : fill(copy.interBaySubtitle, { bay: props.bayLabel }))}
      style={props.style}
      primary={
        <FxButton
          theme={theme}
          variant="primary"
          full
          size="lg"
          icon={interHub ? "truck" : "split"}
          disabled={!ready || props.isBusy === true}
          onPress={props.onConfirm}
          accessibilityLabel={interHub ? copy.openManifestA11y : copy.confirmTransferA11y}
        >
          {interHub
            ? copy.openManifestCta
            : ready
              ? fill(selectFieldOpsPluralForm(copy, "transferParcels", locale, chosen), { count: num(chosen) })
              : copy.pickParcelsAndBayCta}
        </FxButton>
      }
    >
      <HkBody locale={props.locale}>
        {props.errorMessage !== undefined ? (
          <StatusText politeness="assertive" style={{ ...hkText(theme).sub, color: theme.danger, writingDirection: direction }}>
            {props.errorMessage}
          </StatusText>
        ) : null}
        {interHub ? (
          <HkList theme={theme}>
            {(props.hubDestinations ?? []).map((h) => (
              <HkRow
                key={h.id}
                theme={theme}
                current={hubId === h.id}
                lead={<HkTile theme={theme} icon="truck" tone={hubId === h.id ? "accent" : "neutral"} />}
                title={h.name}
                sub={fill(copy.hubMeta, { code: h.code, eta: h.etaLabel })}
                onPress={() => props.onSelectHub?.(h.id)}
                accessibilityLabel={fill(copy.selectHubA11y, { hub: h.name })}
                accessibilityState={{ selected: hubId === h.id }}
              />
            ))}
          </HkList>
        ) : (
          <>
            <HkLabel theme={theme}>
              {fill(
                selectFieldOpsPluralForm(copy, "parcelsSelectedHeading", locale, props.parcels.length),
                { progress: `${num(chosen)}/${num(props.parcels.length)}` },
              )}
            </HkLabel>
            {props.parcels.length === 0 ? null : (
              <HkList theme={theme}>
                {props.parcels.map((p) => {
                  const on = props.selectedIds.includes(p.id);
                  return (
                    <HkRow
                      key={p.id}
                      theme={theme}
                      lead={<CheckMark theme={theme} on={on} />}
                      title={p.sku}
                      code
                      sub={p.dest}
                      onPress={() => props.onToggleParcel(p.id)}
                      accessibilityRole="checkbox"
                      accessibilityLabel={fill(copy.toggleParcelA11y, { sku: p.sku })}
                      accessibilityState={{ checked: on }}
                    />
                  );
                })}
              </HkList>
            )}
            <HkLabel theme={theme}>{copy.targetBayHeading}</HkLabel>
            <HkPills
              theme={theme}
              items={props.targetBays.map((b) => ({
                key: b.id,
                label: b.label,
                active: props.targetBayId === b.id,
                onPress: () => props.onSelectBay(b.id),
                accessibilityLabel: fill(copy.selectTargetBayA11y, { bay: b.label }),
              }))}
            />
          </>
        )}
      </HkBody>
    </MobileV2BottomSheet>
  );
}
