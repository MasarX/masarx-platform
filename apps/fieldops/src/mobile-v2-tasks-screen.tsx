// Mobile V2 Tasks unified home — pure list/group renderer over the typed
// task envelope. Connects to public.resolve_fieldops_tasks_v1 in production
// (via @tanstack/react-query) but accepts pre-loaded tasks via props for
// preview / Storybook / offline cache replay.
//
// AGENTS.md Mobile Field Ops Policy Contract: "/mobile/tasks is the post-
// login default for every role. Tasks is a server-aggregated view from
// resolve_fieldops_tasks_v1(active_role, ctx) with optimistic outbox
// overlay on the client. Offline mode reads from the same shape via
// cached react-query data."

import * as React from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  Text as NativeText,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { MobileV2FxMap } from "./mobile-v2-fx-map";
import {
  FxButton,
  FxCard,
  FxChip,
  FxChipButton,
  FxCol,
  FxGroupHead,
  FxIconTile,
  FxListCard,
  FxRow,
  FxSearchBar,
} from "./mobile-v2-primitives";
import {
  type FxChipTone,
} from "./mobile-v2-primitives-styles";
import {
  computeMobileV2TaskKpiCounts,
  deriveMobileV2TaskMetaLabel,
  deriveMobileV2TaskRowText,
  filterMobileV2TasksByQuery,
  joinMobileV2TaskSecondLine,
  groupMobileV2TasksByUrgency,
  isMobileV2TaskHighPriority,
  sortMobileV2TasksBy,
  type MobileV2Task,
  type MobileV2TaskSortMode,
  type MobileV2TaskTone,
  type MobileV2TaskUrgency,
} from "./mobile-v2-tasks-types";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";
import { getStrings, resolveLocaleCode, type FieldOpsStrings } from "./i18n";
import { formatMobileV2ListCount } from "./mobile-v2-tasks-views";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { mapMobileV2TaskToRouteStop } from "./mobile-v2-rpc-hooks";

const Text = createFieldOpsText(NativeText);
const WEB_TEXT_BREAK =
  typeof Platform !== "undefined" && Platform?.OS === "web"
    ? React.createElement("br", { "aria-hidden": true, style: { display: "none" } })
    : null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toneToChipTone(tone: MobileV2TaskTone): FxChipTone {
  switch (tone) {
    case "danger":
      return "danger";
    case "warning":
      return "warning";
    case "accent":
      return "accent";
    case "success":
      return "success";
    case "info":
      return "info";
    case "neutral":
    default:
      return "neutral";
  }
}

/**
 * Urgency-bucket presentation metadata — leading glyph + chip tone for a
 * grouped Tasks section header. Mirrors the design ScrTasks `URGENCY_META`
 * (flow-tasks.jsx:300-304): `now → alert/danger`, `today → clock/warning`,
 * `later → check/neutral`. Keyed strictly by the three urgency buckets;
 * any non-urgency group key (e.g. the synthetic single "All" group) has
 * no entry, so the header renders without an urgency glyph — consistent
 * with the design conditionally rendering `{URGENCY_META[k] && …}`.
 */
const TASK_URGENCY_META: Readonly<
  Record<string, { readonly icon: MobileV2IconName; readonly tone: FxChipTone }>
> = Object.freeze({
  now: { icon: "flame", tone: "danger" },
  today: { icon: "clock", tone: "warning" },
  later: { icon: "check", tone: "neutral" },
});

// `computeMobileV2TaskKpiCounts` is re-exported from this file as a convenience
// for screen code; the pure implementation lives in mobile-v2-tasks-types.ts so
// Jest unit tests can import it without pulling in JSX.
export { computeMobileV2TaskKpiCounts, type MobileV2TaskKpiCounts } from "./mobile-v2-tasks-types";

const TYPE_ICON: Readonly<Record<string, MobileV2IconName>> = Object.freeze({
  delivery: "package",
  pickup: "box",
  load: "box",
  transfer: "truck",
  rto: "package",
  sortation: "split",
  trip: "truck",
  route_review: "shield",
  sync: "upload",
  default: "navigate",
} as const);

function resolveTypeIcon(type: string): MobileV2IconName {
  return TYPE_ICON[type] ?? TYPE_ICON.default ?? "navigate";
}

// ---------------------------------------------------------------------------
// MobileV2TaskRow
// ---------------------------------------------------------------------------

interface TaskRowProps {
  readonly locale: string;
  readonly timeZone: string | null;
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly task: MobileV2Task;
  readonly onPress: (task: MobileV2Task) => void;
}

// [tile: stop number or type icon] [title / code / second line / chips]
// [start time] [chevron]. A planned range is too wide to sit beside the title,
// so it leads the second line instead (#2321).
// Memoized: the shell redraws often and a full route is a long list.
const TaskRow = React.memo(function TaskRow({ theme, strings, task, locale, timeZone, onPress }: TaskRowProps): React.ReactElement {
  const highPriority = isMobileV2TaskHighPriority(task);
  const metaLabel = deriveMobileV2TaskMetaLabel(task, locale);
  const rowText = deriveMobileV2TaskRowText(task, locale, timeZone);
  const startTime = taskStartTime(rowText.window);
  const secondLine = joinMobileV2TaskSecondLine(startTime === null ? rowText : { ...rowText, window: null });
  const urgent = task.urgency === "now" && task.tone === "danger";
  const current = task.meta.route_stop_status === "in_progress";
  const seq = Number(task.meta.sequence_order ?? 0);
  const seqText = Number.isFinite(seq) && seq > 0 ? formatMobileV2Number(Math.round(seq), locale) : null;

  const isWeb = typeof Platform !== "undefined" && Platform?.OS === "web";
  return (
    <Pressable
      onPress={() => onPress(task)}
      accessibilityRole="button"
      accessibilityLabel={
        isWeb
          ? undefined
          : [
              seqText,
              rowText.title,
              rowText.code,
              secondLine,
              highPriority ? strings.taskControls.priority : null,
              metaLabel,
              startTime,
              strings.taskViews[task.urgency],
            ].filter(Boolean).join(" · ")
      }
      style={{
        minHeight: 56,
        paddingVertical: MOBILE_V2_SPACING["2xl"],
        paddingStart: 11,
        paddingEnd: MOBILE_V2_SPACING["3xl"],
        borderStartWidth: 3,
        borderStartColor: current ? theme.accent : urgent ? theme.danger : "transparent",
        flexDirection: "row",
        alignItems: "center",
        columnGap: MOBILE_V2_SPACING["2xl"],
      }}
      testID="mobile-v2-task-row"
    >
      <TaskTile theme={theme} task={task} locale={locale} />
      {WEB_TEXT_BREAK}

      {/* The title and the tracking code stack at every width: side by side,
          the code's natural width left a phone one title character (#1106). */}
      <View style={{ flex: 1, minWidth: 0, rowGap: 3 }}>
        <Text
          style={{
            color: theme.ink,
            fontSize: 15,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            fontFamily: MOBILE_V2_FONT_SANS,
          }}
          numberOfLines={2}
          testID="mobile-v2-task-title"
        >
          {rowText.title}
        </Text>
        {WEB_TEXT_BREAK}
        {rowText.code !== null ? (
          <>
            <Text
              style={{
                color: theme.muted,
                fontSize: MOBILE_V2_TYPE_SIZES.chip,
                fontFamily: MOBILE_V2_FONT_MONO,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
                // Codes read left to right in both locales; the box hugs the code at the stack's start edge.
                writingDirection: "ltr",
                alignSelf: "flex-start",
              }}
              testID="mobile-v2-task-tracking-code"
            >
              {rowText.code}
            </Text>
            {WEB_TEXT_BREAK}
          </>
        ) : null}
        {secondLine !== null ? (
          <>
            <Text
              style={{ color: theme.muted, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS }}
              numberOfLines={2}
              testID="mobile-v2-task-sub"
            >
              {secondLine}
            </Text>
            {WEB_TEXT_BREAK}
          </>
        ) : null}
        {highPriority || metaLabel !== null ? (
          <FxRow gap={MOBILE_V2_SPACING.md} wrap style={{ marginTop: MOBILE_V2_SPACING.xs }}>
            {highPriority ? (
              <>
                <FxChip theme={theme} tone="danger" icon="alert">
                  {strings.taskControls.priority}
                </FxChip>
                {WEB_TEXT_BREAK}
              </>
            ) : null}
            {metaLabel !== null ? (
              <>
                <FxChip theme={theme} tone={toneToChipTone(task.tone)}>
                  {metaLabel}
                </FxChip>
                {WEB_TEXT_BREAK}
              </>
            ) : null}
          </FxRow>
        ) : null}
      </View>

      {startTime !== null ? (
        <Text
          style={{
            alignSelf: "flex-start",
            color: theme.ink,
            fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
            fontFamily: MOBILE_V2_FONT_MONO,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
          }}
          testID="mobile-v2-task-time"
        >
          {startTime}
        </Text>
      ) : null}
      <FxIcon name="chevron-right" size={16} color={theme.muted} />
    </Pressable>
  );
});

/** The window when it is one time rather than a range. */
function taskStartTime(window: string | null): string | null {
  return window !== null && !/[–—-]/.test(window) ? window : null;
}

function TaskTile({ theme, task, locale }: { readonly theme: MobileV2Theme; readonly task: MobileV2Task; readonly locale: string }): React.ReactElement {
  const seq = Number(task.meta.sequence_order ?? 0);
  // An untoned task keeps the accent tile, as before.
  const tone = task.tone === "neutral" ? "accent" : toneToChipTone(task.tone);
  return Number.isFinite(seq) && seq > 0
    ? <FxIconTile theme={theme} tone={tone} text={formatMobileV2Number(Math.round(seq), locale)} />
    : <FxIconTile theme={theme} tone={tone} icon={resolveTypeIcon(task.type)} />;
}

// ---------------------------------------------------------------------------
// MobileV2TasksScreen
// ---------------------------------------------------------------------------

export type MobileV2TasksDataState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string; readonly onRetry?: () => void }
  | { readonly kind: "ready"; readonly tasks: ReadonlyArray<MobileV2Task> };

/** Tasks view mode — mirrors design ScrTasks segmented control (list / board / map). */
export type MobileV2TasksViewMode = "list" | "board" | "map";

export interface MobileV2TasksScreenProps {
  readonly theme: MobileV2Theme;
  readonly state: MobileV2TasksDataState;
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly onScanPress?: () => void;
  readonly onTaskPress: (task: MobileV2Task) => void;
  readonly onFilterPress?: () => void;
  readonly onSortPress?: () => void;
  readonly onGroupPress?: () => void;
  /** Active sort mode (defaults to "smart"). */
  readonly sortMode?: import("./mobile-v2-tasks-types").MobileV2TaskSortMode;
  /** When false, render a flat sorted list with no urgency groupings. */
  readonly grouped?: boolean;
  /**
   * Optional chip-label overrides. When the host drives the
   * filters/group/sort sheets (design ScrTasks) it owns the live
   * label + active state; the screen falls back to its `sortMode` /
   * `grouped` props when these are omitted (gallery / Storybook).
   */
  readonly filterLabel?: string;
  readonly filterActive?: boolean;
  readonly groupLabel?: string;
  readonly sortLabel?: string;
  /** Active view mode (defaults to "list"). The list / board / map view
   * bodies all render real content; the host wires `onViewModeChange`. */
  readonly viewMode?: MobileV2TasksViewMode;
  readonly onViewModeChange?: (next: MobileV2TasksViewMode) => void;
  /**
   * Optional host-computed task groups — when provided the screen renders
   * these directly instead of running its own query-filter / sort / group.
   * The host (`PreviewBody`) uses this to drive the full design saved-view
   * filter/sort/group surface (audit F7/F8/F9). Each group is
   * `{ key, label, count, tasks }`. Omitted by the gallery, which keeps
   * the screen's built-in `sortMode` / `grouped` path.
   */
  readonly precomputedGroups?: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly count: number;
    readonly tasks: ReadonlyArray<MobileV2Task>;
  }>;
  /** Host-computed flat task list feeding the Map view (paired with precomputedGroups). */
  readonly precomputedTasks?: ReadonlyArray<MobileV2Task>;
  /**
   * Clear-filters action for the empty-state (design ScrTasks
   * flow-tasks.jsx:580-585). Surfaced only when the empty list is the
   * result of an active search query or filter; the host resets the
   * search + filter state.
   */
  readonly onClearFilters?: () => void;
  /** Active UI locale ("en" | "ar"); defaults to English. */
  readonly locale?: string;
  /** Organization time zone from ui_me_v1 for task windows; null or omitted reads as UTC. */
  readonly timeZone?: string | null;
  readonly style?: StyleProp<ViewStyle>;
}

// ---------------------------------------------------------------------------
// ViewModeSegmented — pixel-faithful port of the design's segmented control
// (flow-tasks.jsx:534-555). Three pill cells: List / Board / Map. Active cell
// gets surface bg + ink text + subtle shadow; inactive cells stay transparent
// with muted text. Cells flex equal-width; gap=0 so the divider is implicit.
// ---------------------------------------------------------------------------

const VIEW_MODE_CELLS: ReadonlyArray<{
  readonly k: MobileV2TasksViewMode;
  readonly icon: MobileV2IconName;
}> = Object.freeze([
  Object.freeze({ k: "list", icon: "list" }),
  Object.freeze({ k: "board", icon: "grid" }),
  Object.freeze({ k: "map", icon: "map" }),
]);

function viewModeLabel(mode: MobileV2TasksViewMode, strings: FieldOpsStrings): string {
  if (mode === "board") return strings.taskControls.board;
  if (mode === "map") return strings.tasksScreen.map;
  return strings.taskControls.list;
}

interface ViewModeSegmentedProps {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly active: MobileV2TasksViewMode;
  readonly onChange?: (next: MobileV2TasksViewMode) => void;
}

function ViewModeSegmented({ theme, strings, active, onChange }: ViewModeSegmentedProps): React.ReactElement {
  return (
    <View
      style={{
        flexDirection: "row",
        columnGap: MOBILE_V2_SPACING.xs,
        backgroundColor: theme.surface,
        borderColor: theme.borderStrong,
        borderWidth: 1,
        borderRadius: MOBILE_V2_RADII.button,
        padding: 2,
      }}
    >
      {VIEW_MODE_CELLS.map((v) => {
        const on = v.k === active;
        const label = viewModeLabel(v.k, strings);
        const color = on ? theme.ink : theme.muted;
        return (
          <Pressable
            key={v.k}
            onPress={() => onChange?.(v.k)}
            accessibilityRole="button"
            accessibilityLabel={strings.tasksScreen.showView.replace("{view}", () => label.toLowerCase())}
            accessibilityState={{ selected: on }}
            style={{
              flex: 1,
              minHeight: MIN_TOUCH_TARGET_PX,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              columnGap: 7,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: on ? theme.borderStrong : "transparent",
              backgroundColor: on ? theme.surfaceAlt : "transparent",
            }}
          >
            <FxIcon name={v.icon} size={16} color={color} />
            <Text
              style={{
                color,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                fontSize: MOBILE_V2_TYPE_SIZES.body,
                fontFamily: MOBILE_V2_FONT_SANS,
              }}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

// ---------------------------------------------------------------------------
// KpiStat — single cell of the Now/Today/Later/Total hero strip. Pixel-faithful
// port of the design's `Stat` (flow-tasks.jsx:898). Cells are equal-width,
// centered, with a divider on every non-first cell.
// ---------------------------------------------------------------------------

interface KpiStatProps {
  readonly theme: MobileV2Theme;
  readonly value: number;
  readonly label: string;
  readonly color?: string;
  readonly first?: boolean;
  readonly locale?: string;
}

function KpiStat({ theme, value, label, color, first, locale }: KpiStatProps): React.ReactElement {
  return (
    <View
      style={{
        flex: 1,
        minHeight: 64,
        alignItems: "center",
        justifyContent: "center",
        borderStartWidth: first === true ? 0 : 1,
        borderStartColor: theme.borderStrong,
      }}
    >
      <Text
        style={{
          fontSize: MOBILE_V2_TYPE_SIZES.metricValue,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
          color: color ?? theme.ink,
          fontFamily: MOBILE_V2_FONT_MONO,
        }}
      >
        {formatMobileV2Number(value, locale)}
      </Text>
      <Text
        style={{
          fontSize: MOBILE_V2_TYPE_SIZES.caption,
          color: theme.muted,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
          fontFamily: MOBILE_V2_FONT_SANS,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------------------
// TaskCard — compact card used inside the Board columns. Pixel-faithful
// port of the design's `TaskCard` (flow-tasks.jsx:803-832): toned icon
// disk + 2-line title + sub + meta chip + code.
// ---------------------------------------------------------------------------

interface TaskCardProps {
  readonly locale: string;
  readonly timeZone: string | null;
  readonly theme: MobileV2Theme;
  readonly task: MobileV2Task;
  readonly onPress: (task: MobileV2Task) => void;
}

const TaskCard = React.memo(function TaskCard({ theme, task, locale, timeZone, onPress }: TaskCardProps): React.ReactElement {
  const metaLabel = deriveMobileV2TaskMetaLabel(task, locale);
  const rowText = deriveMobileV2TaskRowText(task, locale, timeZone);
  const startTime = taskStartTime(rowText.window);
  const secondLine = joinMobileV2TaskSecondLine(startTime === null ? rowText : { ...rowText, window: null });
  const current = task.meta.route_stop_status === "in_progress";
  const isWeb = typeof Platform !== "undefined" && Platform?.OS === "web";
  return (
    <Pressable
      onPress={() => onPress(task)}
      accessibilityRole="button"
      accessibilityLabel={isWeb ? undefined : [rowText.title, startTime, secondLine, metaLabel, rowText.code].filter(Boolean).join(" · ")}
      style={{
        backgroundColor: theme.surface,
        borderColor: current ? theme.accent : theme.borderStrong,
        borderWidth: 1,
        borderRadius: MOBILE_V2_RADII.card,
        padding: MOBILE_V2_SPACING["3xl"],
        rowGap: MOBILE_V2_SPACING.sm,
      }}
    >
      <FxRow gap={MOBILE_V2_SPACING.lg} align="flex-start">
        <Text
          style={{
            flex: 1,
            fontSize: 15,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            color: theme.ink,
            fontFamily: MOBILE_V2_FONT_SANS,
          }}
          numberOfLines={2}
        >
          {rowText.title}
        </Text>
        {WEB_TEXT_BREAK}
        {startTime !== null ? (
          <>
            <Text
              style={{
                fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                color: theme.ink,
                fontFamily: MOBILE_V2_FONT_MONO,
              }}
            >
              {startTime}
            </Text>
            {WEB_TEXT_BREAK}
          </>
        ) : null}
      </FxRow>
      {secondLine !== null ? (
        <>
          <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }} numberOfLines={2}>
            {secondLine}
          </Text>
          {WEB_TEXT_BREAK}
        </>
      ) : null}
      {metaLabel !== null || rowText.code !== null ? (
        <FxRow gap={MOBILE_V2_SPACING.md} wrap align="center">
          {metaLabel !== null ? (
            <>
              <FxChip theme={theme} tone={toneToChipTone(task.tone)}>
                {metaLabel}
              </FxChip>
              {WEB_TEXT_BREAK}
            </>
          ) : null}
          {rowText.code !== null ? (
            <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.caption, color: theme.muted, fontFamily: MOBILE_V2_FONT_MONO }}>
              {rowText.code}
            </Text>
          ) : null}
        </FxRow>
      ) : null}
    </Pressable>
  );
});

// ---------------------------------------------------------------------------
// TaskBoard — kanban-style horizontal column scroll, one column per
// urgency group. Pixel-faithful port of the design's `TaskBoard`
// (flow-tasks.jsx:769-801): 240px columns, surface header + dot + count.
// ---------------------------------------------------------------------------

interface TaskBoardProps {
  readonly locale: string;
  readonly timeZone: string | null;
  readonly theme: MobileV2Theme;
  readonly groups: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly count: number;
    readonly tasks: ReadonlyArray<MobileV2Task>;
  }>;
  readonly onTaskPress: (task: MobileV2Task) => void;
}

function TaskBoard({ theme, groups, locale, timeZone, onTaskPress }: TaskBoardProps): React.ReactElement {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{
        columnGap: MOBILE_V2_SPACING["2xl"],
        paddingHorizontal: MOBILE_V2_SPACING["4xl"],
        paddingBottom: MOBILE_V2_SPACING["4xl"],
      }}
    >
      {groups.map((group) => {
        const urgent = group.key === "now" || group.key === "today";
        const color = group.key === "now" ? theme.danger : group.key === "today" ? theme.warning : theme.muted;
        return (
          <View key={group.key} style={{ width: 262, rowGap: MOBILE_V2_SPACING.lg }}>
            <View style={{ height: 3, borderRadius: 2, backgroundColor: urgent ? color : theme.borderStrong }} />
            <FxRow justify="space-between" align="center">
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.sectionHead,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
                  letterSpacing: 0.8,
                  textTransform: "uppercase",
                  color,
                  fontFamily: MOBILE_V2_FONT_MONO,
                }}
              >
                {group.label}
              </Text>
              <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong, color: theme.ink, fontFamily: MOBILE_V2_FONT_MONO, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
                {formatMobileV2Number(group.count, locale)}
              </Text>
            </FxRow>
            <ScrollView contentContainerStyle={{ rowGap: MOBILE_V2_SPACING.xl, paddingBottom: MOBILE_V2_SPACING["4xl"] }}>
              {group.tasks.map((task) => (
                <TaskCard key={task.task_id} theme={theme} locale={locale} timeZone={timeZone} task={task} onPress={onTaskPress} />
              ))}
            </ScrollView>
          </View>
        );
      })}
    </ScrollView>
  );
}

// ---------------------------------------------------------------------------
// TaskMap — the tasks whose place the server recorded, then every task by area.
// ---------------------------------------------------------------------------

interface TaskMapProps {
  readonly locale: string;
  readonly timeZone: string | null;
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly tasks: ReadonlyArray<MobileV2Task>;
  readonly onTaskPress: (task: MobileV2Task) => void;
}

function TaskMap({ theme, strings, tasks, locale, timeZone, onTaskPress }: TaskMapProps): React.ReactElement {
  const byArea = React.useMemo(() => {
    const buckets = new Map<string, MobileV2Task[]>();
    for (const t of tasks) {
      const key = t.area !== null && t.area.length > 0 ? t.area : "—";
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key)!.push(t);
    }
    return [...buckets.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [tasks]);

  // A task without recorded coordinates has no pin; with none, only the area list shows.
  const mapStops = React.useMemo(() => tasks.flatMap((task) => {
    const latitude = taskCoordinate(task.meta.latitude);
    const longitude = taskCoordinate(task.meta.longitude);
    if (latitude === null || longitude === null) return [];
    const seq = Number(task.meta.sequence_order ?? 0);
    return [{
      id: task.task_id,
      seq: Number.isFinite(seq) ? seq : 0,
      active: task.meta.route_stop_status === "in_progress",
      latitude,
      longitude,
    }];
  }), [tasks]);

  return (
    <ScrollView
      contentContainerStyle={{ paddingHorizontal: MOBILE_V2_SPACING["4xl"], paddingBottom: MOBILE_V2_SPACING["6xl"], rowGap: MOBILE_V2_SPACING["2xl"] }}
    >
      {mapStops.length > 0 ? (
        <FxCard theme={theme} padding={0} style={{ height: 220, overflow: "hidden" }}>
          <MobileV2FxMap theme={theme} locale={locale} mini stops={mapStops} />
        </FxCard>
      ) : null}
      <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
        {strings.tasksScreen.mapSummary
          .replace("{areas}", () => formatMobileV2Number(byArea.length, locale))
          .replace("{tasks}", () => formatMobileV2ListCount("taskCount", tasks.length, strings, locale))}
      </Text>
      {byArea.map(([area, areaTasks]) => {
        const hot = areaTasks.some((t) => t.urgency === "now");
        return (
          <View key={area} style={{ rowGap: MOBILE_V2_SPACING.lg }}>
            <FxGroupHead
              theme={theme}
              icon="pin"
              tone={hot ? "danger" : "neutral"}
              label={area}
              count={formatMobileV2Number(areaTasks.length, locale)}
            />
            <FxListCard theme={theme}>
              {areaTasks.map((task) => (
                <TaskRow key={task.task_id} theme={theme} strings={strings} task={task} locale={locale} timeZone={timeZone} onPress={onTaskPress} />
              ))}
            </FxListCard>
          </View>
        );
      })}
    </ScrollView>
  );
}

function taskCoordinate(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function MobileV2TasksScreen(props: MobileV2TasksScreenProps): React.ReactElement {
  const theme = props.theme;
  const locale = props.locale ?? "en";
  const timeZone = props.timeZone ?? null;
  const strings = getStrings(resolveLocaleCode(locale));
  const sortMode = props.sortMode ?? "smart";
  const grouped = props.grouped ?? true;
  const viewMode = props.viewMode ?? "list";
  const hostDriven = props.precomputedGroups !== undefined;
  // One identity for the rows, always calling the host's latest handler.
  const onTaskPressRef = React.useRef(props.onTaskPress);
  React.useLayoutEffect(() => {
    onTaskPressRef.current = props.onTaskPress;
  });
  const onTaskPress = React.useCallback((task: MobileV2Task) => onTaskPressRef.current(task), []);
  // The query-filtered + sorted task list shared by all three view modes.
  // When the host pre-computes groups (saved-view path) the screen uses
  // the host's flat list / groups verbatim instead of its own pipeline.
  const visibleTasks = React.useMemo(() => {
    if (hostDriven) {
      return props.precomputedTasks ?? [];
    }
    if (props.state.kind !== "ready") return [] as ReadonlyArray<MobileV2Task>;
    const filtered = filterMobileV2TasksByQuery(props.state.tasks, props.query);
    return sortMobileV2TasksBy(filtered, sortMode);
  }, [hostDriven, props.precomputedTasks, props.state, props.query, sortMode]);
  const groups = React.useMemo(() => {
    if (hostDriven) {
      return props.precomputedGroups ?? [];
    }
    if (props.state.kind !== "ready") return [];
    // Board view always groups by urgency (its columns); the list view
    // honors the grouped toggle.
    if (viewMode === "board" || grouped) {
      const urgencyLabels: Readonly<Record<MobileV2TaskUrgency, string>> = {
        now: strings.taskControls.now,
        today: strings.taskControls.today,
        later: strings.taskControls.later,
      };
      return groupMobileV2TasksByUrgency(visibleTasks).map((g) => ({
        ...g,
        label: urgencyLabels[g.key],
      }));
    }
    if (visibleTasks.length === 0) return [];
    // Ungrouped list view — one synthetic "All" section. Its key is the
    // non-urgency sentinel `all` (NOT a urgency bucket) so the group
    // header renders without an urgency glyph / tone, matching the
    // design's headerless `group.key==='none'` ungrouped path.
    return [
      Object.freeze({
        key: "all" as const,
        label: strings.taskViews.all,
        count: visibleTasks.length,
        tasks: visibleTasks,
      }),
    ];
  }, [hostDriven, props.precomputedGroups, props.state, visibleTasks, grouped, viewMode, strings]);

  const sortModeLabels: Readonly<Record<MobileV2TaskSortMode, string>> = {
    smart: strings.taskViews.sortSmartShort,
    eta: strings.taskControls.eta,
    priority: strings.taskControls.priority,
    area: strings.taskControls.area,
  };

  // Live KPI counts for the hero strip (Now / Today / Later / Total).
  // Mirrors flow-tasks.jsx ScrTasks counts that drive the Stat row above
  // the search bar. Counts come from the full task list (pre-filter), so
  // the strip reflects the whole queue, not the search subset.
  const kpiCounts = React.useMemo(
    () =>
      props.state.kind === "ready"
        ? computeMobileV2TaskKpiCounts(props.state.tasks)
        : ({ now: 0, today: 0, later: 0, all: 0 } as const),
    [props.state],
  );

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <View style={{ padding: MOBILE_V2_SPACING["4xl"], paddingTop: MOBILE_V2_SPACING["3xl"], rowGap: 11 }}>
        {props.state.kind === "ready" ? (
          <FxCard theme={theme} padding={0}>
            <FxRow gap={0} align="stretch">
              <KpiStat theme={theme} value={kpiCounts.now} label={strings.taskControls.now} color={theme.danger} first locale={props.locale} />
              <KpiStat theme={theme} value={kpiCounts.today} label={strings.taskControls.today} color={theme.warning} locale={props.locale} />
              <KpiStat theme={theme} value={kpiCounts.later} label={strings.taskControls.later} locale={props.locale} />
              <KpiStat theme={theme} value={kpiCounts.all} label={strings.taskControls.total} locale={props.locale} />
            </FxRow>
          </FxCard>
        ) : null}
        <FxSearchBar
          theme={theme}
          value={props.query}
          onChangeText={props.onQueryChange}
          placeholder={strings.tasksScreen.searchPlaceholder}
          accessibilityLabel={strings.tasksScreen.searchLabel}
          scanLabel={strings.tasksScreen.scan}
          scanAccessibilityLabel={strings.tasksScreen.scanBarcode}
          onScan={props.onScanPress}
        />
        <ViewModeSegmented theme={theme} strings={strings} active={viewMode} onChange={props.onViewModeChange} />
        {/* The Group chip is list-only: Board and Map own their grouping. */}
        <FxRow gap={MOBILE_V2_SPACING.lg} wrap>
          {(() => {
            const filterChipLabel = props.filterLabel ?? strings.tasksScreen.filters;
            const groupChipLabel = props.groupLabel ?? (grouped ? strings.tasksScreen.grouped : strings.taskControls.group);
            const sortChipLabel = props.sortLabel ?? sortModeLabels[sortMode];
            return (
              <>
                <FxChipButton
                  theme={theme}
                  icon="sliders"
                  label={filterChipLabel}
                  active={props.filterActive === true}
                  onPress={props.onFilterPress}
                  accessibilityLabel={`${filterChipLabel} — ${strings.tasksScreen.openFilters}`}
                />
                {viewMode === "list" ? (
                  <FxChipButton
                    theme={theme}
                    icon="layers"
                    label={groupChipLabel}
                    onPress={props.onGroupPress}
                    accessibilityLabel={`${groupChipLabel} — ${strings.tasksScreen.changeGrouping}`}
                  />
                ) : null}
                <FxChipButton
                  theme={theme}
                  icon="chevron-down"
                  label={sortChipLabel}
                  onPress={props.onSortPress}
                  accessibilityLabel={`${sortChipLabel} — ${strings.tasksScreen.changeSort}`}
                />
              </>
            );
          })()}
        </FxRow>
      </View>

      {/* Body — non-ready / empty states render in a padded card; the
          ready state branches on view mode (list / board / map). */}
      {props.state.kind === "loading" ? (
        <ScrollView contentContainerStyle={{ padding: MOBILE_V2_SPACING["4xl"] }}>
          <FxCard theme={theme} soft>
            <FxRow gap={MOBILE_V2_SPACING.lg} align="center">
              <FxIcon name="sync" size={18} color={theme.muted} />
              <Text style={{ color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
                {strings.tasksScreen.loading}
              </Text>
            </FxRow>
          </FxCard>
        </ScrollView>
      ) : props.state.kind === "error" ? (
        <ScrollView contentContainerStyle={{ padding: MOBILE_V2_SPACING["4xl"] }}>
          <FxCard theme={theme} soft>
            <FxCol gap={MOBILE_V2_SPACING.lg}>
              <FxRow gap={MOBILE_V2_SPACING.lg}>
                <FxIcon name="alert" size={20} color={theme.warning} />
                <Text
                  style={{
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  }}
                >
                  {strings.tasksScreen.loadError}
                </Text>
              </FxRow>
              <Text style={{ color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
                {props.state.message}
              </Text>
              {props.state.onRetry !== undefined ? (
                <FxButton theme={theme} variant="soft" icon="refresh" size="sm" onPress={props.state.onRetry}>
                  {strings.tasksScreen.retry}
                </FxButton>
              ) : null}
            </FxCol>
          </FxCard>
        </ScrollView>
      ) : groups.length === 0 ? (
        // U6 fix: empty-state matches design ScrTasks (flow-tasks.jsx:
        // 571-586) — a green successSoft 56×56 disk + check icon, an
        // "All clear" headline, and "Nothing on the list right now."
        // copy. When a search query or filter is active the copy flips
        // to the "no match" variant + a Clear-filters action.
        (() => {
          const narrowed = props.query.length > 0 || props.filterActive === true;
          return (
            <ScrollView
              contentContainerStyle={{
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
                  backgroundColor: theme.successSoft,
                  alignItems: "center",
                  justifyContent: "center",
                  marginBottom: MOBILE_V2_SPACING.xl,
                }}
              >
                <FxIcon name="check" size={26} color={theme.success} />
              </View>
              <Text
                style={{
                  fontSize: 15,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {narrowed ? strings.tasksScreen.noMatchTitle : strings.tasksScreen.allClearTitle}
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  textAlign: "center",
                  marginTop: MOBILE_V2_SPACING.sm,
                }}
              >
                {narrowed
                  ? strings.tasksScreen.noMatchBody
                  : strings.tasksScreen.allClearBody}
              </Text>
              {narrowed && props.onClearFilters !== undefined ? (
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
              ) : null}
            </ScrollView>
          );
        })()
      ) : viewMode === "board" ? (
        <TaskBoard theme={theme} locale={locale} timeZone={timeZone} groups={groups} onTaskPress={onTaskPress} />
      ) : viewMode === "map" ? (
        <TaskMap theme={theme} locale={locale} timeZone={timeZone} strings={strings} tasks={visibleTasks} onTaskPress={onTaskPress} />
      ) : (
        <ScrollView
          contentContainerStyle={{
            paddingHorizontal: MOBILE_V2_SPACING["4xl"],
            rowGap: MOBILE_V2_SPACING["3xl"],
            paddingBottom: MOBILE_V2_SPACING["6xl"],
          }}
        >
          {groups.map((group) => {
            // Only the urgency buckets carry an icon and a tone.
            const urgencyMeta = TASK_URGENCY_META[group.key];
            return (
              <View key={group.key} style={{ rowGap: MOBILE_V2_SPACING.lg }}>
                <FxGroupHead
                  theme={theme}
                  icon={urgencyMeta?.icon}
                  tone={urgencyMeta?.tone}
                  label={group.label}
                  count={formatMobileV2Number(group.count, props.locale)}
                />
                <FxListCard theme={theme}>
                  {group.tasks.map((task) => (
                    <TaskRow key={task.task_id} theme={theme} strings={strings} task={task} locale={locale} timeZone={timeZone} onPress={onTaskPress} />
                  ))}
                </FxListCard>
              </View>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}
