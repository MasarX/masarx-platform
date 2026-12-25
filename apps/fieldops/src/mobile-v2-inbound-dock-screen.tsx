// Trucks coming to this hub: the ones at the dock with the next step, then the
// ones still on the road.

import * as React from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";

import type { FieldOpsStrings } from "./i18n";
import { reportUncataloguedLabel } from "./mobile-debug";
import {
  HkCard,
  HkEmpty,
  HkFacts,
  HkLabel,
  HkList,
  HkRow,
  HkScreen,
  HkTile,
  HkText as Text,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import {
  formatMobileV2Eta,
  formatMobileV2WallClock,
} from "./mobile-v2-ops-helpers";
import { FxButton, FxChip, FxLtrText } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export type MobileV2InboundStage = "in-transit" | "arrived" | "gate-out";

export interface MobileV2InboundTruck {
  readonly id: string;
  /** The trip number shown to the loader; defaults to `id`. */
  readonly code?: string;
  readonly leg: string;
  readonly vehicle: string;
  readonly driver: string;
  readonly totalParcels: number;
  readonly sealNo: string | null;
  readonly stage: MobileV2InboundStage;
  /** The source's own stage text; shown only for a stage the catalog does not know (logged). */
  readonly stageLabel: string;
  /** Null when the trip has no arrival estimate. */
  readonly etaMin: number | null;
  /** Planned arrival as a wall-clock "HH:MM"; shown with the locale's digits. */
  readonly plannedArrive: string;
}

export interface MobileV2InboundDockScreenProps {
  readonly theme: MobileV2Theme;
  readonly dockLabel: string;
  readonly trucks: ReadonlyArray<MobileV2InboundTruck>;
  readonly locale?: string;
  readonly onSelectTruck?: (id: string) => void;
  readonly style?: StyleProp<ViewStyle>;
}

function dockStep(
  truck: MobileV2InboundTruck,
  strings: FieldOpsStrings,
): { readonly status: string; readonly action: string } {
  const stage: string = truck.stage;
  if (stage === "arrived") {
    return { status: strings.trips.stage.arrived, action: strings.receiveSheet.checkSealCta };
  }
  if (stage === "gate-out") {
    return { status: strings.inboundDockScreen.unloading, action: strings.inboundDockScreen.stageCta["gate-out"] };
  }
  reportUncataloguedLabel("inbound_dock_stage", stage);
  return { status: truck.stageLabel, action: "" };
}

export function MobileV2InboundDockScreen(
  props: MobileV2InboundDockScreenProps,
): React.ReactElement {
  const { theme, trucks } = props;
  const { locale, strings, num, fill, pair } = useHkLocale(props.locale);
  const copy = strings.inboundDockScreen;
  const text = hkText(theme);
  const atDock = trucks.filter((t) => t.stage !== "in-transit");
  const onTheWay = trucks.filter((t) => t.stage === "in-transit");
  const known = (value: string): boolean => value !== "" && value !== "—";
  const planned = (t: MobileV2InboundTruck): string =>
    pair(
      known(t.driver) ? t.driver : "",
      known(t.plannedArrive) ? fill(copy.planned, { time: formatMobileV2WallClock(t.plannedArrive, locale) }) : "",
    );
  const code = (t: MobileV2InboundTruck): string => t.code ?? t.id;

  if (trucks.length === 0) {
    return (
      <HkScreen theme={theme} locale={props.locale} style={props.style}>
        <HkEmpty theme={theme} icon="truck" title={copy.emptyTitle} body={copy.emptyBody} />
      </HkScreen>
    );
  }
  return (
    <HkScreen theme={theme} locale={props.locale} style={props.style}>
      {atDock.length === 0 ? null : <HkLabel theme={theme}>{copy.atDock}</HkLabel>}
      {atDock.map((t) => {
        const step = dockStep(t, strings);
        return (
          <HkCard key={t.id} theme={theme} accent>
            <View style={{ flexDirection: "row", alignItems: "center", columnGap: 12 }}>
              <HkTile theme={theme} icon="truck" tone="accent" size={46} />
              <View style={{ flex: 1, minWidth: 0, rowGap: 2, alignItems: "flex-start" }}>
                <Text style={text.heading}>{t.leg}</Text>
                {t.leg === code(t) ? null : <FxLtrText style={text.code}>{code(t)}</FxLtrText>}
              </View>
              <FxChip theme={theme} tone="success" dense>{step.status}</FxChip>
            </View>
            <HkFacts
              theme={theme}
              items={[
                ...(known(t.vehicle) ? [{ label: copy.truck, value: t.vehicle }] : []),
                { label: strings.trips.parcels, value: num(t.totalParcels) },
                ...(t.sealNo === null ? [] : [{ label: strings.trips.seal, value: t.sealNo }]),
              ]}
            />
            {planned(t) === "" ? null : <Text style={text.sub}>{planned(t)}</Text>}
            {step.action === "" ? null : (
              <FxButton
                theme={theme}
                variant="primary"
                size="lg"
                full
                icon={t.stage === "arrived" ? "lock" : "package"}
                onPress={() => props.onSelectTruck?.(t.id)}
                accessibilityLabel={fill(copy.truckCardA11y, { id: code(t), action: step.action })}
              >
                {step.action}
              </FxButton>
            )}
          </HkCard>
        );
      })}
      {onTheWay.length === 0 ? null : (
        <>
          <HkLabel theme={theme}>{strings.route.stopStatuses.enroute}</HkLabel>
          <HkList theme={theme}>
            {onTheWay.map((t) => (
              <HkRow
                key={t.id}
                theme={theme}
                lead={<HkTile theme={theme} icon="truck" />}
                title={t.leg}
                sub={t.leg === code(t) ? undefined : code(t)}
                subCode
                below={planned(t) === "" ? undefined : <Text style={text.sub}>{planned(t)}</Text>}
                right={(
                  <Text style={{ ...text.title, fontSize: 13, color: t.etaMin !== null && t.etaMin < 0 ? theme.warning : theme.ink }}>
                    {t.etaMin === null
                      ? strings.trips.stage["in-transit"]
                      : t.etaMin > 0
                        ? fill(copy.arrivesIn, { time: formatMobileV2Eta(t.etaMin, locale) })
                        : formatMobileV2Eta(t.etaMin, locale, { showLate: true })}
                  </Text>
                )}
              />
            ))}
          </HkList>
        </>
      )}
    </HkScreen>
  );
}
