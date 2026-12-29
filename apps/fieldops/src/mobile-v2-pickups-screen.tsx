// Pickups: search, filters and one card per merchant with its time window and
// how many parcels are collected.

import * as React from "react";
import { Platform, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
} from "./i18n";
import {
  HkBar,
  HkCard,
  HkEmpty,
  HkPills,
  HkVirtualizedScreen,
  HkSearch,
  HkText as Text,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { FxIcon } from "./mobile-v2-icon";
import {
  formatMobileV2HeaderCode,
  formatMobileV2ParcelCount,
  formatMobileV2WallClock,
} from "./mobile-v2-ops-helpers";
import { FxChip, FxLtrText } from "./mobile-v2-primitives";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import type { MobileV2Theme } from "./mobile-v2-themes";

export type MobileV2PickupStatus = "pending" | "completed" | "failed";
export type MobileV2PickupPriority = "normal" | "high";

export interface MobileV2Pickup {
  readonly id: string;
  readonly routeStopId?: string | null;
  readonly routeStopTaskId?: string | null;
  readonly shipmentId?: string | null;
  readonly clientId?: string | null;
  readonly routeRunId?: string | null;
  readonly workflowRunId?: string | null;
  readonly failureReason?: string | null;
  readonly failureNote?: string | null;
  readonly wb: string;
  readonly merchant: string;
  readonly address: string;
  readonly area: string;
  readonly window: string;
  readonly instructions?: string;
  readonly expectedQty: number;
  readonly picked: number;
  readonly status: MobileV2PickupStatus;
  readonly priority: MobileV2PickupPriority;
  readonly sealRequired: boolean;
  readonly latitude?: number | null;
  readonly longitude?: number | null;
  /** Position on the route; null when the pickup is not sequenced. */
  readonly sequence?: number | null;
}

export type MobileV2PickupsTab = "pending" | "done" | "priority";

export interface MobileV2PickupsScreenProps {
  readonly theme: MobileV2Theme;
  readonly pickups: ReadonlyArray<MobileV2Pickup>;
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly tab: MobileV2PickupsTab;
  readonly onTabChange: (tab: MobileV2PickupsTab) => void;
  readonly locale?: string;
  readonly onScanPress?: () => void;
  readonly onOpenPickup: (pickup: MobileV2Pickup) => void;
  readonly onOpenMap?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** "10:00–12:00" as "10:00 AM to 12:00 PM"; any other window text is shown as it came. */
export function formatMobileV2PickupWindow(
  window: string,
  locale?: string,
): string {
  const match =
    /^\s*(\d{1,2}:\d{2})(?::\d{2})?\s*[-–—]\s*(\d{1,2}:\d{2})(?::\d{2})?\s*$/.exec(
      window,
    );
  if (match === null) return window.trim();
  return formatFieldOpsTemplate(
    getStrings(resolveLocaleCode(locale)).pickupsScreen.windowRange,
    {
      from: formatMobileV2WallClock(match[1] ?? "", locale),
      to: formatMobileV2WallClock(match[2] ?? "", locale),
    },
    locale,
  );
}

/**
 * Resolve the primary human-readable pickup reference for card display.
 * Prefers a non-UUID pickup/tracking code (`wb`) whenever `id` is a raw
 * 36-char route-stop UUID, falling back to a short `PU-XXXXXX` prefix if no
 * human-readable code is present.
 */
export function resolveMobileV2PickupDisplayRef(
  pickup: Pick<MobileV2Pickup, "id" | "wb">,
): string {
  const cleanedId = pickup.id.trim().replace(/^pickup:/i, "");
  const nonUuidId = formatMobileV2HeaderCode(cleanedId);
  if (nonUuidId !== "") return nonUuidId;
  const nonUuidWb = formatMobileV2HeaderCode(pickup.wb);
  if (nonUuidWb !== "") return nonUuidWb;
  return formatMobileV2HeaderCode(cleanedId, "PU") || pickup.wb.trim() || cleanedId;
}

function countTone(p: MobileV2Pickup): FxChipTone {
  if (p.status === "completed") return "success";
  if (p.status === "failed") return "danger";
  return p.picked > 0 ? "accent" : "neutral";
}

const PickupCard = React.memo(function PickupCard({
  theme,
  pickup,
  first,
  locale: localeProp,
  onOpen,
}: {
  readonly theme: MobileV2Theme;
  readonly pickup: MobileV2Pickup;
  readonly first: boolean;
  readonly locale?: string;
  readonly onOpen: () => void;
}): React.ReactElement {
  const { locale, strings, num, fill } = useHkLocale(localeProp);
  const copy = strings.pickupsScreen;
  const text = hkText(theme);
  const pct =
    pickup.expectedQty > 0
      ? Math.round((pickup.picked / pickup.expectedQty) * 100)
      : 0;
  const displayRef = resolveMobileV2PickupDisplayRef(pickup);
  const pickupA11y = fill(copy.openPickupA11y, {
    id: displayRef,
    merchant: pickup.merchant,
  });
  const card = (
    <HkCard theme={theme} accent={first} padding={0} style={{ rowGap: 0 }}>
      <View style={{ padding: 14, rowGap: 8 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            justifyContent: "space-between",
            columnGap: 8,
          }}
        >
          <View
            style={{
              flex: 1,
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              columnGap: 8,
              rowGap: 4,
            }}
          >
            <FxLtrText style={text.code}>{displayRef}</FxLtrText>
            {pickup.priority === "high" ? (
              <FxChip theme={theme} tone="warning" icon="flame" dense>
                {copy.priorityBadge}
              </FxChip>
            ) : null}
            {pickup.sealRequired ? (
              <FxChip theme={theme} tone="neutral" icon="shield" dense>
                {copy.sealBadge}
              </FxChip>
            ) : null}
          </View>
          <FxChip theme={theme} tone={countTone(pickup)} dense mono dir="ltr">
            {`${num(pickup.picked)}/${num(pickup.expectedQty)}`}
          </FxChip>
        </View>
        <View style={{ rowGap: 3, alignItems: "flex-start" }}>
          <Text style={text.heading}>{pickup.merchant}</Text>
          <Text style={text.sub}>
            {pickup.address === "" ? pickup.area : pickup.address}
          </Text>
        </View>
        {pickup.status === "pending" && pct > 0 ? (
          <HkBar theme={theme} pct={pct} />
        ) : null}
      </View>
      <View
        style={{
          paddingHorizontal: 14,
          paddingVertical: 10,
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          columnGap: 12,
          rowGap: 4,
          backgroundColor: theme.surfaceAlt,
          borderTopWidth: 1,
          borderTopColor: theme.border,
        }}
      >
        {pickup.window.trim() === "" ? null : (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              columnGap: 6,
            }}
          >
            <FxIcon name="clock" size={14} color={theme.muted} />
            <Text style={{ ...text.title, fontSize: 13 }}>
              {formatMobileV2PickupWindow(pickup.window, locale)}
            </Text>
          </View>
        )}
        {pickup.status === "completed" ? (
          <FxChip theme={theme} tone="success" icon="check" dense>
            {copy.statusPickedUp}
          </FxChip>
        ) : pickup.status === "failed" ? (
          <FxChip theme={theme} tone="danger" icon="alert" dense>
            {copy.statusFailed}
          </FxChip>
        ) : pickup.instructions !== undefined ? (
          <Text style={{ ...text.sub, flexShrink: 1 }}>
            {pickup.instructions}
          </Text>
        ) : null}
      </View>
    </HkCard>
  );
  if (typeof Platform !== "undefined" && Platform?.OS === "web") {
    return (
      <View style={{ position: "relative" }}>
        <View pointerEvents="none">{card}</View>
        <Pressable
          onPress={onOpen}
          accessibilityRole="button"
          accessibilityLabel={pickupA11y}
          style={StyleSheet.absoluteFillObject}
        />
      </View>
    );
  }
  return (
    <Pressable
      onPress={onOpen}
      accessibilityRole="button"
      accessibilityLabel={pickupA11y}
    >
      {card}
    </Pressable>
  );
});

export function MobileV2PickupsScreen(
  props: MobileV2PickupsScreenProps,
): React.ReactElement {
  const { theme } = props;
  const { locale, strings, num, fill, direction } = useHkLocale(props.locale);
  const copy = strings.pickupsScreen;
  const trimmed = props.query.trim().toLowerCase();
  const base = props.pickups.filter((p) =>
    `${p.merchant} ${p.id} ${p.area} ${p.wb} ${p.address}`
      .toLowerCase()
      .includes(trimmed),
  );
  const lists: Readonly<
    Record<MobileV2PickupsTab, ReadonlyArray<MobileV2Pickup>>
  > = {
    pending: base.filter((p) => p.status === "pending"),
    done: base.filter((p) => p.status !== "pending"),
    priority: base.filter((p) => p.priority === "high"),
  };
  const visible = lists[props.tab];
  const collected = props.pickups.reduce((n, p) => n + p.picked, 0);
  const pickupCount = fill(
    selectFieldOpsPluralForm(copy, "pickupCount", locale, lists.done.length),
    { count: num(lists.done.length) },
  );
  const pill = (
    key: MobileV2PickupsTab,
    label: string,
    accessibilityLabel: string,
  ) => {
    const renderedLabel = fill(label, { count: num(lists[key].length) });
    return {
      key,
      label: renderedLabel,
      active: props.tab === key,
      onPress: () => props.onTabChange(key),
      accessibilityLabel: `${renderedLabel} — ${accessibilityLabel}`,
    };
  };

  const listHeader = React.useMemo(
    () => (
      <>
        <HkSearch
          theme={theme}
          value={props.query}
          onChange={props.onQueryChange}
          placeholder={copy.searchPlaceholder}
          accessibilityLabel={copy.searchA11y}
          direction={direction}
          action={
            props.onScanPress === undefined
              ? undefined
              : {
                  label: copy.scanButton,
                  accessibilityLabel: copy.scanWaybillA11y,
                  onPress: props.onScanPress,
                }
          }
        />
        <HkPills
          theme={theme}
          items={[
            pill("pending", copy.tabPending, copy.tabPendingA11y),
            pill("done", copy.tabDone, copy.tabDoneA11y),
            pill("priority", copy.tabPriority, copy.tabPriorityA11y),
            ...(props.onOpenMap === undefined
              ? []
              : [
                  {
                    key: "map",
                    icon: "map" as const,
                    label: copy.mapView,
                    active: false,
                    onPress: props.onOpenMap,
                    accessibilityLabel: `${copy.mapView} — ${copy.mapViewA11y}`,
                  },
                ]),
          ]}
        />
      </>
    ),
    [
      copy,
      direction,
      lists,
      props.locale,
      props.onOpenMap,
      props.onQueryChange,
      props.onScanPress,
      props.onTabChange,
      props.query,
      props.tab,
      fill,
      num,
    ],
  );
  const renderPickup = React.useCallback(
    ({ item, index }: { item: MobileV2Pickup; index: number }) => (
      <PickupCard
        theme={theme}
        pickup={item}
        first={index === 0 && props.tab === "pending"}
        locale={props.locale}
        onOpen={() => props.onOpenPickup(item)}
      />
    ),
    [props.onOpenPickup, props.locale, props.tab, theme],
  );
  const empty = (
    <>
      <HkEmpty
        theme={theme}
        icon={props.tab === "priority" ? "flame" : "check"}
        title={
          props.tab === "done"
            ? copy.emptyDoneTitle
            : props.tab === "priority"
              ? copy.emptyPriorityTitle
              : copy.emptyPendingTitle
        }
        body={
          props.tab === "pending"
            ? fill(copy.emptyPendingSummary, {
                pickups: pickupCount,
                parcels: formatMobileV2ParcelCount(collected, locale),
              })
            : copy.emptyOtherBody
        }
      />
    </>
  );
  return (
    <HkVirtualizedScreen
      theme={theme}
      locale={props.locale}
      style={props.style}
      data={visible}
      renderItem={renderPickup}
      keyExtractor={(item) => item.id}
      ListHeaderComponent={listHeader}
      ListEmptyComponent={empty}
      contentContainerStyle={{ paddingBottom: 24 }}
    />
  );
}
