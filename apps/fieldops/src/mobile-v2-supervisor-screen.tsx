// Mobile V2 Supervisor screen — pixel-faithful port of design source
// flow-extras.jsx ScrSupervisor. Approvals queue at hub level: left
// column lists pending approvals (cod_variance / route_change /
// fail_reattempt / incident), right column shows the selected detail
// (accent card with driver + ref + body) and the stacked action stack
// (Approve / Ask for clarification / Reject).
//
// The source allocates an extra-wide artboard (PHONE_W+40) because it
// renders as a two-column split. On a real device the same content
// stacks vertically; we keep the two-column proportions when the host
// supplies width >= 720 (tablet/hub kiosk) and stack otherwise. The
// layout decision is computed inline from `useWindowDimensions`.

import * as React from "react";
import {
  Pressable,
  ScrollView,
  Text as NativeText,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { getStrings, resolveLocaleCode, type FieldOpsStrings, type LocaleCode } from "./i18n";
import { formatNumber, resolveNumberingSystem, STATIC_NUMERAL_SYSTEM } from "./numeral-system-policy";
import { MobileV2NoteSheet } from "./mobile-v2-sheet-note";
import { newIdempotencyKey } from "./mobile-v2-rpc-hooks";
import { createFieldOpsText } from "./mobile-v2-text";

import { FxButton, FxCard, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2SupervisorKind =
  | "cod_variance"
  | "route_change"
  | "fail_reattempt"
  | "incident"
  | "void_pod"
  | "edit_cod";

export interface MobileV2SupervisorItem {
  readonly id: string;
  readonly kind: MobileV2SupervisorKind;
  readonly driver: string;
  readonly ref: string;
  /** Epoch ms; rendered as age-in-minutes for the chip + list. */
  readonly atMs: number;
  readonly detail: string;
  readonly routeStatus?: string | null;
  readonly plannedDate?: string | null;
  readonly incidentType?: string | null;
  readonly severity?: string | null;
  readonly statement?: string | null;
  readonly reviewState?: "clarify" | "answer" | null;
}

export type MobileV2SupervisorAction = "approve" | "clarify" | "answer" | "reject";

export interface MobileV2SupervisorScreenProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly supervisorName: string;
  readonly queue: ReadonlyArray<MobileV2SupervisorItem>;
  readonly activeId: string | null;
  readonly onSelectItem?: (id: string) => void;
  /** Resolves after the write is confirmed, with whether the queue refreshed. */
  readonly onDecide?: (id: string, action: MobileV2SupervisorAction, reason: string, requestKey: string) => Promise<boolean>;
  readonly onRefresh?: () => Promise<boolean>;
  readonly showDemoActions?: boolean;
  /**
   * Optional explicit two-column layout override; when omitted the
   * component picks the split when width >= 720. Tests pass this
   * explicitly to avoid relying on the runtime window.
   */
  readonly forceLayout?: "stack" | "split";
  readonly style?: StyleProp<ViewStyle>;
}

interface KindMeta {
  readonly icon: MobileV2IconName;
  readonly tone: FxChipTone;
}

const KIND_META: Readonly<Record<MobileV2SupervisorKind, KindMeta>> = Object.freeze({
  cod_variance: Object.freeze({ icon: "cash", tone: "warning" }),
  route_change: Object.freeze({ icon: "route", tone: "info" }),
  fail_reattempt: Object.freeze({ icon: "refresh", tone: "warning" }),
  incident: Object.freeze({ icon: "alert", tone: "danger" }),
  void_pod: Object.freeze({ icon: "x", tone: "danger" }),
  edit_cod: Object.freeze({ icon: "cash", tone: "warning" }),
});

function resolveSoftColors(theme: MobileV2Theme, tone: FxChipTone): { bg: string; fg: string } {
  switch (tone) {
    case "warning":
      return { bg: theme.warningSoft, fg: theme.warning };
    case "info":
      return { bg: theme.infoSoft, fg: theme.info };
    case "danger":
      return { bg: theme.dangerSoft, fg: theme.danger };
    case "success":
      return { bg: theme.successSoft, fg: theme.success };
    case "accent":
      return { bg: theme.accentSoft, fg: theme.accent };
    default:
      return { bg: theme.surfaceAlt, fg: theme.muted };
  }
}

function QueueRow(props: {
  readonly theme: MobileV2Theme;
  readonly item: MobileV2SupervisorItem;
  readonly selected: boolean;
  readonly copy: FieldOpsStrings["supervisorQueue"];
  readonly age: string;
  readonly onPress?: () => void;
}): React.ReactElement {
  const { theme: t, item, selected, copy } = props;
  const meta = KIND_META[item.kind];
  const colors = resolveSoftColors(t, meta.tone);
  const reviewStatus = item.reviewState ? copy.reviewStates[item.reviewState] : null;
  const label = copy.rowLabel.replace("{kind}", copy.kinds[item.kind]).replace("{driver}", () => item.driver);
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={reviewStatus ? copy.rowStatusLabel.replace("{status}", reviewStatus).replace("{item}", () => label) : label}
      accessibilityState={{ selected }}
      style={{
        backgroundColor: selected ? t.accentSoft : t.surface,
        paddingHorizontal: 12,
        paddingVertical: 12,
        flexDirection: "row",
        alignItems: "flex-start",
        columnGap: MOBILE_V2_SPACING.lg,
        borderStartWidth: 3,
        borderStartColor: selected ? t.accent : "transparent",
      }}
    >
      <View
        style={{
          width: 28,
          height: 28,
          borderRadius: 8,
          backgroundColor: colors.bg,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <FxIcon name={meta.icon} size={13} color={colors.fg} />
      </View>
      <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
        <Text
          style={{
            fontSize: 12,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            color: t.ink,
            fontFamily: MOBILE_V2_FONT_SANS,
          }}
          numberOfLines={1}
        >
          {copy.kinds[item.kind]}
        </Text>
        <Text
          style={{
            fontSize: 10.5,
            color: t.muted,
            fontFamily: MOBILE_V2_FONT_SANS,
          }}
          numberOfLines={1}
        >
          {item.driver}
        </Text>
        <Text
          style={{
            fontSize: 10,
            color: t.muted,
            fontFamily: MOBILE_V2_FONT_MONO,
          }}
        >
          {props.age}
        </Text>
        {reviewStatus ? (
          <Text style={{ fontSize: 10, color: t.ink, fontFamily: MOBILE_V2_FONT_SANS }}>{reviewStatus}</Text>
        ) : null}
      </FxCol>
    </Pressable>
  );
}

function formatQueueDetail(
  item: MobileV2SupervisorItem,
  copy: FieldOpsStrings["supervisorQueue"],
  locale: LocaleCode,
): string {
  if (item.kind === "route_change" && typeof item.routeStatus === "string") {
    const label = copy.routeStatus[item.routeStatus as keyof typeof copy.routeStatus];
    const status = typeof label === "string" ? label : copy.routeReview;
    if (!item.plannedDate) return status;
    // The RPC returns a calendar date. UTC keeps the same day on every device.
    const date = new Date(item.plannedDate + "T00:00:00Z");
    if (!Number.isFinite(date.getTime())) return status;
    const formattedDate = new Intl.DateTimeFormat(locale, {
      calendar: "gregory",
      timeZone: "UTC",
      year: "numeric",
      month: "short",
      day: "numeric",
      numberingSystem: resolveNumberingSystem(STATIC_NUMERAL_SYSTEM, locale),
    }).format(date);
    return copy.routeWithDate.replace("{status}", status).replace("{date}", formattedDate);
  }
  if (item.kind === "incident" && typeof item.severity === "string") {
    const label = copy.severity[item.severity as keyof typeof copy.severity];
    const severity = typeof label === "string"
      ? copy.incidentSeverity.replace("{severity}", label)
      : copy.incidentSeverityUnavailable;
    return [item.incidentType, severity, item.statement].filter(Boolean).join(" · ");
  }
  return item.detail;
}

function DetailColumn(props: {
  readonly theme: MobileV2Theme;
  readonly item: MobileV2SupervisorItem | null;
  readonly copy: FieldOpsStrings["supervisorQueue"];
  readonly locale: LocaleCode;
  readonly age: string;
  readonly onAction?: (id: string, action: MobileV2SupervisorAction) => void;
  readonly showDemoActions?: boolean;
}): React.ReactElement {
  const { theme: t, item, copy } = props;
  if (item === null) {
    return (
      <FxCard theme={t} padding={20}>
        <Text
          style={{
            fontSize: 13,
            color: t.muted,
            fontFamily: MOBILE_V2_FONT_SANS,
            textAlign: "center",
          }}
        >
          {copy.empty}
        </Text>
      </FxCard>
    );
  }
  const meta = KIND_META[item.kind];
  return (
    <FxCol gap={MOBILE_V2_SPACING["2xl"]}>
      <FxCard theme={t} accent>
        <FxRow justify="space-between" align="flex-start">
          <FxCol gap={MOBILE_V2_SPACING.xs} style={{ flex: 1, minWidth: 0 }}>
            <Text
              style={{
                fontSize: 9,
                color: t.accent,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                letterSpacing: 0.6,
                textTransform: "uppercase",
                fontFamily: MOBILE_V2_FONT_SANS,
              }}
            >
              {copy.kinds[item.kind]}
            </Text>
            <Text
              style={{
                fontSize: 14,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                color: t.ink,
                fontFamily: MOBILE_V2_FONT_SANS,
              }}
            >
              {item.driver}
            </Text>
            <Text
              style={{
                fontSize: 10.5,
                color: t.muted,
                fontFamily: MOBILE_V2_FONT_MONO,
              }}
            >
              {item.ref}
            </Text>
          </FxCol>
          <FxChip theme={t} tone={meta.tone} dense>
            {props.age}
          </FxChip>
        </FxRow>
        {item.reviewState ? (
          <FxChip theme={t} tone="info" dense>{copy.reviewStates[item.reviewState]}</FxChip>
        ) : null}
        <Text
          style={{
            fontSize: 12,
            color: t.ink,
            lineHeight: 18,
            fontFamily: MOBILE_V2_FONT_SANS,
            marginTop: MOBILE_V2_SPACING.xl,
          }}
        >
          {formatQueueDetail(item, copy, props.locale)}
        </Text>
      </FxCard>
      {props.onAction || props.showDemoActions ? (
        <FxCol gap={MOBILE_V2_SPACING.md}>
          <FxButton
            theme={t}
            variant="success"
            full
            icon="check"
            disabled={!props.onAction}
            onPress={() => props.onAction?.(item.id, "approve")}
          >
            {copy.actions.approve}
          </FxButton>
          <FxButton
            theme={t}
            variant="ghost"
            full
            icon="message"
            disabled={!props.onAction}
            onPress={() => props.onAction?.(item.id, "clarify")}
          >
            {copy.actions.clarify}
          </FxButton>
          {item.reviewState === "clarify" ? (
            <FxButton theme={t} variant="ghost" full icon="message" disabled={!props.onAction}
              onPress={() => props.onAction?.(item.id, "answer")}>
              {copy.actions.answer}
            </FxButton>
          ) : null}
          <FxButton
            theme={t}
            variant="danger"
            full
            icon="x"
            disabled={!props.onAction}
            onPress={() => props.onAction?.(item.id, "reject")}
          >
            {copy.actions.reject}
          </FxButton>
        </FxCol>
      ) : null}
    </FxCol>
  );
}

export function MobileV2SupervisorScreen(
  props: MobileV2SupervisorScreenProps,
): React.ReactElement {
  const { theme, queue, onDecide } = props;
  const locale = resolveLocaleCode(props.locale);
  const copy = getStrings(locale).supervisorQueue;
  const [draft, setDraft] = React.useState<{ id: string; action: MobileV2SupervisorAction; requestKey: string } | null>(null);
  const [reason, setReason] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const [result, setResult] = React.useState<{ action: MobileV2SupervisorAction; refreshed: boolean } | null>(null);
  const submitting = React.useRef(false);

  function openDecision(id: string, action: MobileV2SupervisorAction) {
    if (!onDecide || submitting.current) return;
    setReason("");
    setFailed(false);
    setResult(null);
    setDraft({ id, action, requestKey: newIdempotencyKey() });
  }

  async function confirmDecision() {
    const cleanedReason = reason.trim();
    if (!draft || !onDecide || !cleanedReason || submitting.current) return;

    submitting.current = true;
    setPending(true);
    setFailed(false);
    try {
      const refreshed = await onDecide(draft.id, draft.action, cleanedReason, draft.requestKey);
      setResult({ action: draft.action, refreshed });
      setDraft(null);
    } catch {
      setFailed(true);
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  function formatAge(atMs: number) {
    if (!Number.isFinite(atMs)) return "—";
    const elapsed = Date.now() - atMs;
    if (elapsed < 60_000) return copy.now;
    const minutes = formatNumber(STATIC_NUMERAL_SYSTEM, Math.floor(elapsed / 60_000), locale);
    return copy.minutes.replace("{count}", minutes);
  }

  const { width } = useWindowDimensions();
  const layout: "stack" | "split" =
    props.forceLayout !== undefined ? props.forceLayout : width >= 720 ? "split" : "stack";

  const activeItem = React.useMemo(() => {
    if (props.activeId === null) return queue.length > 0 ? queue[0]! : null;
    return queue.find((q) => q.id === props.activeId) ?? (queue.length > 0 ? queue[0]! : null);
  }, [props.activeId, queue]);
  const refreshFailed = result !== null && !result.refreshed;
  const detail = (
    <DetailColumn
      theme={theme}
      item={activeItem}
      copy={copy}
      locale={locale}
      age={activeItem ? formatAge(activeItem.atMs) : ""}
      onAction={onDecide ? openDecision : undefined}
      showDemoActions={props.showDemoActions}
    />
  );

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      {/* In-body header block stripped — the gallery / host ScreenShell now
          renders the title ("Approvals") and subtitle (pending count +
          supervisor name) via FxAppBar. The right-rail warning chip used to
          live here:

            <FxChip theme={theme} tone="warning" icon="alert" dense>
              {queue.length}
            </FxChip>

          The host should re-surface that via the AppBar `right` prop. */}

      {result ? (
        <FxCol gap={MOBILE_V2_SPACING.xs} style={{ padding: MOBILE_V2_SPACING.md }}>
          <Text accessibilityLiveRegion="polite" style={{ color: theme.ink }}>
            {copy.outcomes[result.action]}{refreshFailed ? " " + copy.refreshFailed : ""}
          </Text>
          {refreshFailed ? (
            <FxButton theme={theme} variant="ghost" onPress={() => {
              const shownResult = result;
              void props.onRefresh?.().then((refreshed) => {
                if (refreshed) setResult((current) => current === shownResult ? { ...shownResult, refreshed } : current);
              });
            }}>{copy.refresh}</FxButton>
          ) : null}
        </FxCol>
      ) : null}
      {layout === "split" ? (
        // Use explicit flex ratios (2 + 3 = 5 → left 40% / right 60%)
        // instead of `width: "40%"` on the left ScrollView. In React
        // Native Web a percentage width on ScrollView doesn't always
        // bound the inner contentContainer: a wider QueueRow can
        // push the visible scroll area past 40%, leaving the right
        // column too narrow to fit a word — the symptom was text
        // wrapping one character per line ("C / O / D / V / A / R /
        // I / A / N / C / E"). flex ratios with explicit `flexShrink:
        // 1` + `minWidth: 0` guarantee both columns shrink to share
        // the parent row equally.
        <View style={{ flex: 1, flexDirection: "row" }}>
          <ScrollView
            style={{ flex: 2, flexShrink: 1, minWidth: 0, backgroundColor: theme.border }}
            contentContainerStyle={{ rowGap: 1 }}
          >
            {queue.map((q) => (
              <QueueRow
                key={q.id}
                theme={theme}
                item={q}
                copy={copy}
                age={formatAge(q.atMs)}
                selected={activeItem !== null && activeItem.id === q.id}
                onPress={() => props.onSelectItem?.(q.id)}
              />
            ))}
          </ScrollView>
          <ScrollView
            style={{ flex: 3, flexShrink: 1, minWidth: 0, backgroundColor: theme.bg }}
            contentContainerStyle={{ padding: 14 }}
          >
            {detail}
          </ScrollView>
        </View>
      ) : (
        <ScrollView contentContainerStyle={{ paddingBottom: 96 }}>
          {/* Queue strip */}
          <View
            style={{
              backgroundColor: theme.border,
              rowGap: 1,
            }}
          >
            {queue.map((q) => (
              <QueueRow
                key={q.id}
                theme={theme}
                item={q}
                copy={copy}
                age={formatAge(q.atMs)}
                selected={activeItem !== null && activeItem.id === q.id}
                onPress={() => props.onSelectItem?.(q.id)}
              />
            ))}
          </View>
          {/* Detail */}
          <View style={{ padding: 14, rowGap: MOBILE_V2_SPACING["2xl"] }}>
            {detail}
          </View>
        </ScrollView>
      )}
      {draft && onDecide ? (
        <MobileV2NoteSheet
          theme={theme}
          visible
          title={copy.actions[draft.action]}
          prompt={draft.action === "answer" ? copy.answer.prompt : copy.reason}
          placeholder={draft.action === "answer" ? copy.answer.placeholder : copy.reasonPlaceholder}
          requiredMessage={draft.action === "answer" ? copy.answer.required : copy.reasonRequired}
          errorMessage={failed ? copy.saveFailed : undefined}
          value={reason}
          onChangeValue={setReason}
          confirmLabel={pending ? copy.saving : copy.save}
          destructive={draft.action === "reject"}
          pending={pending}
          onClose={() => { if (!submitting.current) setDraft(null); }}
          onConfirm={() => { void confirmDecision(); }}
        />
      ) : null}
    </View>
  );
}
