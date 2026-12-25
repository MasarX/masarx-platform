// Mobile V2 Sync Queue screen — pixel-faithful port of design source
// flow-system.jsx ScrSync. Driver inspects pending writes: connectivity
// strip (online/offline toggle + Flush now), empty-state callout ("All
// caught up") when queue is empty, or a stacked row list keyed by kind
// (stop.update / pod.commit / stop.failed / generic) with mono stop id +
// time and a tone-coded status chip (queued / retrying / sent / failed).

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";

import {
  createFieldOpsTimeFormatter,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { FxButton, FxChip, FxCol } from "./mobile-v2-primitives";
import { AK_SCREEN, AkFooter, AkGroup, AkLabel, AkNote, AkRow, AkTile, akText, type AkTone } from "./mobile-v2-account-kit";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { formatMobileV2Number, isolateFieldOpsValue } from "./mobile-v2-ops-helpers";
import { createFieldOpsText } from "./mobile-v2-text";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import { receivingRefusalText, type ReceivingRefusal } from "./mobile-receiving-refusal";
import type { MobileV2Theme } from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2SyncEntryKind =
  | "stop.update"
  | "pod.commit"
  | "stop.failed"
  | "cash.drop"
  | "comm.send"
  | "receive.scan"
  | "other";

export type MobileV2SyncEntryStatus = "queued" | "retrying" | "sent" | "failed";

export type MobileV2SyncConnectivity = "online" | "offline" | "syncing";

export interface MobileV2SyncEntry {
  readonly id: string;
  readonly kind: MobileV2SyncEntryKind;
  readonly stopId: string;
  /** Epoch ms — formatted to local time string at render. */
  readonly atMs: number;
  readonly status: MobileV2SyncEntryStatus;
  readonly retryCount: number;
  /** Server refusal the queue explains in the user's language (#2186). */
  readonly refusal?: "route_load_not_planned" | ReceivingRefusal;
}

export interface MobileV2SyncQueueScreenProps {
  readonly theme: MobileV2Theme;
  readonly queue: ReadonlyArray<MobileV2SyncEntry>;
  readonly connectivity: MobileV2SyncConnectivity;
  /** Optional epoch ms of the last successful sync; rendered into the subtitle. */
  readonly lastSyncMs: number | null;
  readonly onToggleConnectivity?: () => void;
  readonly onFlushNow?: () => void;
  /** #2200: set while the outbox holds non-retriable entries; shows "Clear dead", which confirms before clearing. */
  readonly onClearDead?: () => void;
  /** #2200: true while a clear runs. */
  readonly clearingDead?: boolean;
  readonly locale?: string;
  readonly timeZone: string | null;
  readonly style?: StyleProp<ViewStyle>;
}

interface KindMeta {
  readonly icon: MobileV2IconName;
  readonly labelKey: keyof FieldOpsStrings["outbox"]["writeKinds"];
}

const KIND_META: Readonly<Record<MobileV2SyncEntryKind, KindMeta>> = Object.freeze({
  "stop.update": Object.freeze({ icon: "pin", labelKey: "stopUpdate" }),
  "pod.commit": Object.freeze({ icon: "check", labelKey: "podCommit" }),
  "stop.failed": Object.freeze({ icon: "flag", labelKey: "stopFailed" }),
  "cash.drop": Object.freeze({ icon: "cash", labelKey: "cashDrop" }),
  "comm.send": Object.freeze({ icon: "message", labelKey: "commSend" }),
  "receive.scan": Object.freeze({ icon: "scan", labelKey: "receiveScan" }),
  other: Object.freeze({ icon: "doc", labelKey: "other" }),
});

const STATUS_TONE: Readonly<Record<MobileV2SyncEntryStatus, FxChipTone>> = Object.freeze({
  queued: "warning",
  retrying: "info",
  sent: "success",
  failed: "danger",
});

const CONNECTIVITY_META: Readonly<
  Record<MobileV2SyncConnectivity, { readonly icon: MobileV2IconName; readonly tone: AkTone }>
> = Object.freeze({
  online: Object.freeze({ icon: "cloud-check", tone: "success" }),
  syncing: Object.freeze({ icon: "sync", tone: "info" }),
  offline: Object.freeze({ icon: "wifi-off", tone: "warning" }),
});

function resolveKindMeta(kind: MobileV2SyncEntryKind): KindMeta {
  return KIND_META[kind] ?? KIND_META.other;
}

function resolveConnectivityLabel(
  connectivity: MobileV2SyncConnectivity,
  copy: FieldOpsStrings["outbox"],
): string {
  return Object.hasOwn(copy.connectivity, connectivity)
    ? copy.connectivity[connectivity]
    : copy.connectivity.offline;
}

function resolveEntryStatusLabel(
  status: string,
  copy: FieldOpsStrings["outbox"],
): string {
  return Object.hasOwn(copy.entryStatuses, status)
    ? copy.entryStatuses[status as keyof typeof copy.entryStatuses]
    : copy.entryStatuses.queued;
}

export function MobileV2SyncQueueScreen(
  props: MobileV2SyncQueueScreenProps,
): React.ReactElement {
  const { theme, queue, connectivity } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).outbox;
  const strings = getStrings(locale);
  const timeFormatter = React.useMemo(
    () => createFieldOpsTimeFormatter(displayLocale, props.timeZone),
    [displayLocale, props.timeZone],
  );
  const connectivityMeta = CONNECTIVITY_META[connectivity] ?? CONNECTIVITY_META.offline;
  const connectivityLabel = resolveConnectivityLabel(connectivity, copy);
  const connectivityHint = connectivity === "syncing"
    ? copy.syncingHint
    : connectivity === "online" ? copy.onlineHint : copy.offlineHint;
  const direction = resolveDirectionForLocale(locale);
  const text = akText(theme, direction);
  const waiting = queue.filter((entry) => entry.status !== "sent");
  const sent = queue.filter((entry) => entry.status === "sent");

  const renderEntry = (entry: MobileV2SyncEntry): React.ReactElement => {
    const meta = resolveKindMeta(entry.kind);
    const timeLabel = Number.isFinite(entry.atMs)
      ? timeFormatter.format(new Date(entry.atMs))
      : "—";
    const metaParts = [
      isolateFieldOpsValue(entry.stopId),
      isolateFieldOpsValue(timeLabel),
      ...(entry.retryCount > 0 && entry.status !== "sent"
        ? [copy.retryCount.replace("{count}", () => formatMobileV2Number(entry.retryCount, displayLocale))]
        : []),
    ];
    return (
      <AkRow
        key={entry.id}
        theme={theme}
        dir={direction}
        leading={<AkTile theme={theme} size={36} icon={meta.icon} />}
        title={copy.writeKinds[meta.labelKey]}
        sub={metaParts.join(" · ")}
        below={entry.refusal === undefined ? undefined : (
          <Text style={text.sub}>
            {entry.refusal === "route_load_not_planned"
              ? strings.actionFeedback.routeLoadClosedDetail
              : receivingRefusalText(entry.refusal, strings)}
          </Text>
        )}
        right={(
          <FxChip theme={theme} tone={STATUS_TONE[entry.status] ?? "neutral"}>
            {resolveEntryStatusLabel(entry.status, copy)}
          </FxChip>
        )}
      />
    );
  };

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={AK_SCREEN}>
        <AkGroup theme={theme}>
          <View
            accessible={props.onToggleConnectivity === undefined}
            accessibilityLabel={copy.connectivityStatusA11y.replace("{status}", () => connectivityLabel)}
          >
            <AkRow
              theme={theme}
              dir={direction}
              icon={connectivityMeta.icon}
              tone={connectivityMeta.tone}
              title={connectivityLabel}
              sub={connectivityHint}
              chevron={false}
              onPress={props.onToggleConnectivity}
              accessibilityLabel={copy.toggleConnectivityA11y.replace("{status}", () => connectivityLabel)}
            />
          </View>
        </AkGroup>

        {queue.length === 0 ? (
          <FxCol gap={10} style={{ alignItems: "center", paddingVertical: 32 }}>
            <AkTile theme={theme} size={48} icon="cloud-check" tone="success" />
            <Text style={text.title}>{copy.emptyTitle}</Text>
            <Text style={{ ...text.sub, textAlign: "center" }}>{copy.emptySyncedBody}</Text>
          </FxCol>
        ) : null}
        {waiting.length > 0 ? <AkGroup theme={theme}>{waiting.map(renderEntry)}</AkGroup> : null}
        {sent.length > 0 ? <AkLabel theme={theme} dir={direction}>{copy.sentHeading}</AkLabel> : null}
        {sent.length > 0 ? <AkGroup theme={theme}>{sent.map(renderEntry)}</AkGroup> : null}
        {waiting.length > 0 ? <AkNote theme={theme} dir={direction}>{copy.refusedHint}</AkNote> : null}
        {props.onClearDead !== undefined ? (
          <FxButton
            theme={theme}
            variant="outline-danger"
            size="md"
            full
            icon="x"
            onPress={props.onClearDead}
            disabled={props.clearingDead === true}
            accessibilityLabel={copy.clearDead}
            testID="mobile-v2-sync-queue-clear-dead"
          >
            {copy.clearDead}
          </FxButton>
        ) : null}
      </ScrollView>
      <AkFooter theme={theme}>
        <FxButton
          theme={theme}
          variant="primary"
          size="lg"
          full
          icon="refresh"
          onPress={props.onFlushNow}
          accessibilityLabel={copy.flushNowA11y}
        >
          {copy.flushNow}
        </FxButton>
      </AkFooter>
    </View>
  );
}
