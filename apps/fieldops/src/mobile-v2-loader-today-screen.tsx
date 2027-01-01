// Loader home: how much of the wave is out, the scan action, who is waiting at
// the bays, and the other hub tools. All values come from the caller.

import * as React from "react";
import { Pressable, View, type StyleProp, type ViewStyle } from "react-native";

import { type FieldOpsStrings, selectFieldOpsPluralForm } from "./i18n";
import { reportUncataloguedLabel } from "./mobile-debug";
import {
  HkBar,
  HkCard,
  HkFacts,
  HkFigure,
  HkLabel,
  HkList,
  HkRing,
  HkRow,
  HkScreen,
  HkTile,
  HkText as Text,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { MobileV2ListStateView } from "./mobile-v2-list-state-view";
import { formatMobileV2WallClock } from "./mobile-v2-ops-helpers";
import { FxButton, FxLtrText } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export type MobileV2LoaderQuickActionId =
  | "loader-scan"
  | "loader-manifest"
  | "bay-board"
  | "inbound"
  | "receiving"
  | "hold"
  | "day-count"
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

// Tile text comes from the catalog, keyed by the closed tile id. The resolver's
// rows carry fixed English text, shown only for an id this build does not know,
// and that id is logged.
function quickActionCopy(
  action: MobileV2LoaderQuickAction,
  strings: FieldOpsStrings,
): { readonly label: string; readonly sub: string } {
  const tiles = strings.loaderToday.quickActionTiles;
  const rowId: string = action.id;
  switch (action.id) {
    case "loader-scan":
      return { label: strings.loaderToday.scanOut, sub: tiles.scanOutSub };
    case "loader-manifest":
      return { label: tiles.manifest, sub: tiles.manifestSub };
    case "bay-board":
      return { label: tiles.bayBoard, sub: tiles.bayBoardSub };
    case "inbound":
      return { label: tiles.inboundDock, sub: tiles.inboundDockSub };
    case "receiving":
      return { label: strings.receiving.title, sub: strings.receiving.tileSub };
    case "hold":
      return { label: strings.shell.screenTitles.hold, sub: tiles.holdSub };
    case "day-count":
      return { label: strings.eodReconSheet.title, sub: strings.loaderHub.dayCountSub };
    case "sync":
      return { label: strings.taskViews.typeSync, sub: strings.outbox.savedLocally };
    default:
      reportUncataloguedLabel("loader_today_quick_action", rowId);
      return { label: action.label, sub: action.sub };
  }
}

export function MobileV2LoaderTodayScreen(
  props: MobileV2LoaderTodayScreenProps,
): React.ReactElement {
  const { theme, quickActions } = props;
  const { locale, strings, num, fill, pair } = useHkLocale(props.locale);
  const copy = strings.loaderToday;
  const text = hkText(theme);
  const pct = props.totalParcels > 0
    ? Math.round((props.scannedParcels / props.totalParcels) * 100)
    : 0;
  const remaining = Math.max(0, props.totalParcels - props.scannedParcels);
  const count = (base: "parcelsLeft" | "driversWaiting", value: number): string =>
    fill(selectFieldOpsPluralForm(copy, base, locale, value), { count: num(value) });
  const scan = quickActions?.find((a) => a.id === "loader-scan");
  const tools = quickActions?.filter((a) => a.id !== "loader-scan") ?? [];
  const a11y = (tile: { readonly label: string; readonly sub: string }): string =>
    fill(strings.cleaningScreen.itemA11y, { label: tile.label, sub: tile.sub });

  return (
    <HkScreen theme={theme} locale={props.locale} style={props.style}>
      <HkFigure
        theme={theme}
        label={copy.waveProgress}
        value={num(props.scannedParcels)}
        total={num(props.totalParcels)}
        sub={pair(count("parcelsLeft", remaining), count("driversWaiting", props.driversWaiting))}
        right={<HkRing theme={theme} pct={pct} label={`${num(pct)}%`} />}
      >
        <HkFacts
          theme={theme}
          items={[
            // The cut-off is empty until the hub has a wave with a leaving time.
            ...(props.cutOff === "" ? [] : [{ label: copy.cutOffLabel, value: formatMobileV2WallClock(props.cutOff, locale), prose: true }]),
            { label: copy.coldLabel, value: num(props.coldChainCount) },
            { label: copy.routesLabel, value: num(props.liveRoutes) },
          ]}
        />
      </HkFigure>

      {scan === undefined ? null : (
        <FxButton
          theme={theme}
          variant="primary"
          size="lg"
          full
          icon="scan"
          onPress={() => props.onSelectAction?.(scan.id)}
          accessibilityLabel={a11y(quickActionCopy(scan, strings))}
        >
          {copy.scanOut}
        </FxButton>
      )}

      <HkLabel theme={theme} right={props.drivers.length === 0 ? undefined : <FxLtrText style={text.label}>{num(props.drivers.length)}</FxLtrText>}>
        {copy.driversInQueueHeading}
      </HkLabel>
      <HkList theme={theme}>
        {props.drivers.length === 0 ? (
          <HkRow theme={theme} title={copy.noDrivers} titleTone="muted" />
        ) : props.drivers.map((d) => (
          <HkRow
            key={d.name + d.route}
            theme={theme}
            lead={<HkTile theme={theme} icon="truck" />}
            title={d.name}
            sub={d.route}
            subCode
            right={(
              <View style={{ width: 84, rowGap: 6, alignItems: "flex-end" }}>
                <Text style={{ ...text.sub, color: theme.ink }}>
                  {d.status === "loading" ? `${num(d.pct)}%` : strings.warehouseStatus.waiting}
                </Text>
                <HkBar theme={theme} pct={d.pct} />
              </View>
            )}
          />
        ))}
      </HkList>

      {/* #600: a valid empty list hides the tools; a missing or malformed one shows its error. */}
      {quickActions !== null && tools.length === 0 ? null : (
        <HkLabel theme={theme}>{copy.quickActionsHeading}</HkLabel>
      )}
      {quickActions === null ? (
        <MobileV2ListStateView
          theme={theme}
          locale={locale}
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
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {tools.map((action) => {
            const tile = quickActionCopy(action, strings);
            return (
              <Pressable
                key={action.id}
                onPress={() => props.onSelectAction?.(action.id)}
                accessibilityRole="button"
                accessibilityLabel={a11y(tile)}
                style={{ flexGrow: 1, flexBasis: "45%", minWidth: 0 }}
              >
                <HkCard theme={theme} padding={12} style={{ flex: 1, flexDirection: "row", alignItems: "center", columnGap: 10, rowGap: 0 }}>
                  <HkTile theme={theme} icon={action.icon} tone="accent" size={36} />
                  <View style={{ flex: 1, minWidth: 0, rowGap: 2, alignItems: "flex-start" }}>
                    <Text style={{ ...text.title, fontSize: 14 }}>{tile.label}</Text>
                    <Text style={{ ...text.sub, fontSize: 12, lineHeight: 16 }}>{tile.sub}</Text>
                  </View>
                </HkCard>
              </Pressable>
            );
          })}
        </View>
      )}
    </HkScreen>
  );
}
