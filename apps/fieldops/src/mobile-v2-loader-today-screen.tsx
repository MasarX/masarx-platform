// Mobile V2 Loader Today screen — pixel-faithful port of design source
// flow-loader.jsx ScrLoaderToday. Loader home dashboard: chrome hero with
// wave progress + circular ring, cut-off/cold-chain/routes stat strip,
// 2×3 quick-actions grid (Scan-out, Manifest, Bay board, Inbound dock,
// Hold queue, Sync), and drivers-in-queue list with avatar tiles.
//
// All values flow through props — zero hardcoded business literals per
// AGENTS.md. Counts/durations/ids resolve upstream.

import * as React from "react";
import { Pressable, ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import Svg, { Circle } from "react-native-svg";

import { FxIcon } from "./mobile-v2-icon";
import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralCategory,
  type FieldOpsStrings,
} from "./i18n";
import { reportUncataloguedLabel } from "./mobile-debug";
import {
  formatMobileV2Number,
  formatMobileV2ParcelCount,
  formatMobileV2WallClock,
} from "./mobile-v2-ops-helpers";
import { MobileV2ListStateView } from "./mobile-v2-list-state-view";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import {
  FxAvatar,
  FxCard,
  FxChip,
  FxCol,
  FxLtrText,
  FxRow,
} from "./mobile-v2-primitives";
import {
  MOBILE_V2_DIMENSIONS,
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2LoaderQuickActionId =
  | "loader-scan"
  | "loader-manifest"
  | "bay-board"
  | "inbound"
  | "hold"
  | "sync";

export interface MobileV2LoaderQuickAction {
  readonly id: MobileV2LoaderQuickActionId;
  readonly icon: MobileV2IconName;
  /** The resolver's English row text; shown only for an id the catalog does not know (logged). */
  readonly label: string;
  readonly sub: string;
}

export type MobileV2LoaderDriverStatus = "loading" | "waiting";

export interface MobileV2LoaderDriverQueueEntry {
  readonly name: string;
  readonly route: string;
  readonly pct: number;
  readonly status: MobileV2LoaderDriverStatus;
}

export interface MobileV2LoaderTodayScreenProps {
  readonly theme: MobileV2Theme;
  readonly waveLabel: string;
  readonly cutOff: string;
  readonly coldChainCount: number;
  readonly liveRoutes: number;
  readonly totalParcels: number;
  readonly scannedParcels: number;
  readonly driversWaiting: number;
  /** `null`: the live tile list is missing or malformed, so the section shows its error state (#600). `[]` hides the section. */
  readonly quickActions: ReadonlyArray<MobileV2LoaderQuickAction> | null;
  readonly drivers: ReadonlyArray<MobileV2LoaderDriverQueueEntry>;
  /** The display locale; every caller passes it (`ctx.locale` in the shell, the gallery locale in preview). */
  readonly locale: string;
  readonly onRetryQuickActions?: () => void;
  readonly onSelectAction?: (id: MobileV2LoaderQuickActionId) => void;
  readonly style?: StyleProp<ViewStyle>;
}

// Design `ScrLoaderToday` section heads (flow-loader.jsx:59,84) carry
// `margin:'18px 4px 8px'` — the 18/8 vertical gaps come from the
// surrounding rowGap + FxCol gap; the 4px horizontal inset is reproduced
// here so the head text aligns with the design (was flush at 16px → dX-4).
const SECTION_HEAD_STYLE = {
  fontSize: 10,
  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
  letterSpacing: 0.8,
  textTransform: "uppercase" as const,
  fontFamily: MOBILE_V2_FONT_SANS,
  marginHorizontal: MOBILE_V2_SPACING.sm,
};

function initialsFrom(name: string): string {
  const parts = name.split(/\s+/).filter((p) => p.length > 0);
  return parts.map((p) => (p[0] ?? "").toUpperCase()).slice(0, 2).join("");
}

function formatParcelsLeft(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["loaderToday"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  const template =
    category === "zero"
      ? copy.parcelsLeftZero
      : category === "one"
        ? copy.parcelsLeftOne
        : category === "two"
          ? copy.parcelsLeftTwo
          : category === "few"
            ? copy.parcelsLeftFew
            : category === "many"
              ? copy.parcelsLeftMany
              : copy.parcelsLeftOther;
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

function formatDriversWaiting(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["loaderToday"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  const template =
    category === "zero"
      ? copy.driversWaitingZero
      : category === "one"
        ? copy.driversWaitingOne
        : category === "two"
          ? copy.driversWaitingTwo
          : category === "few"
            ? copy.driversWaitingFew
            : category === "many"
              ? copy.driversWaitingMany
              : copy.driversWaitingOther;
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

// Tile text comes from the catalog, keyed by the closed tile id. The resolver's
// rows carry fixed English `label`/`sub` text (migration
// 202605281800_fieldops_mobile_v2_warehouse_loader_readback_v1.sql), which is
// shown only for an id this build does not know, and that id is logged.
function quickActionCopy(
  action: MobileV2LoaderQuickAction,
  strings: FieldOpsStrings,
): { readonly label: string; readonly sub: string } {
  const tiles = strings.loaderToday.quickActionTiles;
  const rowId: string = action.id;
  switch (action.id) {
    case "loader-scan":
      return { label: strings.taskViews.typeScanOut, sub: tiles.scanOutSub };
    case "loader-manifest":
      return { label: strings.trips.manifest, sub: tiles.manifestSub };
    case "bay-board":
      return { label: tiles.bayBoard, sub: tiles.bayBoardSub };
    case "inbound":
      return { label: tiles.inboundDock, sub: tiles.inboundDockSub };
    case "hold":
      return { label: strings.shell.screenTitles.hold, sub: strings.header.exceptions };
    case "sync":
      return { label: strings.taskViews.typeSync, sub: strings.shell.outboxLabel };
    default:
      reportUncataloguedLabel("loader_today_quick_action", rowId);
      return { label: action.label, sub: action.sub };
  }
}

function formatLiveRoutes(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["loaderToday"],
): string {
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  const template =
    category === "zero"
      ? copy.liveRoutesZero
      : category === "one"
        ? copy.liveRoutesOne
        : category === "two"
          ? copy.liveRoutesTwo
          : category === "few"
            ? copy.liveRoutesFew
            : category === "many"
              ? copy.liveRoutesMany
              : copy.liveRoutesOther;
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

export function MobileV2LoaderTodayScreen(
  props: MobileV2LoaderTodayScreenProps,
): React.ReactElement {
  const { theme } = props;
  const displayLocale = props.locale;
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.loaderToday;
  const writingDirection = resolveDirectionForLocale(locale);
  const quickActions = props.quickActions;
  const pct = props.totalParcels > 0
    ? Math.round((props.scannedParcels / props.totalParcels) * 100)
    : 0;
  const remaining = Math.max(0, props.totalParcels - props.scannedParcels);
  const circumference = 2 * Math.PI * 26;
  const dashLen = (pct / 100) * circumference;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
          rowGap: MOBILE_V2_SPACING["5xl"],
          paddingBottom: 96,
        }}
      >
        {/* Chrome hero */}
        <View
          style={{
            backgroundColor: theme.chrome,
            borderRadius: MOBILE_V2_RADII.card,
            padding: MOBILE_V2_SPACING["3xl"],
          }}
        >
          <FxRow justify="space-between" align="flex-start">
            <FxCol gap={4} style={{ flex: 1 }}>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.onChrome,
                  opacity: 0.7,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.waveProgress}
              </Text>
              {/* Single LTR-pinned fraction run so Arabic RTL keeps
                  scanned/total order instead of mirroring a split flex row (#1960). */}
              <FxLtrText
                style={{
                  fontSize: 32,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  color: theme.onChrome,
                  letterSpacing: -1,
                  alignSelf: "flex-start",
                }}
              >
                {formatMobileV2Number(props.scannedParcels, displayLocale)}
                <Text
                  style={{
                    color: theme.onChrome,
                    opacity: 0.5,
                  }}
                >
                  /{formatMobileV2Number(props.totalParcels, displayLocale)}
                </Text>
              </FxLtrText>
              <Text
                style={{
                  fontSize: 12,
                  color: theme.onChrome,
                  opacity: 0.7,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {formatFieldOpsTemplate(
                  strings.lookupScreen.metaPair,
                  {
                    primary: formatParcelsLeft(remaining, displayLocale, copy),
                    secondary: formatDriversWaiting(props.driversWaiting, displayLocale, copy),
                  },
                  displayLocale,
                )}
              </Text>
            </FxCol>

            <View
              style={{
                width: MOBILE_V2_DIMENSIONS.progressRing,
                height: MOBILE_V2_DIMENSIONS.progressRing,
                position: "relative",
              }}
            >
              <Svg width={64} height={64} viewBox="0 0 64 64">
                <Circle cx={32} cy={32} r={26} fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth={6} />
                <Circle
                  cx={32}
                  cy={32}
                  r={26}
                  fill="none"
                  stroke={theme.accent}
                  strokeWidth={6}
                  strokeDasharray={`${dashLen} ${circumference}`}
                  strokeLinecap="round"
                  transform="rotate(-90 32 32)"
                />
              </Svg>
              <View
                style={{
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  left: 0,
                  right: 0,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <FxLtrText
                  style={{
                    fontSize: 14,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    color: theme.onChrome,
                  }}
                >
                  {formatMobileV2Number(pct, displayLocale)}%
                </FxLtrText>
              </View>
            </View>
          </FxRow>

          <View
            style={{
              height: 1,
              backgroundColor: "rgba(255,255,255,0.1)",
              marginVertical: MOBILE_V2_SPACING["2xl"],
            }}
          />

          <FxRow gap={MOBILE_V2_SPACING["4xl"]}>
            <FxCol gap={2}>
              <Text
                style={{
                  fontSize: 10,
                  color: theme.onChrome,
                  opacity: 0.6,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.cutOffLabel}
              </Text>
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  color: theme.onChrome,
                  writingDirection,
                }}
              >
                {/* E6: the loader resolver honestly returns an empty
                    `cutOff` until a loader-wave source table ships — render
                    a neutral em-dash placeholder rather than a blank cell.
                    The session's "HH:MM" cut-off takes the locale's digits
                    and day period ("ص"/"م" in Arabic), so it follows the
                    screen's direction instead of a forced-LTR run. */}
                {props.cutOff.length > 0 ? formatMobileV2WallClock(props.cutOff, displayLocale) : "—"}
              </Text>
            </FxCol>
            <FxCol gap={2}>
              <Text
                style={{
                  fontSize: 10,
                  color: theme.onChrome,
                  opacity: 0.6,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {strings.routeLoad.cold}
              </Text>
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  color: theme.onChrome,
                  writingDirection,
                }}
              >
                {formatMobileV2ParcelCount(props.coldChainCount, displayLocale)}
              </Text>
            </FxCol>
            <FxCol gap={2}>
              <Text
                style={{
                  fontSize: 10,
                  color: theme.onChrome,
                  opacity: 0.6,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
                }}
              >
                {copy.routesLabel}
              </Text>
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  color: theme.onChrome,
                  writingDirection,
                }}
              >
                {formatLiveRoutes(props.liveRoutes, displayLocale, copy)}
              </Text>
            </FxCol>
          </FxRow>
        </View>

        {/* Quick actions (#600): a valid empty list hides the row; a
            missing or malformed list shows the standard error state. */}
        {quickActions !== null && quickActions.length === 0 ? null : (
        <FxCol gap={MOBILE_V2_SPACING.lg}>
          <Text style={[SECTION_HEAD_STYLE, { color: theme.muted, writingDirection }]}>
            {copy.quickActionsHeading}
          </Text>
          {quickActions === null ? (
            <MobileV2ListStateView
              theme={theme}
              locale={displayLocale}
              isLoading={false}
              isError
              errorTitle={copy.quickActionsErrorTitle}
              errorMessage={copy.quickActionsErrorMessage}
              retryLabel={copy.retry}
              onRetry={props.onRetryQuickActions}
              style={{ flex: 0 }}
            >
              {null}
            </MobileV2ListStateView>
          ) : (
          <>
          {/* Design grid (flow-loader.jsx:60) is `gap:10` with NO outer
              padding. Each cell adds `paddingVertical`/`paddingHorizontal`
              of 5 to build the 10px inter-card gutter; the negative margin
              on both axes cancels that padding at the grid's outer edges so
              the block is not 10px taller/wider than the design (was the
              source of the cumulative +10 dY on the drivers section). */}
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              marginHorizontal: -MOBILE_V2_SPACING.xl / 2,
              marginVertical: -MOBILE_V2_SPACING.xl / 2,
            }}
          >
            {quickActions.map((a) => {
              const tile = quickActionCopy(a, strings);
              return (
              <View
                key={a.id}
                style={{
                  width: "50%",
                  paddingHorizontal: MOBILE_V2_SPACING.xl / 2,
                  paddingVertical: MOBILE_V2_SPACING.xl / 2,
                }}
              >
                <Pressable
                  onPress={() => props.onSelectAction?.(a.id)}
                  accessibilityRole="button"
                  accessibilityLabel={formatFieldOpsTemplate(
                    strings.cleaningScreen.itemA11y,
                    { label: tile.label, sub: tile.sub },
                    displayLocale,
                  )}
                >
                  <FxCard theme={theme} padding={14}>
                    <FxRow gap={MOBILE_V2_SPACING.xl}>
                      <View
                        style={{
                          width: 34,
                          height: 34,
                          borderRadius: 10,
                          backgroundColor: theme.accentSoft,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <FxIcon name={a.icon} size={18} color={theme.accent} />
                      </View>
                      <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                        <Text
                          style={{
                            fontSize: 13,
                            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                            color: theme.ink,
                            fontFamily: MOBILE_V2_FONT_SANS,
                            writingDirection,
                          }}
                          numberOfLines={1}
                        >
                          {tile.label}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            color: theme.muted,
                            fontFamily: MOBILE_V2_FONT_SANS,
                            writingDirection,
                          }}
                          numberOfLines={2}
                        >
                          {tile.sub}
                        </Text>
                      </FxCol>
                    </FxRow>
                  </FxCard>
                </Pressable>
              </View>
              );
            })}
          </View>
          </>
          )}
        </FxCol>
        )}

        {/* Drivers in queue */}
        <FxCol gap={MOBILE_V2_SPACING.lg}>
          <Text style={[SECTION_HEAD_STYLE, { color: theme.muted, writingDirection }]}>
            {copy.driversInQueueHeading}
          </Text>
          <View
            style={{
              backgroundColor: theme.border,
              borderRadius: MOBILE_V2_RADII.card,
              overflow: "hidden",
              rowGap: 1,
            }}
          >
            {props.drivers.map((d) => (
              <View
                key={d.name + d.route}
                style={{
                  backgroundColor: theme.surface,
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                }}
              >
                <FxRow gap={MOBILE_V2_SPACING.xl} align="center">
                  <FxAvatar theme={theme} name={initialsFrom(d.name)} size={32} />
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                      numberOfLines={1}
                    >
                      {d.name}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        writingDirection,
                      }}
                      numberOfLines={1}
                    >
                      {formatFieldOpsTemplate(
                        copy.driverRouteLoaded,
                        {
                          route: d.route,
                          pct: formatMobileV2Number(d.pct, displayLocale),
                        },
                        displayLocale,
                      )}
                    </Text>
                  </FxCol>
                  <FxChip theme={theme} tone={d.status === "loading" ? "info" : "warning"} dense>
                    {d.status === "loading" ? strings.trips.stage.loading : strings.warehouseStatus.waiting}
                  </FxChip>
                </FxRow>
              </View>
            ))}
          </View>
        </FxCol>
      </ScrollView>
    </View>
  );
}
