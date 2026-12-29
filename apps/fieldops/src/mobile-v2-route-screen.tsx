// Mobile V2 Route screen — pixel-faithful port of design source
// flow-route.jsx ScrRoute. Driver's stop list with saved views (built-in
// + custom), filter/group/sort chip strip, density toggle, and stacked
// stop rows with status pill, COD chip, fragile chip, attempts chip.
//
// Views, filters, sorts and groups are pre-resolved by the caller and
// supplied as props so the screen stays render-pure. The "save view"
// affordance is presented only when `dirty` is true.

import * as React from "react";
import {
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text as NativeText,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { StatusText } from "./mobile-status-announcement";
import {
  FxButton,
  FxChip,
  FxChipButton,
  FxGroupHead,
  FxListCard,
  FxRow,
  FxSearchBar,
} from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import {
  formatMobileV2CurrencyCompact,
  formatMobileV2Number,
  formatMobileV2UnrecordedCod,
} from "./mobile-v2-ops-helpers";
import {
  formatFieldOpsTemplate,
  getStrings,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2RouteStopStatus =
  "pending" | "current" | "done" | "failed" | "partial" | "sla";

export type MobileV2RouteDensity = "compact" | "comfy";

export interface MobileV2RouteStop {
  readonly id: string;
  readonly seq: number;
  readonly customer: string;
  readonly address: string;
  readonly sla: string;
  readonly etaTimestamp?: number | null;
  readonly etaLocalHour?: number | null;
  readonly status: MobileV2RouteStopStatus;
  readonly cod: number;
  /** The server-resolved stop currency. Null means unrecorded. */
  readonly codCurrency?: string | null;
  readonly fragile: boolean;
  readonly attempts: number;
  readonly latitude?: number | null;
  readonly longitude?: number | null;
  readonly accuracyM?: number | null;
  readonly shortAddress?: string | null;
  readonly geocodingStatus?: string | null;
  readonly geocodingAccuracy?: string | null;
  readonly geocodingProvider?: string | null;
  readonly geocodingMatch?: string | null;
}

/** A route assignment the driver can still answer, or has declined. */
export interface MobileV2RouteAssignmentAnswer {
  readonly routeRunId: string;
  readonly status: "assigned" | "acknowledged" | "refused";
}

export interface MobileV2RouteManifestSummary {
  readonly routeLabel: string;
  readonly assignmentLabel: string;
  readonly scanOutLabel: string;
  readonly departureLabel: string;
  readonly readyForDeparture: boolean;
  readonly departed: boolean;
  /** Absent once accepted, departed or finished, or when no driver holds the assignment. */
  readonly assignmentAnswer?: MobileV2RouteAssignmentAnswer;
}

export interface MobileV2RouteSavedView {
  readonly id: string;
  readonly name: string;
  readonly emoji: string;
  readonly builtin: boolean;
}

/** A route stop group section — uppercase label + count, mirrors design flow-route.jsx group headers. */
export interface MobileV2RouteScreenGroup {
  readonly key: string;
  readonly label: string;
  readonly rows: ReadonlyArray<MobileV2RouteStop>;
}

export interface MobileV2RouteScreenProps {
  readonly theme: MobileV2Theme;
  readonly activeView: MobileV2RouteSavedView;
  readonly views: ReadonlyArray<MobileV2RouteSavedView>;
  /**
   * Flat stop list — rendered when `groups` is omitted (no grouping
   * active). When the host supplies `groups` the screen renders per-group
   * sections instead (design flow-route.jsx:54-65).
   */
  readonly rows: ReadonlyArray<MobileV2RouteStop>;
  /**
   * Optional pre-computed group sections. When present (the active
   * saved-view's group key is not "none"), the screen renders an
   * uppercase section header + count chip + chevron per group, then the
   * group's stop rows — mirroring the working Tasks `precomputedGroups`
   * pattern. `rows` is still used for the empty-state check.
   */
  readonly groups?: ReadonlyArray<MobileV2RouteScreenGroup>;
  readonly totalStops: number;
  readonly searchValue: string;
  readonly density: MobileV2RouteDensity;
  readonly sortLabel: string;
  readonly groupLabel: string;
  readonly filterCount: number;
  readonly dirty: boolean;
  readonly manifestSummary?: MobileV2RouteManifestSummary | null;
  readonly onSearchChange?: (next: string) => void;
  readonly onOpenViews?: () => void;
  readonly onOpenFilters?: () => void;
  readonly onOpenGroup?: () => void;
  readonly onOpenSort?: () => void;
  readonly onToggleDensity?: () => void;
  readonly onSaveView?: () => void;
  readonly onOpenMap?: () => void;
  readonly onOpenScan?: () => void;
  readonly onConfirmDeparture?: () => void;
  readonly isConfirmingDeparture?: boolean;
  readonly onSelectStop?: (id: string) => void;
  readonly onClearFilters?: () => void;
  /** Display locale; defaults to English. */
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

type TaskViewStrings = FieldOpsStrings["taskViews"];

// The status chip reuses the route status labels the group headers use.
const STATUS_META: Readonly<
  Record<
    MobileV2RouteStopStatus,
    {
      readonly labelKey: keyof TaskViewStrings;
      readonly tone: FxChipTone;
      readonly icon?: MobileV2IconName;
    }
  >
> = Object.freeze({
  pending: Object.freeze({ labelKey: "statusPending", tone: "neutral" }),
  // Design canvas ScrRoute: the active stop chip reads "In progress", not "Current".
  current: Object.freeze({ labelKey: "statusCurrent", tone: "info" }),
  done: Object.freeze({
    labelKey: "statusDone",
    tone: "success",
    icon: "check",
  }),
  failed: Object.freeze({
    labelKey: "statusFailed",
    tone: "danger",
    icon: "x",
  }),
  partial: Object.freeze({ labelKey: "statusPartial", tone: "warning" }),
  sla: Object.freeze({ labelKey: "statusSla", tone: "danger", icon: "alert" }),
});

const StopRow = React.memo(function StopRow(props: {
  readonly theme: MobileV2Theme;
  readonly stop: MobileV2RouteStop;
  readonly compact: boolean;
  readonly locale?: string;
  readonly strings: FieldOpsStrings;
  readonly onPress?: () => void;
}): React.ReactElement {
  const { theme: t, stop, compact, strings } = props;
  const codCurrency = stop.codCurrency ?? null;
  const isCurrent = stop.status === "current";
  const isDone = stop.status === "done";
  const isLate = stop.status === "sla" || stop.status === "failed";
  const statusMeta = STATUS_META[stop.status];
  const stopA11y = formatFieldOpsTemplate(
    strings.route.stopA11y,
    {
      seq: formatMobileV2Number(stop.seq, props.locale),
      customer: stop.customer,
    },
    props.locale,
  );
  const rowStyle: ViewStyle = {
    minHeight: compact ? 48 : 56,
    backgroundColor: isCurrent ? t.accentSoft : undefined,
    paddingStart: 11,
    paddingEnd: MOBILE_V2_SPACING["3xl"],
    paddingVertical: compact
      ? MOBILE_V2_SPACING.lg
      : MOBILE_V2_SPACING["2xl"],
    borderStartWidth: 3,
    borderStartColor: isCurrent
      ? t.accent
      : isLate
        ? t.danger
        : "transparent",
    justifyContent: "center",
  };
  const rowContent = (
    <FxRow gap={MOBILE_V2_SPACING["2xl"]} align="center">
      <Text
        style={{
          minWidth: 22,
          textAlign: "center",
          fontSize: compact ? 15 : 17,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
          fontFamily: MOBILE_V2_FONT_MONO,
          color: isDone ? t.mutedSoft : t.ink,
        }}
      >
        {formatMobileV2Number(stop.seq, props.locale, {
          minimumIntegerDigits: 2,
        })}
      </Text>
      <View style={{ flex: 1, minWidth: 0, rowGap: 3 }}>
        <FxRow gap={MOBILE_V2_SPACING.lg} align="center">
          <Text
            style={{
              fontSize: 15,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
              color: t.ink,
              fontFamily: MOBILE_V2_FONT_SANS,
              flex: 1,
              minWidth: 0,
            }}
            numberOfLines={1}
          >
            {stop.customer}
          </Text>
          <Text
            style={{
              fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
              color: t.ink,
              fontFamily: MOBILE_V2_FONT_MONO,
            }}
          >
            {stop.sla}
          </Text>
        </FxRow>
        {!compact ? (
          <Text
            style={{
              fontSize: MOBILE_V2_TYPE_SIZES.body,
              color: t.muted,
              fontFamily: MOBILE_V2_FONT_SANS,
            }}
            numberOfLines={1}
          >
            {stop.address}
          </Text>
        ) : null}
        {!compact ? (
          <FxRow
            gap={MOBILE_V2_SPACING.md}
            wrap
            style={{ marginTop: MOBILE_V2_SPACING.xs }}
          >
            {/* A stop still to do is the plain case, so it carries no status chip. */}
            {stop.status !== "pending" ? (
              <FxChip theme={t} tone={statusMeta.tone} icon={statusMeta.icon}>
                {strings.taskViews[statusMeta.labelKey]}
              </FxChip>
            ) : null}
            {stop.cod > 0 ? (
              <FxChip
                theme={t}
                tone={
                  isDone
                    ? "neutral"
                    : codCurrency === null
                      ? "warning"
                      : "accent"
                }
                icon="cash"
                mono
              >
                {codCurrency === null
                  ? formatMobileV2UnrecordedCod(stop.cod, props.locale)
                  : formatMobileV2CurrencyCompact(stop.cod, codCurrency, {
                      grouped: false,
                      locale: props.locale,
                      exact: true,
                    })}
              </FxChip>
            ) : null}
            {stop.fragile ? (
              <FxChip theme={t} icon="package">
                {strings.route.fragile}
              </FxChip>
            ) : null}
            {stop.attempts > 1 ? (
              <FxChip theme={t}>
                {strings.route.attempt.replace(
                  "{count}",
                  formatMobileV2Number(stop.attempts, props.locale),
                )}
              </FxChip>
            ) : null}
          </FxRow>
        ) : null}
        {stop.cod > 0 && codCurrency === null ? (
          <Text
            style={{
              color: t.ink,
              fontSize: MOBILE_V2_TYPE_SIZES.body,
              marginTop: MOBILE_V2_SPACING.sm,
            }}
          >
            {compact
              ? formatMobileV2UnrecordedCod(stop.cod, props.locale) + " · "
              : null}
            {strings.pod.currencyRecovery}
          </Text>
        ) : null}
      </View>
      <FxIcon name="chevron-right" size={16} color={t.muted} />
    </FxRow>
  );
  if (typeof Platform !== "undefined" && Platform?.OS === "web") {
    return (
      <View style={[rowStyle, { position: "relative" }]}>
        <View pointerEvents={props.onPress !== undefined ? "none" : "auto"}>{rowContent}</View>
        {props.onPress !== undefined ? (
          <Pressable
            onPress={props.onPress}
            accessibilityRole="button"
            accessibilityLabel={stopA11y}
            style={StyleSheet.absoluteFillObject}
          />
        ) : null}
      </View>
    );
  }
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={stopA11y}
      style={rowStyle}
    >
      {rowContent}
    </Pressable>
  );
});

/** One card of stop rows. */
function StopRows(props: {
  readonly theme: MobileV2Theme;
  readonly stops: ReadonlyArray<MobileV2RouteStop>;
  readonly compact: boolean;
  readonly locale?: string;
  readonly strings: FieldOpsStrings;
  readonly onSelectStop?: (id: string) => void;
}): React.ReactElement {
  return (
    <FxListCard theme={props.theme}>
      {props.stops.map((s) => (
        <StopRow
          key={s.id}
          theme={props.theme}
          stop={s}
          compact={props.compact}
          locale={props.locale}
          strings={props.strings}
          onPress={() => props.onSelectStop?.(s.id)}
        />
      ))}
    </FxListCard>
  );
}

function RouteManifestStrip(props: {
  readonly theme: MobileV2Theme;
  readonly summary: MobileV2RouteManifestSummary;
  readonly strings: FieldOpsStrings;
  readonly locale: string;
  readonly onConfirmDeparture?: () => void;
  readonly isConfirmingDeparture?: boolean;
}): React.ReactElement {
  const { theme, summary, locale } = props;
  const s = props.strings.route;
  const scanTone: FxChipTone = summary.readyForDeparture
    ? "success"
    : "warning";
  const departureTone: FxChipTone = summary.departed
    ? "success"
    : summary.readyForDeparture
      ? "accent"
      : "neutral";
  const departureLabel = summary.departed
    ? s.departureConfirmed
    : props.isConfirmingDeparture === true
      ? s.confirmingDeparture
      : summary.readyForDeparture
        ? s.confirmDeparture
        : s.scanOutRequired;
  const departureAccessibilityLabel = formatFieldOpsTemplate(
    s.confirmDepartureStatusA11y,
    { action: s.confirmDepartureA11y, status: departureLabel },
    locale,
  );
  return (
    <View
      accessibilityLabel={s.manifestA11y
        .replace("{route}", summary.routeLabel)
        .replace("{assignment}", summary.assignmentLabel)
        .replace("{scanOut}", summary.scanOutLabel)
        .replace("{departure}", summary.departureLabel)}
      style={{
        padding: MOBILE_V2_SPACING["3xl"],
        borderWidth: 1,
        borderColor: theme.borderStrong,
        borderRadius: MOBILE_V2_RADII.card,
        backgroundColor: theme.surface,
        rowGap: MOBILE_V2_SPACING.xl,
      }}
    >
      <FxRow align="center" gap={MOBILE_V2_SPACING.md}>
        <FxIcon name="route" size={16} color={theme.accent} />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: theme.ink,
            fontSize: 15,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            fontFamily: MOBILE_V2_FONT_SANS,
          }}
        >
          {summary.routeLabel}
        </Text>
      </FxRow>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: MOBILE_V2_SPACING.sm,
        }}
      >
        <FxChip theme={theme} tone="neutral" icon="shield">
          {summary.assignmentLabel}
        </FxChip>
        <FxChip theme={theme} tone={scanTone} icon="scan">
          {summary.scanOutLabel}
        </FxChip>
        <FxChip
          theme={theme}
          tone={departureTone}
          icon={summary.departed ? "check" : "navigate"}
        >
          {summary.departureLabel}
        </FxChip>
      </View>
      {props.onConfirmDeparture ? (
        <FxButton
          theme={theme}
          variant={summary.departed ? "soft" : "primary"}
          size="sm"
          icon={summary.departed ? "check" : "navigate"}
          full
          accessibilityLabel={departureAccessibilityLabel}
          disabled={
            props.isConfirmingDeparture === true ||
            summary.departed ||
            !summary.readyForDeparture
          }
          onPress={props.onConfirmDeparture}
          testID="mobile-v2-route-confirm-departure"
        >
          {departureLabel}
        </FxButton>
      ) : null}
    </View>
  );
}

export function MobileV2RouteScreen(
  props: MobileV2RouteScreenProps,
): React.ReactElement {
  const { theme, rows, groups, density, filterCount, dirty } = props;
  const compact = density === "compact";
  const locale = resolveLocaleCode(props.locale);
  const strings = getStrings(locale);
  const s = strings.route;

  const listHeader = (
    <View style={{ rowGap: MOBILE_V2_SPACING["2xl"] }}>
      <FxSearchBar
        theme={theme}
        value={props.searchValue}
        onChangeText={props.onSearchChange}
        placeholder={s.searchPlaceholder}
        accessibilityLabel={s.searchLabel}
        scanLabel={strings.tasksScreen.scan}
        scanAccessibilityLabel={strings.detail.scanParcel}
        onScan={props.onOpenScan}
      />
      {props.manifestSummary ? (
        <RouteManifestStrip
          theme={theme}
          summary={props.manifestSummary}
          strings={strings}
          locale={locale}
          onConfirmDeparture={props.onConfirmDeparture}
          isConfirmingDeparture={props.isConfirmingDeparture}
        />
      ) : null}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{
          columnGap: MOBILE_V2_SPACING.lg,
          paddingHorizontal: MOBILE_V2_SPACING["4xl"],
        }}
        style={{ marginHorizontal: -MOBILE_V2_SPACING["4xl"], flexGrow: 0 }}
      >
        {(() => {
          const filterLabel =
            filterCount > 0
              ? s.filtersCount.replace(
                  "{count}",
                  formatMobileV2Number(filterCount, props.locale),
                )
              : strings.tasksScreen.filters;
          return (
            <>
              <FxChipButton
                theme={theme}
                icon="sliders"
                label={filterLabel}
                active={filterCount > 0}
                onPress={props.onOpenFilters}
                accessibilityLabel={`${filterLabel} — ${s.openFilters}`}
              />
              <FxChipButton
                theme={theme}
                icon="layers"
                label={props.groupLabel}
                onPress={props.onOpenGroup}
                accessibilityLabel={`${props.groupLabel} — ${s.groupBy}`}
              />
              <FxChipButton
                theme={theme}
                icon="chevron-down"
                label={props.sortLabel}
                onPress={props.onOpenSort}
                accessibilityLabel={`${props.sortLabel} — ${s.sortBy}`}
              />
              <FxChipButton
                theme={theme}
                icon={compact ? "plus" : "minus"}
                label={compact ? s.densityCompact : s.densityComfy}
                onPress={props.onToggleDensity}
                accessibilityLabel={
                  compact ? s.densityCurrentCompact : s.densityCurrentComfy
                }
              />
              {dirty ? (
                <FxChipButton
                  theme={theme}
                  icon="star"
                  label={s.saveView}
                  tone="accent"
                  onPress={props.onSaveView}
                  accessibilityLabel={`${s.saveView} — ${s.saveViewA11y}`}
                />
              ) : null}
            </>
          );
        })()}
      </ScrollView>
    </View>
  );
  const renderStop = React.useCallback(
    ({ item }: { item: MobileV2RouteStop }) => (
      <StopRow
        theme={theme}
        stop={item}
        compact={compact}
        locale={props.locale}
        strings={strings}
        onPress={
          props.onSelectStop === undefined
            ? undefined
            : () => props.onSelectStop?.(item.id)
        }
      />
    ),
    [compact, props.locale, props.onSelectStop, strings, theme],
  );
  const emptyState = (
    <View
      style={{
        paddingHorizontal: 24,
        paddingVertical: 48,
        alignItems: "center",
      }}
    >
      <View
        style={{
          width: 56,
          height: 56,
          borderRadius: 14,
          backgroundColor: theme.surfaceAlt,
          alignItems: "center",
          justifyContent: "center",
          marginBottom: MOBILE_V2_SPACING.xl,
        }}
      >
        <FxIcon name="search" size={26} color={theme.muted} />
      </View>
      <StatusText
        politeness="polite"
        style={{
          fontSize: 15,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
          color: theme.ink,
          fontFamily: MOBILE_V2_FONT_SANS,
        }}
      >
        {s.noMatchTitle}
      </StatusText>
      <Text
        style={{
          fontSize: MOBILE_V2_TYPE_SIZES.body,
          color: theme.muted,
          fontFamily: MOBILE_V2_FONT_SANS,
          textAlign: "center",
          marginTop: MOBILE_V2_SPACING.sm,
        }}
      >
        {strings.tasksScreen.noMatchBody}
      </Text>
      <FxButton
        theme={theme}
        variant="soft"
        size="sm"
        icon="x"
        onPress={props.onClearFilters}
        accessibilityLabel={strings.tasksScreen.clearFilters}
        style={{ marginTop: MOBILE_V2_SPACING["3xl"] }}
      >
        {strings.tasksScreen.clearFilters}
      </FxButton>
    </View>
  );

  if (groups !== undefined && groups.length > 0) {
    return (
      <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
        <ScrollView
          contentContainerStyle={{
            padding: MOBILE_V2_SPACING["4xl"],
            rowGap: MOBILE_V2_SPACING["2xl"],
          }}
        >
          {listHeader}
          <View style={{ rowGap: MOBILE_V2_SPACING["4xl"] }}>
            {groups.map((group) => (
              <View key={group.key} style={{ rowGap: MOBILE_V2_SPACING.lg }}>
                <FxGroupHead
                  theme={theme}
                  label={group.label}
                  count={formatMobileV2Number(group.rows.length, props.locale)}
                />
                <StopRows
                  theme={theme}
                  stops={group.rows}
                  compact={compact}
                  locale={props.locale}
                  strings={strings}
                  onSelectStop={props.onSelectStop}
                />
              </View>
            ))}
          </View>
        </ScrollView>
      </View>
    );
  }
  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <FlatList
        data={rows}
        renderItem={renderStop}
        keyExtractor={(item) => item.id}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={emptyState}
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
          paddingTop: MOBILE_V2_SPACING["3xl"],
          paddingBottom: MOBILE_V2_SPACING["6xl"],
          rowGap: MOBILE_V2_SPACING["2xl"],
        }}
        initialNumToRender={12}
        maxToRenderPerBatch={12}
        windowSize={9}
        removeClippedSubviews
      />
    </View>
  );
}
