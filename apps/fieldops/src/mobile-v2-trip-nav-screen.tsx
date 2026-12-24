// Mobile V2 Trip Nav screen: where a line-haul driver is going, what is known
// about the arrival, and the way out to the phone's own maps app. The app has
// no turn-by-turn data, so it never shows directions of its own.

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { MobileV2FxMap } from "./mobile-v2-fx-map";
import { FxButton, FxCard, FxCol, FxRow } from "./mobile-v2-primitives";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";
import { formatMobileV2Eta, formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { formatFieldOpsTemplate, getStrings, isolateFieldOpsValue, resolveLocaleCode } from "./i18n";

const Text = createFieldOpsText(NativeText);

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
  const strings = getStrings(resolveLocaleCode(props.locale));
  const s = strings.tripNav;
  const mapStops = hasPlace(trip.origin) && hasPlace(trip.dest)
    ? [
        { id: "origin", seq: 1, latitude: trip.origin.latitude, longitude: trip.origin.longitude },
        { id: "dest", seq: 2, active: true, latitude: trip.dest.latitude, longitude: trip.dest.longitude },
      ]
    : null;
  const facts: ReadonlyArray<{ readonly label: string; readonly value: string }> = [
    { label: s.plannedArrival, value: trip.plannedArrive === null ? s.notSet : isolateFieldOpsValue(trip.plannedArrive, props.locale) },
    ...(trip.distanceKm === null
      ? []
      : [{
          label: strings.trips.distance,
          value: formatFieldOpsTemplate(strings.trips.distanceKm, { distance: formatMobileV2Number(trip.distanceKm, props.locale) }, props.locale),
        }]),
    { label: strings.trips.vehicle, value: trip.vehicle === null ? s.notSet : isolateFieldOpsValue(trip.vehicle, props.locale) },
    { label: strings.trips.sealNumber, value: trip.sealNo === null ? strings.trips.notSealed : isolateFieldOpsValue(trip.sealNo, props.locale) },
  ];
  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={{ padding: MOBILE_V2_SPACING["3xl"], rowGap: MOBILE_V2_SPACING["2xl"] }}>
        {mapStops !== null ? (
          <View
            accessible
            accessibilityRole="image"
            accessibilityLabel={formatFieldOpsTemplate(s.mapTitle, { destination: trip.dest.name }, props.locale)}
            style={{ height: 200, borderRadius: 14, overflow: "hidden", borderWidth: 1, borderColor: theme.border }}
          >
            <MobileV2FxMap theme={theme} locale={props.locale} mini stops={mapStops} />
          </View>
        ) : null}
        <FxCard theme={theme} padding={16}>
          <FxCol gap={MOBILE_V2_SPACING.sm}>
            <Text style={{ fontSize: 12, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
              {s.destination}
            </Text>
            <Text
              accessibilityRole="header"
              style={{ fontSize: 20, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold, color: theme.ink, fontFamily: MOBILE_V2_FONT_SANS }}
            >
              {trip.dest.name}
            </Text>
            {trip.etaMin !== null ? (
              <FxCol gap={2} style={{ marginTop: MOBILE_V2_SPACING.md }}>
                <Text style={{ fontSize: 12, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
                  {s.arrivesIn}
                </Text>
                <Text style={{ fontSize: 28, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold, color: theme.ink, fontFamily: MOBILE_V2_FONT_MONO }}>
                  {formatMobileV2Eta(trip.etaMin, props.locale, { showLate: true })}
                </Text>
              </FxCol>
            ) : null}
          </FxCol>
        </FxCard>
        <FxCard theme={theme} padding={0}>
          {facts.map((fact, index) => (
            <FxRow
              key={fact.label}
              justify="space-between"
              align="center"
              gap={MOBILE_V2_SPACING.lg}
              style={{
                paddingHorizontal: 16,
                paddingVertical: 12,
                borderTopWidth: index === 0 ? 0 : 1,
                borderTopColor: theme.border,
              }}
            >
              <Text style={{ fontSize: 13, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
                {fact.label}
              </Text>
              <Text style={{ flexShrink: 1, fontSize: 14, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold, color: theme.ink, fontFamily: MOBILE_V2_FONT_SANS }}>
                {fact.value}
              </Text>
            </FxRow>
          ))}
        </FxCard>
      </ScrollView>

      <FxCol
        gap={MOBILE_V2_SPACING.md}
        style={{
          padding: MOBILE_V2_SPACING["3xl"],
          backgroundColor: theme.surface,
          borderTopWidth: 1,
          borderTopColor: theme.border,
        }}
      >
        {props.onOpenDirections !== undefined ? (
          <FxButton theme={theme} variant="soft" size="lg" icon="navigate" full onPress={props.onOpenDirections} accessibilityLabel={s.openDirections}>
            {s.openDirections}
          </FxButton>
        ) : null}
        <FxRow gap={MOBILE_V2_SPACING.md} align="stretch">
          {props.onReportIncident !== undefined ? (
            <View style={{ flex: 1 }}>
              <FxButton theme={theme} variant="ghost" size="lg" icon="alert" full onPress={props.onReportIncident} accessibilityLabel={s.reportIncident}>
                {s.reportIncident}
              </FxButton>
            </View>
          ) : null}
          {props.onArrived !== undefined ? (
            <View style={{ flex: 1 }}>
              <FxButton theme={theme} variant="primary" size="lg" icon="pin" full onPress={props.onArrived} disabled={props.isArriving === true} accessibilityLabel={s.arrived}>
                {s.arrived}
              </FxButton>
            </View>
          ) : null}
        </FxRow>
      </FxCol>
    </View>
  );
}
