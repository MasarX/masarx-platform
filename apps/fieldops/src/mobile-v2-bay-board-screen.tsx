// Bays: one row per bay with who is loading there and how full the van is.

import * as React from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";

import {
  HkBar,
  HkEmpty,
  HkList,
  HkPills,
  HkRow,
  HkScreen,
  HkTile,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { formatMobileV2Bay } from "./mobile-v2-ops-helpers";
import { FxChip, FxLtrText } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export type MobileV2BayStatus = "free" | "loading" | "waiting" | "maint";

export interface MobileV2BayEntry {
  readonly id: string;
  /** Null when no driver is at the bay. */
  readonly driver: string | null;
  readonly route: string | null;
  /** Shown under the name when there is no route, e.g. how many parcels wait. */
  readonly note?: string;
  readonly status: MobileV2BayStatus;
  readonly pct: number;
}

export interface MobileV2BayBoardScreenProps {
  readonly theme: MobileV2Theme;
  readonly bays: ReadonlyArray<MobileV2BayEntry>;
  readonly onOpenBay?: (id: string) => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

const BAY_STATUS_TONE: Readonly<Record<MobileV2BayStatus, "success" | "accent" | "warning" | "neutral">> =
  Object.freeze({
    free: "success",
    loading: "accent",
    waiting: "warning",
    maint: "neutral",
  });

export function MobileV2BayBoardScreen(
  props: MobileV2BayBoardScreenProps,
): React.ReactElement {
  const { theme, bays } = props;
  const { locale, strings, num, fill } = useHkLocale(props.locale);
  const copy = strings.bayBoardScreen;
  const [filter, setFilter] = React.useState<"all" | "loading" | "free">("all");
  const shown = filter === "all" ? bays : bays.filter((b) => b.status === filter);
  const pill = (key: typeof filter) => ({
    key,
    label: fill(key === "all" ? strings.trips.tabAll : copy[key], { count: num(key === "all" ? bays.length : bays.filter((b) => b.status === key).length) }),
    active: filter === key,
    onPress: () => setFilter(key),
  });
  if (bays.length === 0) {
    return (
      <HkScreen theme={theme} locale={props.locale} style={props.style}>
        <HkEmpty theme={theme} icon="package" title={copy.emptyBays} />
      </HkScreen>
    );
  }
  return (
    <HkScreen theme={theme} locale={props.locale} style={props.style}>
      <HkPills theme={theme} items={[pill("all"), pill("loading"), pill("free")]} />
      {shown.length === 0 ? null : (
        <HkList theme={theme}>
          {shown.map((b) => {
            const bay = formatMobileV2Bay(b.id, locale);
            const status = b.status === "loading" ? strings.trips.stage.loading : strings.warehouseStatus[b.status];
            return (
              <HkRow
                key={b.id}
                theme={theme}
                lead={<HkTile theme={theme} text={bay} size={46} tone={b.status === "loading" ? "accent" : "neutral"} />}
                title={b.driver ?? (b.status === "maint" ? copy.closed : copy.noVan)}
                titleTone={b.driver === null ? "muted" : "ink"}
                sub={b.route ?? b.note}
                subCode={b.route !== null}
                below={b.status !== "loading" ? undefined : (
                  <View style={{ alignSelf: "stretch", flexDirection: "row", alignItems: "center", columnGap: 8, marginTop: 3 }}>
                    <View style={{ flex: 1 }}><HkBar theme={theme} pct={b.pct} /></View>
                    <FxLtrText style={{ ...hkText(theme).code, fontSize: 12, color: theme.ink }}>{`${num(b.pct)}%`}</FxLtrText>
                  </View>
                )}
                right={<FxChip theme={theme} tone={BAY_STATUS_TONE[b.status]} dense>{status}</FxChip>}
                chevron={props.onOpenBay !== undefined}
                onPress={props.onOpenBay === undefined ? undefined : () => props.onOpenBay?.(b.id)}
                accessibilityLabel={fill(strings.sortationScreen.openBayA11y, { id: bay, label: status })}
              />
            );
          })}
        </HkList>
      )}
    </HkScreen>
  );
}
