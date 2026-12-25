// Sorting: which bay the last parcel goes in, the scan action and how full
// each sort bay is.

import * as React from "react";
import { Pressable, View, type StyleProp, type ViewStyle } from "react-native";

import {
  HkBar,
  HkCard,
  HkEmpty,
  HkLabel,
  HkList,
  HkRow,
  HkScreen,
  HkText as Text,
  HkTile,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { formatMobileV2Bay, formatMobileV2WallClock } from "./mobile-v2-ops-helpers";
import { FxButton, FxLtrText } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2SortationBay {
  readonly id: string;
  readonly label: string;
  readonly routeId: string | null;
  readonly transfer: boolean;
  readonly exception: boolean;
  readonly count: number;
  readonly capacity: number;
  /** False when the warehouse set no size for this bay: no share is shown. */
  readonly capacityKnown?: boolean;
  readonly driver?: string | null;
  readonly status?: "free" | "waiting" | "loading" | "maint";
  readonly loadedPct?: number;
}

export interface MobileV2SortationInduction {
  readonly id: string;
  readonly parcel: string;
  readonly bay: string;
  readonly dest: string;
  readonly at: string;
}

export interface MobileV2SortationScreenProps {
  readonly theme: MobileV2Theme;
  readonly bays: ReadonlyArray<MobileV2SortationBay>;
  readonly recent: ReadonlyArray<MobileV2SortationInduction>;
  readonly inductedThisSession: number;
  readonly throughputPerHour: number;
  readonly minutesElapsed: number;
  readonly onScanInduct: () => void;
  readonly onOpenBay: (bay: MobileV2SortationBay) => void;
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/** From here on a bay is close to full and its bar turns red. */
const NEARLY_FULL_PCT = 85;

function BayCard({
  theme,
  bay,
  isLast,
  locale: localeProp,
  onPress,
}: {
  readonly theme: MobileV2Theme;
  readonly bay: MobileV2SortationBay;
  /** The last parcel went into this bay. */
  readonly isLast: boolean;
  readonly locale?: string;
  readonly onPress: () => void;
}): React.ReactElement {
  const { locale, strings, num, fill } = useHkLocale(localeProp);
  const copy = strings.sortationScreen;
  const text = hkText(theme);
  const known = bay.capacityKnown !== false && bay.capacity > 0;
  const pct = known ? Math.round((bay.count / bay.capacity) * 100) : 0;
  const id = formatMobileV2Bay(bay.id, locale);
  const label = bay.transfer ? copy.interHub : bay.exception ? copy.review : bay.label;
  const nearlyFull = pct >= NEARLY_FULL_PCT;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={fill(copy.openBayA11y, { id, label })}
      style={{ flexGrow: 1, flexBasis: "45%", minWidth: 0 }}
    >
      <HkCard theme={theme} accent={isLast} padding={11} style={{ flex: 1, rowGap: 7 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <HkTile theme={theme} text={id} size={36} tone={bay.exception ? "danger" : bay.transfer ? "info" : "accent"} />
          {known ? (
            <FxLtrText style={{ ...text.code, color: nearlyFull ? theme.danger : theme.muted }}>{`${num(pct)}%`}</FxLtrText>
          ) : null}
        </View>
        <Text style={{ ...text.title, fontSize: 14 }}>{label}</Text>
        {known ? <HkBar theme={theme} pct={pct} tone={nearlyFull ? "danger" : "accent"} /> : null}
        <FxLtrText style={{ ...text.code, fontSize: 12 }}>
          {known ? `${num(bay.count)}/${num(bay.capacity)}` : num(bay.count)}
        </FxLtrText>
      </HkCard>
    </Pressable>
  );
}

export function MobileV2SortationScreen(props: MobileV2SortationScreenProps): React.ReactElement {
  const { theme, bays, recent } = props;
  const { locale, strings, num, fill } = useHkLocale(props.locale);
  const copy = strings.sortationScreen;
  const text = hkText(theme);
  const sized = bays.filter((b) => b.capacityKnown !== false);
  const capacity = sized.reduce((n, b) => n + b.capacity, 0);
  const pct = capacity > 0 ? Math.round((sized.reduce((n, b) => n + b.count, 0) / capacity) * 100) : null;
  const last = recent[0];
  const bayText = (id: string): string => formatMobileV2Bay(id, locale);

  return (
    <HkScreen theme={theme} locale={props.locale} style={props.style}>
      <HkCard theme={theme} accent>
        <View style={{ flexDirection: "row", alignItems: "center", columnGap: 12 }}>
          <View style={{ flex: 1, minWidth: 0, rowGap: 5, alignItems: "flex-start" }}>
            <Text style={{ ...text.label, color: theme.accent }}>{copy.lastScan}</Text>
            {last === undefined ? (
              <Text style={text.title}>{copy.emptyPrompt}</Text>
            ) : (
              <>
                <Text style={text.title}>{last.dest}</Text>
                <FxLtrText style={text.code}>{last.parcel}</FxLtrText>
              </>
            )}
          </View>
          {last === undefined ? null : <HkTile theme={theme} text={bayText(last.bay)} size={76} solid />}
        </View>
      </HkCard>
      <FxButton theme={theme} variant="primary" size="lg" full icon="scan" onPress={props.onScanInduct}>
        {copy.scanParcelAutoRoute}
      </FxButton>

      <HkLabel
        theme={theme}
        right={pct === null ? undefined : <Text style={text.sub}>{fill(copy.percentFull, { pct: num(pct) })}</Text>}
      >
        {copy.sortBays}
      </HkLabel>
      {bays.length === 0 ? <HkEmpty theme={theme} icon="package" title={copy.noBays} /> : (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {bays.map((bay) => (
            <BayCard
              key={bay.id}
              theme={theme}
              bay={bay}
              isLast={last?.bay === bay.id}
              locale={props.locale}
              onPress={() => props.onOpenBay(bay)}
            />
          ))}
        </View>
      )}

      {recent.length < 2 ? null : (
        <>
          <HkLabel theme={theme}>{copy.recentInductions}</HkLabel>
          <HkList theme={theme}>
            {recent.slice(1).map((scan) => (
              <HkRow
                key={scan.id}
                theme={theme}
                lead={<HkTile theme={theme} text={bayText(scan.bay)} />}
                title={scan.parcel}
                code
                sub={scan.dest}
                right={<Text style={text.sub}>{formatMobileV2WallClock(scan.at, locale)}</Text>}
              />
            ))}
          </HkList>
        </>
      )}
    </HkScreen>
  );
}
