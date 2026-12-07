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
  Pressable,
  ScrollView,
  Text as NativeText,
  TextInput,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { StatusText } from "./mobile-status-announcement";
import { FxButton, FxChip, FxChipButton, FxRow, FxStatusDot } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import { formatMobileV2CurrencyCompact, formatMobileV2Number, formatMobileV2UnrecordedCod } from "./mobile-v2-ops-helpers";
import { formatFieldOpsTemplate, getStrings, resolveLocaleCode, type FieldOpsStrings } from "./i18n";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2RouteStopStatus =
  | "pending"
  | "current"
  | "done"
  | "failed"
  | "partial"
  | "sla";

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

export interface MobileV2RouteManifestSummary {
  readonly routeLabel: string;
  readonly assignmentLabel: string;
  readonly scanOutLabel: string;
  readonly departureLabel: string;
  readonly readyForDeparture: boolean;
  readonly departed: boolean;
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
  Record<MobileV2RouteStopStatus, { readonly labelKey: keyof TaskViewStrings; readonly tone: FxChipTone }>
> = Object.freeze({
  pending: Object.freeze({ labelKey: "statusPending", tone: "neutral" }),
  // Design canvas ScrRoute: the active stop chip reads "In progress", not "Current".
  current: Object.freeze({ labelKey: "statusCurrent", tone: "accent" }),
  done: Object.freeze({ labelKey: "statusDone", tone: "success" }),
  failed: Object.freeze({ labelKey: "statusFailed", tone: "danger" }),
  partial: Object.freeze({ labelKey: "statusPartial", tone: "warning" }),
  sla: Object.freeze({ labelKey: "statusSla", tone: "warning" }),
});

function StopRow(props: {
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
  const statusMeta = STATUS_META[stop.status];
  const statusDotKind = stop.status === "partial" ? "sla" : stop.status;
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={formatFieldOpsTemplate(
        strings.route.stopA11y,
        { seq: formatMobileV2Number(stop.seq, props.locale), customer: stop.customer },
        props.locale,
      )}
      style={{
        backgroundColor: isCurrent ? t.accentSoft : t.surface,
        paddingHorizontal: 16,
        paddingVertical: compact ? 8 : 14,
        borderStartWidth: 3,
        borderStartColor: isCurrent ? t.accent : "transparent",
      }}
    >
      <FxRow gap={MOBILE_V2_SPACING["2xl"]} align="center">
        <View style={{ width: 32, alignItems: "center" }}>
          <Text
            style={{
              fontSize: compact ? 14 : 18,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
              fontFamily: MOBILE_V2_FONT_MONO,
              color: isDone ? t.muted : t.ink,
              textDecorationLine: isDone ? "line-through" : "none",
              lineHeight: compact ? 14 : 18,
            }}
          >
            {formatMobileV2Number(stop.seq, props.locale, { minimumIntegerDigits: 2 })}
          </Text>
          {!compact ? (
            <View style={{ marginTop: MOBILE_V2_SPACING["4xl"] }}>
              <FxStatusDot theme={t} kind={statusDotKind} />
            </View>
          ) : null}
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <FxRow justify="space-between" align="center">
            <Text
              style={{
                fontSize: compact ? 13 : 14,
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
                fontSize: 11,
                color: t.muted,
                fontFamily: MOBILE_V2_FONT_MONO,
                marginLeft: MOBILE_V2_SPACING.lg,
              }}
            >
              {stop.sla}
            </Text>
          </FxRow>
          {!compact ? (
            <Text
              style={{
                fontSize: 12,
                color: t.muted,
                fontFamily: MOBILE_V2_FONT_SANS,
                marginTop: MOBILE_V2_SPACING.xs,
              }}
              numberOfLines={1}
            >
              {stop.address}
            </Text>
          ) : null}
          {!compact ? (
            <FxRow gap={MOBILE_V2_SPACING.sm} wrap style={{ marginTop: MOBILE_V2_SPACING.md }}>
              <FxChip theme={t} tone={statusMeta.tone} dense>
                {strings.taskViews[statusMeta.labelKey]}
              </FxChip>
              {stop.cod > 0 ? (
                <FxChip theme={t} tone={codCurrency === null ? "warning" : "accent"} icon="cash" dense mono>
                  {codCurrency === null ? formatMobileV2UnrecordedCod(stop.cod, props.locale)
                    : formatMobileV2CurrencyCompact(stop.cod, codCurrency, { grouped: false, locale: props.locale, exact: true })}
                </FxChip>
              ) : null}
              {stop.fragile ? (
                <FxChip theme={t} tone="info" icon="package" dense>
                  {strings.route.fragile}
                </FxChip>
              ) : null}
              {stop.attempts > 1 ? (
                <FxChip theme={t} tone="warning" icon="refresh" dense mono>
                  {strings.route.attempt.replace("{count}", formatMobileV2Number(stop.attempts, props.locale))}
                </FxChip>
              ) : null}
            </FxRow>
          ) : null}
          {stop.cod > 0 && codCurrency === null ? (
            <Text style={{ color: t.ink, fontSize: MOBILE_V2_TYPE_SIZES.body, marginTop: MOBILE_V2_SPACING.sm }}>
              {compact ? formatMobileV2UnrecordedCod(stop.cod, props.locale) + " · " : null}
              {strings.pod.currencyRecovery}
            </Text>
          ) : null}
        </View>
        <FxIcon name="chevron-right" size={18} color={t.muted} />
      </FxRow>
    </Pressable>
  );
}

/** Edge-to-edge stacked stop rows over a 1px border divider — design `StopRows`. */
function StopRows(props: {
  readonly theme: MobileV2Theme;
  readonly stops: ReadonlyArray<MobileV2RouteStop>;
  readonly compact: boolean;
  readonly locale?: string;
  readonly strings: FieldOpsStrings;
  readonly onSelectStop?: (id: string) => void;
}): React.ReactElement {
  return (
    <View style={{ backgroundColor: props.theme.border, rowGap: 1 }}>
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
    </View>
  );
}

function RouteManifestStrip(props: {
  readonly theme: MobileV2Theme;
  readonly summary: MobileV2RouteManifestSummary;
  readonly strings: FieldOpsStrings;
  readonly onConfirmDeparture?: () => void;
  readonly isConfirmingDeparture?: boolean;
}): React.ReactElement {
  const { theme, summary } = props;
  const s = props.strings.route;
  const scanTone: FxChipTone = summary.readyForDeparture ? "success" : "warning";
  const departureTone: FxChipTone = summary.departed
    ? "success"
    : summary.readyForDeparture
      ? "accent"
      : "neutral";
  return (
    <View
      accessibilityLabel={s.manifestA11y
        .replace("{route}", summary.routeLabel)
        .replace("{assignment}", summary.assignmentLabel)
        .replace("{scanOut}", summary.scanOutLabel)
        .replace("{departure}", summary.departureLabel)}
      style={{
        marginTop: MOBILE_V2_SPACING.md,
        padding: MOBILE_V2_SPACING.lg,
        borderWidth: 1,
        borderColor: theme.border,
        borderRadius: 12,
        backgroundColor: theme.surface,
        rowGap: MOBILE_V2_SPACING.md,
      }}
    >
      <FxRow align="center" gap={MOBILE_V2_SPACING.md}>
        <FxIcon name="route" size={16} color={theme.accent} />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: theme.ink,
            fontSize: 12,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
            fontFamily: MOBILE_V2_FONT_SANS,
          }}
        >
          {summary.routeLabel}
        </Text>
      </FxRow>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: MOBILE_V2_SPACING.sm }}>
        <FxChip theme={theme} tone="neutral" icon="shield" dense>
          {summary.assignmentLabel}
        </FxChip>
        <FxChip theme={theme} tone={scanTone} icon="scan" dense>
          {summary.scanOutLabel}
        </FxChip>
        <FxChip
          theme={theme}
          tone={departureTone}
          icon={summary.departed ? "check" : "navigate"}
          dense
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
          disabled={
            props.isConfirmingDeparture === true ||
            summary.departed ||
            !summary.readyForDeparture
          }
          onPress={props.onConfirmDeparture}
          accessibilityLabel={s.confirmDepartureA11y}
          testID="mobile-v2-route-confirm-departure"
        >
          {summary.departed
            ? s.departureConfirmed
            : props.isConfirmingDeparture === true
              ? s.confirmingDeparture
              : summary.readyForDeparture
                ? s.confirmDeparture
                : s.scanOutRequired}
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

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={{ paddingBottom: 120 }}>
        {/* Search + filter chip strip (sticky-style; consumer wraps in sticky if
            needed). The in-body title row (active-view picker + map icon + "X of
            Y · sort" subtitle) is stripped — the gallery / host ScreenShell now
            renders the title via FxAppBar. Note: `activeView.emoji`, the map
            chevron, and the open-map icon used to live in this title row; the
            host can re-surface them via the AppBar `right` prop or by wiring
            `onOpenViews` / `onOpenMap` from outside the screen. */}
        <View
          style={{
            backgroundColor: theme.bg,
            paddingHorizontal: 16,
            paddingTop: 14,
            paddingBottom: 8,
            borderBottomColor: theme.border,
            borderBottomWidth: 1,
          }}
        >
          {/* Search bar — a real editable TextInput bound to searchValue
              (design FxSearchBar flow-network.jsx:16-27). U2 fix: was a
              static Text placeholder that could not be typed into. The
              TextInput's own paddingVertical preserves the prior 9px
              search-bar height so the visual baseline is unchanged. */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              backgroundColor: theme.surfaceAlt,
              borderColor: theme.border,
              borderWidth: 1,
              borderRadius: 12,
              paddingLeft: 12,
              columnGap: MOBILE_V2_SPACING.md,
              overflow: "hidden",
            }}
          >
            <FxIcon name="search" size={16} color={theme.muted} />
            <TextInput
              value={props.searchValue}
              onChangeText={props.onSearchChange}
              placeholder={s.searchPlaceholder}
              placeholderTextColor={theme.muted}
              autoCorrect={false}
              returnKeyType="search"
              clearButtonMode="while-editing"
              accessibilityLabel={s.searchLabel}
              style={{
                flex: 1,
                fontSize: 13,
                paddingVertical: 9,
                color: theme.ink,
                fontFamily: MOBILE_V2_FONT_SANS,
              }}
            />
            {/* Design FxSearchBar (flow-network.jsx:16-25) renders the scan
                affordance as a solid accent-filled pill: theme.accent
                background, accentInk text, borderRadius 8, padded. */}
            <Pressable
              onPress={props.onOpenScan}
              accessibilityRole="button"
              accessibilityLabel={strings.detail.scanParcel}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                columnGap: MOBILE_V2_SPACING.md,
                backgroundColor: theme.accent,
                height: 32,
                borderRadius: 8,
                paddingHorizontal: MOBILE_V2_SPACING.xl,
              }}
            >
              <FxIcon name="scan" size={14} color={theme.accentInk} stroke={2.4} />
              <Text
                style={{
                  fontSize: 11.5,
                  color: theme.accentInk,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {strings.detail.scanParcel}
              </Text>
            </Pressable>
          </View>

          {props.manifestSummary ? (
            <RouteManifestStrip
              theme={theme}
              summary={props.manifestSummary}
              strings={strings}
              onConfirmDeparture={props.onConfirmDeparture}
              isConfirmingDeparture={props.isConfirmingDeparture}
            />
          ) : null}

          {/* Filter / Group / Sort / Density chip strip */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{
              columnGap: MOBILE_V2_SPACING.md,
              paddingVertical: MOBILE_V2_SPACING.sm,
            }}
            style={{ marginTop: MOBILE_V2_SPACING.sm }}
          >
            <FxChipButton
              theme={theme}
              icon="filter"
              label={filterCount > 0 ? s.filtersCount.replace("{count}", formatMobileV2Number(filterCount, props.locale)) : strings.tasksScreen.filters}
              active={filterCount > 0}
              onPress={props.onOpenFilters}
              accessibilityLabel={s.openFilters}
            />
            <FxChipButton
              theme={theme}
              icon="list"
              label={s.groupChip.replace("{label}", props.groupLabel)}
              onPress={props.onOpenGroup}
              accessibilityLabel={s.groupBy}
            />
            <FxChipButton
              theme={theme}
              icon="chevron-down"
              label={strings.tasksScreen.sortChip.replace("{label}", props.sortLabel)}
              onPress={props.onOpenSort}
              accessibilityLabel={s.sortBy}
            />
            <FxChipButton
              theme={theme}
              icon={compact ? "plus" : "minus"}
              label={compact ? s.densityCompact : s.densityComfy}
              onPress={props.onToggleDensity}
              accessibilityLabel={compact ? s.densityCurrentCompact : s.densityCurrentComfy}
            />
            {dirty ? (
              <FxChipButton
                theme={theme}
                icon="star"
                label={s.saveView}
                tone="accent"
                onPress={props.onSaveView}
                accessibilityLabel={s.saveViewA11y}
              />
            ) : null}
          </ScrollView>
        </View>

        {/* Empty state OR stacked stop rows */}
        {rows.length === 0 ? (
          <View style={{ paddingHorizontal: 24, paddingVertical: 48, alignItems: "center" }}>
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
                fontSize: 12,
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
        ) : groups !== undefined && groups.length > 0 ? (
          // Grouped sections — design flow-route.jsx:54-65: per-group
          // uppercase label + count chip + chevron, then the group's
          // stop rows. Mirrors the working Tasks precomputedGroups path.
          <View>
            {groups.map((group) => (
              <View key={group.key}>
                <FxRow
                  justify="space-between"
                  align="center"
                  style={{
                    paddingTop: 14,
                    paddingBottom: MOBILE_V2_SPACING.md,
                    paddingHorizontal: 16,
                  }}
                >
                  <FxRow gap={MOBILE_V2_SPACING.md} align="center">
                    <Text
                      style={{
                        fontSize: 10,
                        color: theme.muted,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        letterSpacing: 0.8,
                        textTransform: "uppercase",
                        fontFamily: MOBILE_V2_FONT_SANS,
                      }}
                    >
                      {group.label}
                    </Text>
                    <FxChip theme={theme} dense mono>
                      {formatMobileV2Number(group.rows.length, props.locale)}
                    </FxChip>
                  </FxRow>
                  <FxIcon name="chevron-down" size={16} color={theme.muted} />
                </FxRow>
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
        ) : (
          <StopRows
            theme={theme}
            stops={rows}
            compact={compact}
            locale={props.locale}
            strings={strings}
            onSelectStop={props.onSelectStop}
          />
        )}
      </ScrollView>
    </View>
  );
}
