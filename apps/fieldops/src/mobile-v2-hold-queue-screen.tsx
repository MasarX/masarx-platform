// Parcels on hold: why each one stopped, the usual next step for that reason,
// and the other choices behind the "more" button.

import * as React from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";

import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import {
  HkBody,
  HkCard,
  HkEmpty,
  HkList,
  HkNote,
  HkPills,
  HkRow,
  HkScreen,
  HkText as Text,
  HkTile,
  hkText,
  useHkLocale,
  type HkTone,
} from "./mobile-v2-hub-kit";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { minutesSinceMs } from "./mobile-v2-ops-helpers";
import { FxButton, FxChip, FxLtrText } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export type MobileV2HoldReason = "addr" | "damage" | "wrong_route" | "other";
export type MobileV2HoldAction = "requeue" | "rto" | "destroy";

export interface MobileV2HoldItem {
  readonly id: string;
  readonly parcel: string;
  readonly reason: MobileV2HoldReason;
  readonly note: string;
  /** False or absent when the server says the caller may only see this hold. */
  readonly canDecide?: boolean;
  /** Epoch ms when the item entered the hold queue. */
  readonly atMs: number;
}

export interface MobileV2HoldDecisionSummary {
  readonly holdId: string;
  readonly action: "reinduct" | "escalate" | "discard";
  readonly status: "resolved" | "escalated" | "discarded";
  readonly decisionLogId: string;
}

export interface MobileV2HoldScreenProps {
  readonly theme: MobileV2Theme;
  readonly items: ReadonlyArray<MobileV2HoldItem>;
  readonly onResolve: (id: string, action: MobileV2HoldAction) => void;
  readonly locale?: string;
  readonly latestDecision?: MobileV2HoldDecisionSummary | null;
  readonly resolving?: boolean;
  readonly readbackError?: string | null;
  readonly style?: StyleProp<ViewStyle>;
}

const REASON_META: Readonly<Record<MobileV2HoldReason, {
  readonly icon: MobileV2IconName;
  readonly tone: HkTone;
  readonly usual: Exclude<MobileV2HoldAction, "destroy">;
}>> = {
  addr: { icon: "pin", tone: "warning", usual: "requeue" },
  damage: { icon: "alert", tone: "danger", usual: "rto" },
  wrong_route: { icon: "split", tone: "warning", usual: "requeue" },
  other: { icon: "flag", tone: "neutral", usual: "requeue" },
};
const REASONS = Object.keys(REASON_META) as ReadonlyArray<MobileV2HoldReason>;
const reasonOf = (item: MobileV2HoldItem): MobileV2HoldReason =>
  Object.hasOwn(REASON_META, item.reason) ? item.reason : "other";

export function MobileV2HoldQueueScreen(
  props: MobileV2HoldScreenProps,
): React.ReactElement {
  const { theme, items } = props;
  const { strings, num, fill } = useHkLocale(props.locale);
  const copy = strings.holdQueueScreen;
  const text = hkText(theme);
  const [filter, setFilter] = React.useState<"all" | MobileV2HoldReason>("all");
  const [moreId, setMoreId] = React.useState<string | null>(null);
  const reasons = REASONS.filter((reason) => items.some((item) => reasonOf(item) === reason));
  // A filter whose last parcel was decided falls back to the full list.
  const active = filter !== "all" && reasons.includes(filter) ? filter : "all";
  const shown = active === "all" ? items : items.filter((item) => reasonOf(item) === active);
  const more = items.find((item) => item.id === moreId && item.canDecide === true);

  const timeOnHold = (item: MobileV2HoldItem): string => {
    const minutes = minutesSinceMs(item.atMs);
    if (minutes < 60) return fill(copy.minutesOnHold, { minutes: num(minutes) });
    const hours = Math.floor(minutes / 60);
    return hours < 48
      ? fill(copy.hoursOnHold, { hours: num(hours) })
      : fill(copy.daysOnHold, { days: num(Math.floor(hours / 24)) });
  };
  const choices = {
    requeue: { icon: "split" as const, label: copy.reinduct, a11y: copy.reinductA11y },
    rto: { icon: "undo" as const, label: copy.returnToMerchant, a11y: copy.returnToMerchantA11y },
  };
  const choose = (action: MobileV2HoldAction): void => {
    if (more === undefined) return;
    setMoreId(null);
    props.onResolve(more.id, action);
  };

  return (
    <>
      <HkScreen theme={theme} locale={props.locale} style={props.style}>
        {props.latestDecision ? (
          <HkNote theme={theme} tone="success" icon="check">
            {fill(copy.decisionSummary, { action: copy.decisionActions[props.latestDecision.action] })}
          </HkNote>
        ) : null}
        {props.resolving === true ? <HkNote theme={theme} tone="neutral" icon="clock">{copy.confirmingDecision}</HkNote> : null}
        {props.readbackError ? <HkNote theme={theme} tone="danger">{props.readbackError}</HkNote> : null}
        {items.length === 0 ? <HkEmpty theme={theme} title={copy.emptyTitle} body={copy.emptyBody} /> : null}
        {reasons.length < 2 ? null : (
          <HkPills
            theme={theme}
            scroll
            items={[
              {
                key: "all",
                label: fill(copy.filterAll, { count: num(items.length) }),
                active: active === "all",
                onPress: () => setFilter("all"),
              },
              ...reasons.map((reason) => ({
                key: reason,
                label: `${copy.reasons[reason]} ${num(items.filter((item) => reasonOf(item) === reason).length)}`,
                active: active === reason,
                onPress: () => setFilter(reason),
              })),
            ]}
          />
        )}
        {shown.map((item) => {
          const reason = reasonOf(item);
          const meta = REASON_META[reason];
          const usual = choices[meta.usual];
          return (
            <HkCard key={item.id} theme={theme}>
              <View style={{ flexDirection: "row", alignItems: "center", columnGap: 12 }}>
                <HkTile theme={theme} icon={meta.icon} tone={meta.tone} />
                <View style={{ flex: 1, minWidth: 0, rowGap: 4, alignItems: "flex-start" }}>
                  <FxLtrText style={text.value}>{item.parcel}</FxLtrText>
                  <FxChip theme={theme} tone={meta.tone} dense>{copy.reasons[reason]}</FxChip>
                </View>
                <Text style={text.sub}>{timeOnHold(item)}</Text>
              </View>
              {item.note === "" ? null : <Text style={{ ...text.sub, fontSize: 14, lineHeight: 20, color: theme.ink }}>{item.note}</Text>}
              {item.canDecide !== true ? null : (
                <View style={{ flexDirection: "row", columnGap: 8 }}>
                  <View style={{ flex: 1 }}>
                    <FxButton
                      theme={theme}
                      variant="soft"
                      full
                      icon={usual.icon}
                      disabled={props.resolving}
                      onPress={() => props.onResolve(item.id, meta.usual)}
                      accessibilityLabel={fill(usual.a11y, { parcel: item.parcel })}
                    >
                      {usual.label}
                    </FxButton>
                  </View>
                  <FxButton
                    theme={theme}
                    variant="soft"
                    icon="more"
                    disabled={props.resolving}
                    onPress={() => setMoreId(item.id)}
                    accessibilityLabel={fill(copy.moreA11y, { parcel: item.parcel })}
                  />
                </View>
              )}
            </HkCard>
          );
        })}
      </HkScreen>
      <MobileV2BottomSheet
        theme={theme}
        visible={more !== undefined}
        onClose={() => setMoreId(null)}
        title={more?.parcel ?? copy.more}
        subtitle={more === undefined ? undefined : fill(copy.moreSub, { reason: copy.reasons[reasonOf(more)], time: timeOnHold(more) })}
      >
        {more === undefined ? null : (
          <HkBody locale={props.locale}>
            <HkList theme={theme}>
              <HkRow
                theme={theme}
                lead={<HkTile theme={theme} icon={choices.rto.icon} />}
                title={copy.returnToMerchant}
                chevron
                onPress={() => choose("rto")}
                accessibilityLabel={fill(copy.returnToMerchantA11y, { parcel: more.parcel })}
              />
              <HkRow
                theme={theme}
                lead={<HkTile theme={theme} icon={choices.requeue.icon} />}
                title={copy.reinduct}
                sub={copy.reinductHint}
                chevron
                onPress={() => choose("requeue")}
                accessibilityLabel={fill(copy.reinductA11y, { parcel: more.parcel })}
              />
            </HkList>
            <HkList theme={theme}>
              <HkRow
                theme={theme}
                lead={<HkTile theme={theme} icon="x" tone="danger" />}
                title={copy.destroy}
                titleTone="danger"
                sub={copy.destroyHint}
                chevron
                onPress={() => choose("destroy")}
                accessibilityLabel={fill(copy.destroyA11y, { parcel: more.parcel })}
              />
            </HkList>
          </HkBody>
        )}
      </MobileV2BottomSheet>
    </>
  );
}
