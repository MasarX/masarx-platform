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
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { FxButton, FxCard, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import {
  resolveFxButtonGeometry,
  resolveFxChipColors,
  type FxChipTone,
} from "./mobile-v2-primitives-styles";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { formatMobileV2Number, isolateFieldOpsValue } from "./mobile-v2-ops-helpers";
import { createFieldOpsText } from "./mobile-v2-text";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_DIMENSIONS,
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2SyncEntryKind =
  | "stop.update"
  | "pod.commit"
  | "stop.failed"
  | "cash.drop"
  | "comm.send"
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
  other: Object.freeze({ icon: "doc", labelKey: "other" }),
});

const STATUS_TONE: Readonly<Record<MobileV2SyncEntryStatus, FxChipTone>> = Object.freeze({
  queued: "warning",
  retrying: "info",
  sent: "success",
  failed: "danger",
});

const CONNECTIVITY_META: Readonly<
  Record<MobileV2SyncConnectivity, { readonly icon: MobileV2IconName; readonly tone: FxChipTone }>
> = Object.freeze({
  online: Object.freeze({ icon: "cloud-check", tone: "success" }),
  syncing: Object.freeze({ icon: "sync", tone: "info" }),
  offline: Object.freeze({ icon: "wifi-off", tone: "neutral" }),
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
  const timeFormatter = React.useMemo(
    () => createFieldOpsTimeFormatter(displayLocale, props.timeZone),
    [displayLocale, props.timeZone],
  );
  const isOnline = connectivity === "online";
  const connectivityMeta = CONNECTIVITY_META[connectivity] ?? CONNECTIVITY_META.offline;
  const connectivityLabel = resolveConnectivityLabel(connectivity, copy);
  const statusColors = resolveFxChipColors(theme, connectivityMeta.tone);
  const statusGeom = resolveFxButtonGeometry("sm");

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
          rowGap: MOBILE_V2_SPACING["3xl"],
          paddingBottom: 96,
        }}
      >
        {/* In-body header stripped — the gallery / host ScreenShell now
            renders the title ("Sync queue") and subtitle (pending + last
            synced) via FxAppBar. */}

        {/* Connectivity controls */}
        <FxRow gap={MOBILE_V2_SPACING.lg} align="center">
          {props.onToggleConnectivity !== undefined ? (
            <FxButton
              theme={theme}
              variant={isOnline ? "success" : "ghost"}
              size="sm"
              icon={connectivityMeta.icon}
              onPress={props.onToggleConnectivity}
              accessibilityLabel={copy.toggleConnectivityA11y.replace("{status}", () => connectivityLabel)}
            >
              {connectivityLabel}
            </FxButton>
          ) : (
            <View
              accessible
              accessibilityLabel={copy.connectivityStatusA11y.replace("{status}", () => connectivityLabel)}
              style={{
                backgroundColor: statusColors.background,
                borderColor: statusColors.border,
                borderWidth: 1,
                borderRadius: statusGeom.borderRadius,
                height: statusGeom.height,
                paddingHorizontal: statusGeom.paddingHorizontal,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                columnGap: statusGeom.gap,
                alignSelf: "flex-start",
              }}
            >
              <FxIcon name={connectivityMeta.icon} size={statusGeom.iconSize} color={statusColors.foreground} />
              <Text
                style={{
                  color: statusColors.foreground,
                  fontSize: statusGeom.fontSize,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                }}
              >
                {connectivityLabel}
              </Text>
            </View>
          )}
          <FxButton
            theme={theme}
            variant="primary"
            size="sm"
            icon="sync"
            onPress={props.onFlushNow}
            accessibilityLabel={copy.flushNowA11y}
          >
            {copy.flushNow}
          </FxButton>
        </FxRow>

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

        {/* Empty state or stacked list */}
        {queue.length === 0 ? (
          <FxCard theme={theme} padding={20}>
            <FxCol gap={MOBILE_V2_SPACING.lg} style={{ alignItems: "center" }}>
              <View
                style={{
                  width: 56,
                  height: 56,
                  borderRadius: 14,
                  backgroundColor: theme.successSoft,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <FxIcon name="cloud-check" size={28} color={theme.success} />
              </View>
              <Text
                style={{
                  fontSize: 15,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {copy.emptyTitle}
              </Text>
              <Text
                style={{
                  fontSize: 12,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  textAlign: "center",
                }}
              >
                {copy.emptySyncedBody}
              </Text>
            </FxCol>
          </FxCard>
        ) : (
          <View
            style={{
              backgroundColor: theme.border,
              borderRadius: 14,
              overflow: "hidden",
              rowGap: 1,
            }}
          >
            {queue.map((entry) => {
              const meta = resolveKindMeta(entry.kind);
              const tone = STATUS_TONE[entry.status] ?? "neutral";
              const timeLabel = Number.isFinite(entry.atMs)
                ? timeFormatter.format(new Date(entry.atMs))
                : "—";
              const metaParts = [
                isolateFieldOpsValue(entry.stopId),
                isolateFieldOpsValue(timeLabel),
                ...(entry.retryCount > 0
                  ? [copy.retryCount.replace("{count}", () => formatMobileV2Number(entry.retryCount, displayLocale))]
                  : []),
              ];
              return (
                <View
                  key={entry.id}
                  style={{
                    backgroundColor: theme.surface,
                    paddingHorizontal: 14,
                    paddingVertical: 12,
                    flexDirection: "row",
                    alignItems: "center",
                    columnGap: MOBILE_V2_SPACING.xl,
                  }}
                >
                  <View
                    style={{
                      width: MOBILE_V2_DIMENSIONS.iconDisk,
                      height: MOBILE_V2_DIMENSIONS.iconDisk,
                      borderRadius: 9,
                      backgroundColor: theme.accentSoft,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FxIcon name={meta.icon} size={16} color={theme.accent} />
                  </View>
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                      }}
                    >
                      {copy.writeKinds[meta.labelKey]}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_MONO,
                      }}
                    >
                      {metaParts.join(" · ")}
                    </Text>
                  </FxCol>
                  <FxChip theme={theme} tone={tone} dense>
                    {resolveEntryStatusLabel(entry.status, copy)}
                  </FxChip>
                </View>
              );
            })}
          </View>
        )}
      </ScrollView>
    </View>
  );
}
