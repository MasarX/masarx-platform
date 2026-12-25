// Trips between hubs: the list with the driver's own trip first, and one trip
// with its steps, parcels, seal and the action for the current step.

import * as React from "react";
import { Pressable, View, type StyleProp, type ViewStyle } from "react-native";

import { formatFieldOpsTemplate, type FieldOpsStrings } from "./i18n";
import {
  HkBar,
  HkCard,
  HkEmpty,
  HkFacts,
  HkFigure,
  HkLabel,
  HkList,
  HkPair,
  HkPills,
  HkRow,
  HkScreen,
  HkSearch,
  HkTile,
  HkText as Text,
  hkText,
  joinHkFacts,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { formatMobileV2Eta, formatMobileV2ParcelCount, formatMobileV2WallClock } from "./mobile-v2-ops-helpers";
import { FxButton, FxChip, FxLtrText } from "./mobile-v2-primitives";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import type { MobileV2Theme } from "./mobile-v2-themes";

export type MobileV2TripStage =
  | "assigned"
  | "gate-in"
  | "loading"
  | "sealed"
  | "in-transit"
  | "arrived"
  | "gate-out"
  | "reconciled";

export interface MobileV2TripStep {
  readonly stage: Exclude<MobileV2TripStage, "assigned">;
  readonly icon: MobileV2IconName;
}

// Demo-parity alignment: TRIP_STEPS in the design source (flow-network.jsx
// line 465) treats "assigned" as a pre-step meta state — not counted in
// trip-progress — so the steps list has 7 entries starting from gate-in.
// Labels and hints live in the FieldOps catalogs (`trips.stepLabel` and
// `trips.stepHint`, keyed by stage), verbatim from the design source.
//
// When trip.stage === "assigned", `findIndex` returns -1 so the progress
// counter renders as 0/7 with sub "Assigned · next: Gate-in" — matching
// reference 01-start.png exactly.
export const MOBILE_V2_TRIP_STEPS: ReadonlyArray<MobileV2TripStep> = Object.freeze([
  Object.freeze({ stage: "gate-in" as const, icon: "shield" as MobileV2IconName }),
  Object.freeze({ stage: "loading" as const, icon: "package" as MobileV2IconName }),
  Object.freeze({ stage: "sealed" as const, icon: "shield" as MobileV2IconName }),
  Object.freeze({ stage: "in-transit" as const, icon: "truck" as MobileV2IconName }),
  Object.freeze({ stage: "arrived" as const, icon: "pin" as MobileV2IconName }),
  Object.freeze({ stage: "gate-out" as const, icon: "check" as MobileV2IconName }),
  Object.freeze({ stage: "reconciled" as const, icon: "check-double" as MobileV2IconName }),
]);

// Aligned to design SSOT `docs/design/fieldops-mobile-v2/screens/flow-network.jsx`
// TRIP_STAGE_TONE map (lines 334-343):
//   assigned   → 'default' (rendered tone-less; closest impl mapping is `neutral`)
//   gate-in    → 'info'
//   loading    → 'info'
//   sealed     → 'info'
//   in-transit → 'accent'
//   arrived    → 'success'
//   gate-out   → 'warning'
//   reconciled → 'success'
const STAGE_TONE: Readonly<Record<MobileV2TripStage, FxChipTone>> = Object.freeze({
  assigned: "neutral",
  "gate-in": "info",
  loading: "info",
  sealed: "info",
  "in-transit": "accent",
  arrived: "success",
  "gate-out": "warning",
  reconciled: "success",
});

export interface MobileV2TripLocation {
  readonly id: string;
  readonly name: string;
  readonly latitude?: number | null;
  readonly longitude?: number | null;
}

export interface MobileV2TripManifestEntry {
  readonly wb: string;
  readonly count: number;
}

export interface MobileV2Trip {
  readonly id: string;
  readonly leg: string;
  readonly driver: string;
  readonly vehicle: string;
  readonly stage: MobileV2TripStage;
  readonly origin: MobileV2TripLocation;
  readonly dest: MobileV2TripLocation;
  readonly plannedDepart: string;
  readonly plannedArrive: string;
  readonly etaMin: number | null;
  /** Kilometres; null when it is not known. */
  readonly distance: number | null;
  readonly totalParcels: number;
  readonly scanned: number;
  readonly sealNo: string | null;
  readonly manifest: ReadonlyArray<MobileV2TripManifestEntry>;
}

/** The name the server gives a destination it could not resolve. */
export const MOBILE_V2_UNKNOWN_TRIP_DEST = "Dest hub";

/** The seal goes on after loading, once every parcel is scanned. */
export function isMobileV2TripReadyToSeal(trip: MobileV2Trip): boolean {
  return trip.stage === "loading" && trip.scanned >= trip.totalParcels;
}

/** "Riyadh to Dammam" in the screen's language; the server's text when a hub is not known. */
export function formatMobileV2TripLeg(trip: MobileV2Trip, strings: FieldOpsStrings, locale?: string): string {
  if (trip.origin.name === "" || trip.dest.name === "" || trip.dest.name === MOBILE_V2_UNKNOWN_TRIP_DEST) return trip.leg;
  return joinHkFacts([formatFieldOpsTemplate(strings.trips.legTo, { origin: trip.origin.name, destination: trip.dest.name }, locale)], locale ?? "en");
}

const stepIndex = (trip: MobileV2Trip): number => MOBILE_V2_TRIP_STEPS.findIndex((s) => s.stage === trip.stage);

function TripEnd(props: {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly place: string;
  readonly time: string;
  readonly end?: boolean;
}): React.ReactElement {
  const text = hkText(props.theme);
  return (
    <View style={{ flexShrink: 1, maxWidth: "38%", rowGap: 3, alignItems: props.end === true ? "flex-end" : "flex-start" }}>
      <Text style={text.label}>{props.label}</Text>
      <Text style={{ ...text.title, fontSize: 14 }}>{props.place}</Text>
      {props.time === "" ? null : <Text style={{ ...text.sub, color: props.theme.ink }}>{props.time}</Text>}
    </View>
  );
}

function TripCard({
  theme,
  trip,
  mine,
  locale: localeProp,
  onOpen,
}: {
  readonly theme: MobileV2Theme;
  readonly trip: MobileV2Trip;
  readonly mine?: boolean;
  readonly locale?: string;
  readonly onOpen: () => void;
}): React.ReactElement {
  const { locale, strings, num, fill } = useHkLocale(localeProp);
  const t = strings.trips;
  const text = hkText(theme);
  const pct = ((stepIndex(trip) + 1) / MOBILE_V2_TRIP_STEPS.length) * 100;
  return (
    <Pressable onPress={onOpen} accessibilityRole="button" accessibilityLabel={fill(t.openTrip, { id: trip.id })}>
      <HkCard theme={theme} accent={mine}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", columnGap: 8, rowGap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", columnGap: 8 }}>
            <FxLtrText style={text.code}>{trip.id}</FxLtrText>
            <FxChip theme={theme} tone={STAGE_TONE[trip.stage]} dense>{t.stage[trip.stage]}</FxChip>
          </View>
          {trip.stage === "in-transit" && trip.etaMin !== null ? (
            <Text style={{ ...text.sub, color: trip.etaMin < 0 ? theme.warning : theme.ink }}>
              {trip.etaMin > 0
                ? fill(t.arrivesIn, { time: formatMobileV2Eta(trip.etaMin, locale) })
                : formatMobileV2Eta(trip.etaMin, locale, { showLate: true })}
            </Text>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", columnGap: 12 }}>
          <TripEnd theme={theme} label={t.from} place={trip.origin.name} time={formatMobileV2WallClock(trip.plannedDepart, locale)} />
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center" }}>
            <View style={{ flex: pct, height: 3, backgroundColor: theme.accent }} />
            <View style={{ width: 28, height: 28, borderRadius: 14, borderWidth: 2, borderColor: theme.accent, alignItems: "center", justifyContent: "center" }}>
              <FxIcon name="truck" size={14} color={theme.accent} />
            </View>
            <View style={{ flex: 100 - pct, height: 3, backgroundColor: theme.borderStrong }} />
          </View>
          <TripEnd theme={theme} label={t.to} place={trip.dest.name} time={formatMobileV2WallClock(trip.plannedArrive, locale)} end />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", columnGap: 8, paddingTop: 10, borderTopWidth: 1, borderTopColor: theme.border }}>
          <View style={{ flex: 1 }}>
            <HkFacts
              theme={theme}
              items={[
                { label: t.vehicle, value: trip.vehicle },
                { label: t.parcels, value: `${num(trip.scanned)}/${num(trip.totalParcels)}` },
                ...(trip.sealNo === null ? [] : [{ label: t.seal, value: trip.sealNo }]),
              ]}
            />
          </View>
          <FxIcon name="chevron-right" size={18} color={theme.muted} />
        </View>
      </HkCard>
    </Pressable>
  );
}

export type MobileV2TripsTab = "all" | "mine" | "transit" | "reconciled";

export interface MobileV2TripsScreenProps {
  readonly theme: MobileV2Theme;
  readonly trips: ReadonlyArray<MobileV2Trip>;
  readonly tab: MobileV2TripsTab;
  readonly onTabChange: (tab: MobileV2TripsTab) => void;
  readonly onOpenTrip: (trip: MobileV2Trip) => void;
  /**
   * Free-text search query (trip ID, vehicle, seal, leg). Optional —
   * design canvas ScrTrips renders a search bar above the filter pills.
   */
  readonly searchQuery?: string;
  readonly onSearchChange?: (q: string) => void;
  /** Scan-seal action invoked by the design-canvas yellow CTA next to the search input. */
  readonly onScanSeal?: () => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

const isMine = (trip: MobileV2Trip): boolean => trip.driver === "You";
const TAB_FILTER: Readonly<Record<MobileV2TripsTab, (trip: MobileV2Trip) => boolean>> = {
  all: () => true,
  mine: isMine,
  transit: (trip) => trip.stage === "in-transit",
  reconciled: (trip) => trip.stage === "reconciled" || trip.stage === "gate-out",
};

export function MobileV2TripsScreen(props: MobileV2TripsScreenProps): React.ReactElement {
  const { theme } = props;
  const { strings, num, fill, direction } = useHkLocale(props.locale);
  const t = strings.trips;
  const query = (props.searchQuery ?? "").trim().toLowerCase();
  const base = query === ""
    ? props.trips
    : props.trips.filter((tr) => `${tr.id} ${tr.vehicle} ${tr.sealNo ?? ""} ${tr.leg}`.toLowerCase().includes(query));
  const filtered = base.filter(TAB_FILTER[props.tab]);
  const mine = filtered.find(isMine) ?? null;
  const others = filtered.filter((tr) => tr !== mine);
  const pill = (key: MobileV2TripsTab, label: string, accessibilityLabel: string) => ({
    key,
    label: fill(label, { count: num(base.filter(TAB_FILTER[key]).length) }),
    active: props.tab === key,
    onPress: () => props.onTabChange(key),
    accessibilityLabel,
  });

  return (
    <HkScreen theme={theme} locale={props.locale} style={props.style}>
      <HkSearch
        theme={theme}
        value={props.searchQuery ?? ""}
        onChange={(value) => props.onSearchChange?.(value)}
        placeholder={t.searchPlaceholder}
        accessibilityLabel={t.searchLabel}
        direction={direction}
        action={props.onScanSeal === undefined
          ? undefined
          : { label: t.scanSeal, accessibilityLabel: t.scanSealA11y, onPress: props.onScanSeal }}
      />
      <HkPills
        theme={theme}
        items={[
          pill("all", t.tabAll, t.showAll),
          pill("mine", t.tabMine, t.showMine),
          pill("transit", t.tabTransit, t.showTransit),
          pill("reconciled", t.tabReconciled, t.showReconciled),
        ]}
      />
      {filtered.length === 0 ? <HkEmpty theme={theme} icon="truck" title={t.noTrips} /> : null}
      {mine === null ? null : (
        <>
          <HkLabel theme={theme}>{t.myTrip}</HkLabel>
          <TripCard theme={theme} trip={mine} mine locale={props.locale} onOpen={() => props.onOpenTrip(mine)} />
        </>
      )}
      {others.length === 0 ? null : <HkLabel theme={theme}>{t.network}</HkLabel>}
      {others.map((tr) => (
        <TripCard key={tr.id} theme={theme} trip={tr} locale={props.locale} onOpen={() => props.onOpenTrip(tr)} />
      ))}
    </HkScreen>
  );
}

export interface MobileV2TripDetailScreenProps {
  readonly theme: MobileV2Theme;
  readonly trip: MobileV2Trip;
  readonly isAdvancingStage?: boolean;
  readonly onAdvanceStage?: (next: MobileV2TripStage) => void;
  readonly onScanSeal?: () => void;
  readonly onScanManifest?: () => void;
  readonly onOpenManifest?: () => void;
  readonly onLiveNav?: () => void;
  readonly onReportIncident?: () => void;
  readonly onClose?: () => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2TripDetailScreen(props: MobileV2TripDetailScreenProps): React.ReactElement {
  const { theme, trip } = props;
  const { locale, strings, num, fill } = useHkLocale(props.locale);
  const t = strings.trips;
  const busy = props.isAdvancingStage === true;
  const done = stepIndex(trip) + 1;
  const next = MOBILE_V2_TRIP_STEPS[done];
  const left = Math.max(0, trip.totalParcels - trip.scanned);

  const hint = (stage: MobileV2TripStep["stage"]): string => {
    if (stage === "sealed" && trip.sealNo !== null) return trip.sealNo;
    return fill(t.stepHint[stage], {
      scanned: num(trip.scanned),
      total: num(trip.totalParcels),
      origin: trip.origin.name,
      destination: trip.dest.name,
    });
  };

  const action = ((): { readonly label: string; readonly icon: MobileV2IconName; readonly run?: () => void; readonly variant?: "success" | "soft" } => {
    const advance = (stage: MobileV2TripStage) => () => props.onAdvanceStage?.(stage);
    switch (trip.stage) {
      case "assigned":
        return { label: t.startGateIn, icon: "shield", run: advance("gate-in") };
      case "gate-in":
        return { label: t.beginLoading, icon: "package", run: advance("loading") };
      case "loading":
        return left > 0
          ? { label: fill(t.scanLeft, { count: num(left) }), icon: "list", run: props.onOpenManifest }
          : { label: t.applySeal, icon: "lock", run: props.onScanSeal };
      case "sealed":
        return { label: t.depart, icon: "truck", run: advance("in-transit"), variant: "success" };
      case "in-transit":
        return { label: t.liveNav, icon: "navigate", run: props.onLiveNav };
      case "arrived":
        return { label: t.sealVerify, icon: "lock", run: advance("gate-out") };
      case "gate-out":
        return { label: t.reconcile, icon: "check-double", run: advance("reconciled"), variant: "success" };
      case "reconciled":
        return { label: t.backToTrips, icon: "check", run: props.onClose, variant: "soft" };
    }
  })();

  return (
    <HkScreen
      theme={theme}
      locale={props.locale}
      style={props.style}
      footer={(
        <HkPair
          side={(
            <FxButton theme={theme} variant="soft" size="lg" full icon="alert" onPress={props.onReportIncident} accessibilityLabel={t.reportIncidentA11y}>
              {t.reportIncident}
            </FxButton>
          )}
          main={(
            <FxButton
              theme={theme}
              variant={action.variant ?? "primary"}
              size="lg"
              full
              icon={action.icon}
              onPress={action.run}
              disabled={busy || action.run === undefined}
            >
              {action.label}
            </FxButton>
          )}
        />
      )}
    >
      <HkFigure
        theme={theme}
        label={t.progress}
        value={num(done)}
        total={num(MOBILE_V2_TRIP_STEPS.length)}
        sub={next === undefined
          ? t.allDone
          : next.stage === "arrived"
            ? fill(t.nextArrive, { destination: trip.dest.name })
            : fill(t.next, { step: t.stepLabel[next.stage] })}
        right={trip.distance === null ? undefined : (
          <HkFacts theme={theme} items={[{ label: t.distance, value: fill(t.distanceKm, { distance: num(trip.distance) }), prose: true }]} />
        )}
      >
        <HkBar theme={theme} pct={(done / MOBILE_V2_TRIP_STEPS.length) * 100} />
      </HkFigure>

      <HkList theme={theme}>
        {MOBILE_V2_TRIP_STEPS.map((step, i) => {
          const isNow = i === done;
          return (
            <HkRow
              key={step.stage}
              theme={theme}
              current={isNow}
              lead={i < done
                ? <HkTile theme={theme} icon="check" tone="success" size={32} round />
                : <HkTile theme={theme} text={num(i + 1)} solid={isNow} size={32} round />}
              title={t.stepLabel[step.stage]}
              sub={hint(step.stage)}
              subCode={step.stage === "sealed" && trip.sealNo !== null}
              right={isNow ? (
                <Text style={{ ...hkText(theme).title, fontSize: 13, color: theme.accent }}>{t.current}</Text>
              ) : undefined}
            />
          );
        })}
      </HkList>

      <HkLabel theme={theme}>{t.parcels}</HkLabel>
      <HkList theme={theme}>
        {trip.manifest.map((m) => (
          <HkRow
            key={m.wb}
            theme={theme}
            lead={<HkTile theme={theme} icon="doc" />}
            title={m.wb}
            code
            sub={formatMobileV2ParcelCount(m.count, locale)}
          />
        ))}
        {props.onOpenManifest === undefined ? null : (
          <HkRow
            theme={theme}
            lead={<HkTile theme={theme} icon="list" tone="accent" />}
            title={t.openManifest}
            sub={hint("loading")}
            chevron
            onPress={props.onOpenManifest}
          />
        )}
      </HkList>
    </HkScreen>
  );
}
