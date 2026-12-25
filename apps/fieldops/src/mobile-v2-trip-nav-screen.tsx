// Driving a trip: where the truck is going, when it should arrive, and the
// handoff to the phone's maps app. The map shows only when both hubs have a
// known position.

import * as React from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";

import { MobileV2FxMap } from "./mobile-v2-fx-map";
import { HkFacts, HkFigure, HkPair, HkScreen, HkCard, HkText as Text, hkText, useHkLocale } from "./mobile-v2-hub-kit";
import { formatMobileV2Eta } from "./mobile-v2-ops-helpers";
import { FxButton } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2TripNavPlace {
  readonly name: string;
  readonly latitude?: number | null;
  readonly longitude?: number | null;
}

export interface MobileV2TripNavTrip {
  readonly id: string;
  /** Null when no vehicle is recorded. */
  readonly vehicle: string | null;
  readonly sealNo: string | null;
  readonly origin?: MobileV2TripNavPlace | null;
  readonly dest: MobileV2TripNavPlace;
  /** Minutes until arrival; null when it is not known, 0 means "Now". */
  readonly etaMin: number | null;
  readonly distanceKm: number | null;
  /** Display-ready planned arrival; null when none is planned. */
  readonly plannedArrive: string | null;
}

export interface MobileV2TripNavScreenProps {
  readonly theme: MobileV2Theme;
  readonly trip: MobileV2TripNavTrip;
  /** Omit when the destination is not known well enough to open maps. */
  readonly onOpenDirections?: () => void;
  readonly onReportIncident?: () => void;
  /** Omit when the trip is not at the step that can arrive. */
  readonly onArrived?: () => void;
  readonly isArriving?: boolean;
  /** Display locale; defaults to English. */
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

function hasPlace(place: MobileV2TripNavPlace | null | undefined): place is MobileV2TripNavPlace {
  return typeof place?.latitude === "number" && typeof place.longitude === "number";
}

export function MobileV2TripNavScreen(
  props: MobileV2TripNavScreenProps,
): React.ReactElement {
  const { theme, trip } = props;
  const { locale, strings, num, fill } = useHkLocale(props.locale);
  const s = strings.tripNav;
  const text = hkText(theme);
  const mapStops = hasPlace(trip.origin) && hasPlace(trip.dest)
    ? [
        { id: "origin", seq: 1, latitude: trip.origin.latitude, longitude: trip.origin.longitude },
        { id: "dest", seq: 2, active: true, latitude: trip.dest.latitude, longitude: trip.dest.longitude },
      ]
    : null;
  const distance = trip.distanceKm === null ? null : fill(strings.trips.distanceKm, { distance: num(trip.distanceKm) });
  const report = props.onReportIncident === undefined ? null : (
    <FxButton theme={theme} variant="soft" size="lg" icon="alert" full onPress={props.onReportIncident}>
      {s.reportIncident}
    </FxButton>
  );
  const arrived = props.onArrived === undefined ? null : (
    <FxButton theme={theme} variant="success" size="lg" icon="pin" full onPress={props.onArrived} disabled={props.isArriving === true}>
      {s.arrived}
    </FxButton>
  );
  const directions = props.onOpenDirections === undefined ? null : (
    <FxButton theme={theme} variant={arrived === null ? "primary" : "soft"} size="lg" icon="navigate" full onPress={props.onOpenDirections}>
      {s.openDirections}
    </FxButton>
  );
  const facts = [
    ...(trip.plannedArrive === null ? [] : [{ label: s.plannedArrival, value: trip.plannedArrive, prose: true }]),
    ...(trip.vehicle === null ? [] : [{ label: strings.trips.vehicle, value: trip.vehicle }]),
    ...(trip.sealNo === null ? [] : [{ label: strings.trips.seal, value: trip.sealNo }]),
  ];
  return (
    <HkScreen
      theme={theme}
      locale={props.locale}
      style={props.style}
      footer={directions === null && report === null && arrived === null ? undefined : (
        <>
          {arrived === null ? null : directions}
          {(arrived ?? directions) === null ? report : <HkPair side={report} main={arrived ?? directions} />}
        </>
      )}
    >
      {trip.etaMin === null ? (
        <HkCard theme={theme}>
          <Text accessibilityRole="header" style={text.heading}>{trip.dest.name}</Text>
          {distance === null ? null : <Text style={text.sub}>{distance}</Text>}
          <HkFacts theme={theme} items={facts} />
        </HkCard>
      ) : (
        <HkFigure
          theme={theme}
          label={s.arrivesIn}
          value={formatMobileV2Eta(trip.etaMin, locale, { showLate: true })}
          prose
          sub={trip.dest.name}
          right={distance === null ? undefined : (
            <HkFacts theme={theme} items={[{ label: strings.trips.distance, value: distance, prose: true }]} />
          )}
        >
          <HkFacts theme={theme} items={facts} />
        </HkFigure>
      )}
      {mapStops !== null ? (
        <View
          accessible
          accessibilityRole="image"
          accessibilityLabel={fill(s.mapTitle, { destination: trip.dest.name })}
          style={{ height: 320, borderRadius: 14, overflow: "hidden", borderWidth: 1, borderColor: theme.borderStrong }}
        >
          <MobileV2FxMap theme={theme} locale={props.locale} mini stops={mapStops} />
        </View>
      ) : null}
    </HkScreen>
  );
}
