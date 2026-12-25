// Mobile V2 FxMap — a plain grid with the numbered stops at their real relative
// positions, for the Tasks, Map, TripNav and driving lock screens.

import * as React from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import Svg, {
  Circle,
  Defs,
  G,
  Path,
  Pattern,
  Rect,
  Text as SvgText,
} from "react-native-svg";

import {
  MOBILE_V2_FONT_MONO,
  type MobileV2Theme,
} from "./mobile-v2-themes";
import {
  DEFAULT_MOBILE_MAP_POLICY,
  type MobileMapPolicy,
} from "./mobile-shell-policy";
import {
  buildRouteMapModel,
  type RouteMapCluster,
  type RouteMapPin,
} from "./mobile-shell-route-map";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";

export interface MobileV2FxMapProps {
  readonly theme: MobileV2Theme;
  /**
   * When true, renders the compact 380x200 variant used inside the
   * trip-nav preview card. Default false renders the full 380x600
   * canvas variant.
   */
  readonly mini?: boolean;
  /** A stop without coordinates has no place on the map and is not drawn. */
  readonly stops: ReadonlyArray<{
    readonly id: string;
    readonly seq: number;
    readonly active?: boolean;
    readonly status?: string | null;
    readonly latitude?: number | null;
    readonly longitude?: number | null;
  }>;
  readonly mapPolicy?: MobileMapPolicy | null;
  /** Display locale: pin numbers and cluster counts follow its digits (#1774). */
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

type CanvasPin = {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly seq: number;
  readonly active: boolean;
};

type CanvasCluster = {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly count: number;
};

function pctToCanvasX(value: number): number {
  return (value / 100) * 380;
}

function pctToCanvasY(value: number, mini: boolean): number {
  return (value / 100) * (mini ? 200 : 600);
}

function toCanvasPin(
  pin: RouteMapPin,
  stopsById: Map<string, MobileV2FxMapProps["stops"][number]>,
  mini: boolean,
): CanvasPin {
  const stop = stopsById.get(pin.id);
  const seq = stop?.seq ?? 0;
  return Object.freeze({
    id: pin.id,
    x: pctToCanvasX(pin.xPct),
    y: pctToCanvasY(pin.yPct, mini),
    seq,
    active: stop?.active === true,
  });
}

function toCanvasCluster(cluster: RouteMapCluster, mini: boolean): CanvasCluster {
  return Object.freeze({
    key: cluster.key,
    x: pctToCanvasX(cluster.xPct),
    y: pctToCanvasY(cluster.yPct, mini),
    count: cluster.count,
  });
}

function resolveCoordinatePins(
  stops: MobileV2FxMapProps["stops"],
  policy: MobileMapPolicy,
  mini: boolean,
): {
  readonly pins: readonly CanvasPin[];
  readonly clusters: readonly CanvasCluster[];
} | null {
  if (stops.length === 0) return null;
  const points = stops
    .filter(
      (stop) =>
        typeof stop.latitude === "number" &&
        Number.isFinite(stop.latitude) &&
        typeof stop.longitude === "number" &&
        Number.isFinite(stop.longitude),
    )
    .map((stop) => ({
      id: stop.id,
      latitude: stop.latitude as number,
      longitude: stop.longitude as number,
      status: stop.active === true ? "in_progress" : stop.status ?? null,
    }));
  const model = buildRouteMapModel(points, policy);
  if (model.mappableCount === 0) return null;
  const stopsById = new Map(stops.map((stop) => [stop.id, stop]));
  return Object.freeze({
    pins: Object.freeze(model.pins.map((pin) => toCanvasPin(pin, stopsById, mini))),
    clusters: Object.freeze(model.clusters.map((cluster) => toCanvasCluster(cluster, mini))),
  });
}

function buildCoordinateRoutePath(pins: readonly CanvasPin[]): string | null {
  const ordered = pins
    // Stops with no sequence number have no known order, so no line joins them.
    .filter((pin) => pin.seq > 0 && Number.isFinite(pin.x) && Number.isFinite(pin.y))
    .slice()
    .sort((a, b) => a.seq - b.seq);
  if (ordered.length < 2) return null;
  return ordered
    .map((pin, index) => `${index === 0 ? "M" : "L"}${Math.round(pin.x)} ${Math.round(pin.y)}`)
    .join(" ");
}

/** Route map canvas: only real coordinates place a pin, a cluster or the line between stops. */
export function MobileV2FxMap(props: MobileV2FxMapProps): React.ReactElement {
  const { theme } = props;
  const stroke = theme.border;
  // A pin with no sequence number shows no label.
  const pinLabel = (seq: number): string => (seq > 0 ? formatMobileV2Number(seq, props.locale) : "");
  const mini = props.mini === true;
  const coordinateLayer = resolveCoordinatePins(
    props.stops,
    props.mapPolicy ?? DEFAULT_MOBILE_MAP_POLICY,
    mini,
  );
  const pins = coordinateLayer?.pins ?? [];
  const clusters = coordinateLayer?.clusters ?? [];
  const routePath = buildCoordinateRoutePath(pins);

  if (mini) {
    return (
      <View style={[{ flex: 1, backgroundColor: theme.mapBg }, props.style]}>
        <Svg
          viewBox="0 0 380 200"
          preserveAspectRatio="xMidYMid slice"
          width="100%"
          height="100%"
        >
          <Defs>
            <Pattern id="gridmini" width="32" height="32" patternUnits="userSpaceOnUse">
              <Path
                d="M32 0H0V32"
                fill="none"
                stroke={stroke}
                strokeWidth={0.5}
                opacity={0.5}
              />
            </Pattern>
          </Defs>
          <Rect width="380" height="200" fill="url(#gridmini)" />
          {routePath !== null ? <Path
            d={routePath}
            stroke={theme.mapRoute}
            strokeWidth={3.5}
            fill="none"
            strokeLinecap="round"
          /> : null}
          {clusters.map((cluster) => (
            <G key={cluster.key}>
              <Circle cx={cluster.x} cy={cluster.y} r={16} fill={theme.mapRoute} opacity={0.2} />
              <Circle cx={cluster.x} cy={cluster.y} r={11} fill={theme.surface} stroke={theme.mapRoute} strokeWidth={2} />
              <SvgText
                x={cluster.x}
                y={cluster.y + 4}
                textAnchor="middle"
                fontSize={10}
                fontWeight="bold"
                fill={theme.ink}
                fontFamily={MOBILE_V2_FONT_MONO}
              >
                {formatMobileV2Number(cluster.count, props.locale)}
              </SvgText>
            </G>
          ))}
          {pins.map((pin) => (
            <G key={pin.id}>
              {pin.active ? <Circle cx={pin.x} cy={pin.y} r={18} fill={theme.accent} opacity={0.18} /> : null}
              <Circle
                cx={pin.x}
                cy={pin.y}
                r={11}
                fill={theme.surface}
                stroke={pin.active ? theme.accent : theme.mapRoute}
                strokeWidth={pin.active ? 3 : 2.25}
              />
              <SvgText
                x={pin.x}
                y={pin.y + 4}
                textAnchor="middle"
                fontSize={10}
                fontWeight="bold"
                fill={theme.ink}
                fontFamily={MOBILE_V2_FONT_MONO}
              >
                {pinLabel(pin.seq)}
              </SvgText>
            </G>
          ))}
        </Svg>
      </View>
    );
  }

  return (
    <View style={[{ flex: 1, backgroundColor: theme.mapBg }, props.style]}>
      <Svg
        viewBox="0 0 380 600"
        preserveAspectRatio="xMidYMid slice"
        width="100%"
        height="100%"
      >
        <Defs>
          <Pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">
            <Path
              d="M40 0H0V40"
              fill="none"
              stroke={stroke}
              strokeWidth={0.5}
              opacity={0.6}
            />
          </Pattern>
        </Defs>
        <Rect width="380" height="600" fill="url(#grid)" />
          {/* Route polyline */}
        {routePath !== null ? <Path
          d={routePath}
          stroke={theme.mapRoute}
          strokeWidth={4}
          fill="none"
          strokeLinecap="round"
        /> : null}
        {clusters.map((cluster) => (
          <G key={cluster.key}>
            <Circle cx={cluster.x} cy={cluster.y} r={22} fill={theme.mapRoute} opacity={0.2} />
            <Circle cx={cluster.x} cy={cluster.y} r={16} fill={theme.surface} stroke={theme.mapRoute} strokeWidth={2.5} />
            <SvgText
              x={cluster.x}
              y={cluster.y + 5}
              textAnchor="middle"
              fontSize={12}
              fontWeight="bold"
              fill={theme.ink}
              fontFamily={MOBILE_V2_FONT_MONO}
            >
              {formatMobileV2Number(cluster.count, props.locale)}
            </SvgText>
          </G>
        ))}
        {/* Numbered stops from the resolver-backed route projection. */}
        {pins.map((s, index) => (
          <G key={`${s.id}-${index}`}>
            {s.active ? <Circle cx={s.x} cy={s.y} r={22} fill={theme.accent} opacity={0.18} /> : null}
            <Circle
              cx={s.x}
              cy={s.y}
              r={14}
              fill={theme.surface}
              stroke={s.active ? theme.accent : theme.mapRoute}
              strokeWidth={s.active ? 3 : 2.5}
            />
            <SvgText
              x={s.x}
              y={s.y + 5}
              textAnchor="middle"
              fontSize={13}
              fontWeight="bold"
              fill={theme.ink}
              fontFamily={MOBILE_V2_FONT_MONO}
            >
              {pinLabel(s.seq)}
            </SvgText>
          </G>
        ))}
      </Svg>
    </View>
  );
}
