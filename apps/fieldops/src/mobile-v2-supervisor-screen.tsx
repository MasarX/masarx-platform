// Approvals: the request being decided with its actions, then the ones waiting.
// On a wide screen the queue and the request sit side by side.

import * as React from "react";
import { ScrollView, View, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";

import type { FieldOpsStrings } from "./i18n";
import { formatRelativeAge } from "./mobile-outbox-aging";
import {
  HkBody,
  HkCard,
  HkEmpty,
  HkLabel,
  HkList,
  HkPair,
  HkRow,
  HkScreen,
  HkText as Text,
  HkTile,
  hkText,
  useHkLocale,
  type HkTone,
} from "./mobile-v2-hub-kit";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import type { MobileV2IncidentType } from "./mobile-v2-incident-types";
import { FxButton, FxChip, FxLtrText } from "./mobile-v2-primitives";
import { newIdempotencyKey } from "./mobile-v2-rpc-hooks";
import { localizeMobileV2SupervisorDetail } from "./mobile-v2-server-text";
import { MobileV2NoteSheet } from "./mobile-v2-sheet-note";
import type { MobileV2Theme } from "./mobile-v2-themes";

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
  readonly reviewState?: "clarify" | "answer" | null;
}

export type MobileV2SupervisorAction = "approve" | "clarify" | "answer" | "reject";

export interface MobileV2SupervisorScreenProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly supervisorName: string;
  readonly queue: ReadonlyArray<MobileV2SupervisorItem>;
  readonly activeId: string | null;
  readonly incidentTypes?: ReadonlyArray<MobileV2IncidentType>;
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
  /** Organization time zone (`me.timezone`) for dates from 7 days on; UTC when null. */
  readonly timeZone: string | null;
  readonly style?: StyleProp<ViewStyle>;
}

const KIND_META: Readonly<Record<MobileV2SupervisorKind, { readonly icon: MobileV2IconName; readonly tone: HkTone }>> = {
  cod_variance: { icon: "cash", tone: "warning" },
  route_change: { icon: "route", tone: "info" },
  fail_reattempt: { icon: "refresh", tone: "warning" },
  incident: { icon: "alert", tone: "danger" },
  void_pod: { icon: "x", tone: "danger" },
  edit_cod: { icon: "cash", tone: "warning" },
};

function QueueRow(props: {
  readonly theme: MobileV2Theme;
  readonly item: MobileV2SupervisorItem;
  readonly selected: boolean;
  readonly copy: FieldOpsStrings["supervisorQueue"];
  readonly age: string;
  readonly onPress?: () => void;
}): React.ReactElement {
  const { theme, item, copy } = props;
  const meta = KIND_META[item.kind];
  const reviewStatus = item.reviewState ? copy.reviewStates[item.reviewState] : null;
  const label = copy.rowLabel.replace("{kind}", copy.kinds[item.kind]).replace("{driver}", () => item.driver);
  return (
    <HkRow
      theme={theme}
      current={props.selected}
      lead={<HkTile theme={theme} icon={meta.icon} tone={meta.tone} />}
      title={copy.kinds[item.kind]}
      sub={item.driver}
      below={reviewStatus === null ? undefined : (
        <Text style={{ ...hkText(theme).sub, color: theme.info }}>{reviewStatus}</Text>
      )}
      right={<Text style={hkText(theme).sub}>{props.age}</Text>}
      chevron={!props.selected}
      onPress={props.onPress}
      accessibilityLabel={reviewStatus ? copy.rowStatusLabel.replace("{status}", reviewStatus).replace("{item}", () => label) : label}
      accessibilityState={{ selected: props.selected }}
    />
  );
}

function RequestCard(props: {
  readonly theme: MobileV2Theme;
  readonly item: MobileV2SupervisorItem;
  readonly copy: FieldOpsStrings["supervisorQueue"];
  readonly age: string;
  readonly detail: string;
  readonly onAction?: (id: string, action: MobileV2SupervisorAction) => void;
}): React.ReactElement {
  const { theme, item, copy, onAction } = props;
  const meta = KIND_META[item.kind];
  const text = hkText(theme);
  return (
    <HkCard theme={theme} accent>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", columnGap: 10 }}>
        <Text style={{ ...text.label, color: theme.accent, flexShrink: 1 }}>{copy.kinds[item.kind]}</Text>
        <FxChip theme={theme} tone={meta.tone} icon="clock" dense>{props.age}</FxChip>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", columnGap: 12 }}>
        <HkTile theme={theme} icon={meta.icon} tone={meta.tone} size={42} />
        <View style={{ flex: 1, minWidth: 0, rowGap: 2, alignItems: "flex-start" }}>
          <Text style={text.heading}>{item.driver}</Text>
          {item.ref === "" ? null : <FxLtrText style={text.code}>{item.ref}</FxLtrText>}
        </View>
      </View>
      {item.reviewState ? <FxChip theme={theme} tone="info" dense>{copy.reviewStates[item.reviewState]}</FxChip> : null}
      <Text style={{ ...text.sub, fontSize: 14, lineHeight: 20, color: theme.ink }}>{props.detail}</Text>
      {onAction === undefined ? null : (
        <>
          <FxButton theme={theme} variant="soft" full icon="message" onPress={() => onAction(item.id, "clarify")}>
            {copy.actions.clarify}
          </FxButton>
          {item.reviewState === "clarify" ? (
            <FxButton theme={theme} variant="soft" full icon="edit" onPress={() => onAction(item.id, "answer")}>
              {copy.actions.answer}
            </FxButton>
          ) : null}
          <HkPair
            even
            side={(
              <FxButton theme={theme} variant="outline-danger" size="lg" full onPress={() => onAction(item.id, "reject")}>
                {copy.actions.reject}
              </FxButton>
            )}
            main={(
              <FxButton theme={theme} variant="primary" size="lg" full icon="check" onPress={() => onAction(item.id, "approve")}>
                {copy.actions.approve}
              </FxButton>
            )}
          />
        </>
      )}
    </HkCard>
  );
}

export function MobileV2SupervisorScreen(
  props: MobileV2SupervisorScreenProps,
): React.ReactElement {
  const { theme } = props;
  const { strings } = useHkLocale(props.locale);
  const copy = strings.supervisorQueue;
  // The sample queue has no server: a decision there only takes the item off the sample list.
  const [sampleDone, setSampleDone] = React.useState<ReadonlyArray<string>>([]);
  const queue = props.queue.filter((item) => !sampleDone.includes(item.id));
  const onDecide = props.onDecide ?? (props.showDemoActions !== true ? undefined : async (id: string, action: MobileV2SupervisorAction) => {
    if (action === "approve" || action === "reject") setSampleDone((ids) => [...ids, id]);
    return true;
  });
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
    return Number.isFinite(atMs) ? formatRelativeAge(Date.now() - atMs, props.locale, props.timeZone) : "—";
  }

  const { width } = useWindowDimensions();
  const layout = props.forceLayout ?? (width >= 720 ? "split" : "stack");
  const active = queue.find((q) => q.id === props.activeId) ?? queue[0];
  const waiting = queue.filter((q) => q !== active);
  const refreshFailed = result !== null && !result.refreshed;

  const row = (item: MobileV2SupervisorItem): React.ReactElement => (
    <QueueRow
      key={item.id}
      theme={theme}
      item={item}
      copy={copy}
      age={formatAge(item.atMs)}
      selected={item === active}
      onPress={() => props.onSelectItem?.(item.id)}
    />
  );
  const outcome = result === null ? null : (
    <HkCard theme={theme}>
      <Text accessibilityLiveRegion="polite" style={hkText(theme).title}>
        {copy.outcomes[result.action]}{refreshFailed ? " " + copy.refreshFailed : ""}
      </Text>
      {refreshFailed ? (
        <FxButton theme={theme} variant="soft" icon="refresh" onPress={() => {
          const shownResult = result;
          void props.onRefresh?.().then((refreshed) => {
            if (refreshed) setResult((current) => current === shownResult ? { ...shownResult, refreshed } : current);
          });
        }}>{copy.refresh}</FxButton>
      ) : null}
    </HkCard>
  );
  const request = active === undefined ? <HkEmpty theme={theme} title={copy.empty} body={copy.emptyBody} /> : (
    <RequestCard
      theme={theme}
      item={active}
      copy={copy}
      age={formatAge(active.atMs)}
      detail={localizeMobileV2SupervisorDetail(active, props.locale ?? "en", props.incidentTypes)}
      onAction={onDecide ? openDecision : undefined}
    />
  );

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      {layout === "split" && queue.length > 0 ? (
        <View style={{ flex: 1, flexDirection: "row" }}>
          <ScrollView style={{ flex: 2, minWidth: 0 }} contentContainerStyle={{ paddingStart: 16, paddingVertical: 4 }}>
            <HkBody locale={props.locale}><HkList theme={theme}>{queue.map(row)}</HkList></HkBody>
          </ScrollView>
          <ScrollView style={{ flex: 3, minWidth: 0 }} contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 4 }}>
            <HkBody locale={props.locale}>{outcome}{request}</HkBody>
          </ScrollView>
        </View>
      ) : (
        <HkScreen theme={theme} locale={props.locale}>
          {outcome}
          {request}
          {waiting.length === 0 ? null : (
            <>
              <HkLabel theme={theme}>{copy.next}</HkLabel>
              <HkList theme={theme}>{waiting.map(row)}</HkList>
            </>
          )}
        </HkScreen>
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
