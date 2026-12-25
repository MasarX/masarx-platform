// Mobile V2 Hold Queue screen: parcels waiting for a decision. Each card shows
// why the parcel is held, how long, and the usual decision for that reason; the
// "more" button opens a sheet with every decision.

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { FxButton, FxCard, FxChip, FxChipButton, FxCol, FxIconButton, FxIconTile, FxListCard, FxListRow, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";
import {
  formatMobileV2Number,
  minutesSinceMs,
  shortFieldOpsId,
} from "./mobile-v2-ops-helpers";

const Text = createFieldOpsText(NativeText);

export type MobileV2HoldReason = "addr" | "damage" | "wrong_route" | "other";
export type MobileV2HoldAction = "requeue" | "rto" | "destroy";

export interface MobileV2HoldItem {
  readonly id: string;
  readonly parcel: string;
  readonly reason: MobileV2HoldReason;
  readonly note: string;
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

interface ReasonMeta {
  readonly icon: MobileV2IconName;
  readonly tone: FxChipTone;
}

const REASON_REGISTRY: Readonly<Record<MobileV2HoldReason, ReasonMeta>> = Object.freeze({
  addr: Object.freeze({ icon: "pin", tone: "warning" }),
  damage: Object.freeze({ icon: "alert", tone: "danger" }),
  wrong_route: Object.freeze({ icon: "sort-bay", tone: "warning" }),
  other: Object.freeze({ icon: "flag", tone: "neutral" }),
});

function formatDecisionAction(
  action: MobileV2HoldDecisionSummary["action"],
  copy: FieldOpsStrings["holdQueueScreen"],
): string {
  if (action === "reinduct") return copy.decisionActions.reinduct;
  if (action === "escalate") return copy.decisionActions.escalate;
  return copy.decisionActions.discard;
}

function formatDecisionStatus(
  status: MobileV2HoldDecisionSummary["status"],
  copy: FieldOpsStrings["holdQueueScreen"],
): string {
  if (Object.hasOwn(copy.decisionStatuses, status)) {
    return copy.decisionStatuses[status];
  }
  return copy.decisionStatuses.resolved;
}

function resolveReasonLabel(
  reason: MobileV2HoldReason,
  copy: FieldOpsStrings["holdQueueScreen"],
): string {
  if (Object.hasOwn(copy.reasons, reason)) {
    return copy.reasons[reason];
  }
  return copy.reasons.other;
}

function shortHoldDecisionId(value: string): string {
  return shortFieldOpsId(value.trim());
}

export function MobileV2HoldQueueScreen(
  props: MobileV2HoldScreenProps,
): React.ReactElement {
  const { theme, items } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).holdQueueScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const [reasonFilter, setReasonFilter] = React.useState<MobileV2HoldReason | null>(null);
  const [moreId, setMoreId] = React.useState<string | null>(null);

  const holdReason = (h: MobileV2HoldItem): MobileV2HoldReason =>
    Object.hasOwn(REASON_REGISTRY, h.reason) ? h.reason : "other";
  const reasons = (Object.keys(REASON_REGISTRY) as MobileV2HoldReason[]).filter((reason) => items.some((h) => holdReason(h) === reason));
  // The filter clears itself once its last parcel is decided.
  const activeReason = reasonFilter !== null && reasons.length > 1 && reasons.includes(reasonFilter) ? reasonFilter : null;
  const more = items.find((h) => h.id === moreId) ?? null;
  const heldFor = (h: MobileV2HoldItem, template: string): string =>
    formatFieldOpsTemplate(template, { minutes: formatMobileV2Number(minutesSinceMs(h.atMs), displayLocale) }, displayLocale);
  /** The two reversible decisions, the usual one for this hold reason first. */
  const decisionsFor = (h: MobileV2HoldItem) => {
    const sorting = { action: "requeue", icon: "sort-bay", label: copy.reinduct, hint: copy.reinductHint, a11y: copy.reinductA11y } as const;
    const merchant = { action: "rto", icon: "undo", label: copy.returnToMerchant, hint: copy.returnToMerchantHint, a11y: copy.returnToMerchantA11y } as const;
    return h.reason === "damage" ? ([merchant, sorting] as const) : ([sorting, merchant] as const);
  };
  const decide = (id: string, action: MobileV2HoldAction): void => {
    setMoreId(null);
    props.onResolve(id, action);
  };

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
          rowGap: MOBILE_V2_SPACING["2xl"],
          paddingBottom: 96,
        }}
      >
        {props.latestDecision ? (
          <FxCard theme={theme} padding={14}>
            <FxCol gap={MOBILE_V2_SPACING.sm}>
              <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.md}>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    textTransform: "uppercase",
                    writingDirection,
                  }}
                >
                  {copy.latestDecisionSaved}
                </Text>
                <FxChip
                  theme={theme}
                  tone={props.latestDecision.status === "discarded" ? "warning" : "success"}
                  dense
                >
                  {formatDecisionStatus(props.latestDecision.status, copy)}
                </FxChip>
              </FxRow>
              <Text
                style={{
                  fontSize: 13,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  writingDirection,
                }}
              >
                {formatFieldOpsTemplate(
                  copy.decisionSummary,
                  {
                    action: formatDecisionAction(props.latestDecision.action, copy),
                    holdId: shortHoldDecisionId(props.latestDecision.holdId),
                  },
                  displayLocale,
                )}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  writingDirection,
                }}
              >
                {formatFieldOpsTemplate(
                  copy.decisionRef,
                  {
                    decisionId: shortHoldDecisionId(props.latestDecision.decisionLogId),
                  },
                  displayLocale,
                )}
              </Text>
            </FxCol>
          </FxCard>
        ) : null}
        {props.resolving === true ? (
          <FxCard theme={theme} padding={14}>
            <Text
              style={{
                fontSize: 12,
                color: theme.muted,
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {copy.confirmingDecision}
            </Text>
          </FxCard>
        ) : null}
        {props.readbackError ? (
          <FxCard theme={theme} padding={14}>
            <Text
              style={{
                fontSize: 12,
                color: theme.danger,
                fontFamily: MOBILE_V2_FONT_SANS,
                writingDirection,
              }}
            >
              {props.readbackError}
            </Text>
          </FxCard>
        ) : null}
        {reasons.length > 1 ? (
          <FxRow gap={MOBILE_V2_SPACING.lg} wrap>
            {([null, ...reasons] as const).map((reason) => {
              const count = reason === null ? items.length : items.filter((h) => holdReason(h) === reason).length;
              const label = `${reason === null ? copy.all : resolveReasonLabel(reason, copy)} ${formatMobileV2Number(count, displayLocale)}`;
              return (
                <FxChipButton
                  key={reason ?? "all"}
                  theme={theme}
                  selectable
                  active={activeReason === reason}
                  onPress={() => setReasonFilter(reason)}
                  label={label}
                  accessibilityLabel={label}
                />
              );
            })}
          </FxRow>
        ) : null}
        {items.length > 0 ? (
          items.filter((h) => activeReason === null || holdReason(h) === activeReason).map((h) => {
            const meta = REASON_REGISTRY[holdReason(h)];
            const [main] = decisionsFor(h);
            return (
              <FxCard key={h.id} theme={theme}>
                <FxCol gap={MOBILE_V2_SPACING.xl}>
                  <FxRow gap={MOBILE_V2_SPACING.xl} align="center">
                    <FxIconTile theme={theme} icon={meta.icon} tone={meta.tone} />
                    <FxCol gap={MOBILE_V2_SPACING.sm} style={{ flex: 1, minWidth: 0, alignItems: "flex-start" }}>
                      <FxLtrText
                        style={{
                          fontSize: 15,
                          color: theme.ink,
                          fontFamily: MOBILE_V2_FONT_MONO,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        }}
                      >
                        {h.parcel}
                      </FxLtrText>
                      <FxChip theme={theme} tone={meta.tone}>
                        {resolveReasonLabel(h.reason, copy)}
                      </FxChip>
                    </FxCol>
                    <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
                      {heldFor(h, copy.minutesHeld)}
                    </Text>
                  </FxRow>
                  <Text
                    style={{
                      fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                    }}
                  >
                    {h.note}
                  </Text>
                  <FxRow gap={MOBILE_V2_SPACING.lg}>
                    <FxButton
                      theme={theme}
                      variant="soft"
                      icon={main.icon}
                      onPress={() => props.onResolve(h.id, main.action)}
                      accessibilityLabel={formatFieldOpsTemplate(main.a11y, { parcel: h.parcel }, displayLocale)}
                      style={{ flex: 1 }}
                    >
                      {main.label}
                    </FxButton>
                    <FxIconButton
                      icon="more"
                      iconSize={20}
                      slot={46}
                      tile={{ backgroundColor: theme.surfaceAlt, borderColor: theme.borderStrong, borderRadius: MOBILE_V2_RADII.button }}
                      color={theme.ink}
                      accessibilityLabel={formatFieldOpsTemplate(copy.moreA11y, { parcel: h.parcel }, displayLocale)}
                      onPress={() => setMoreId(h.id)}
                    />
                  </FxRow>
                </FxCol>
              </FxCard>
            );
          })
        ) : (
          <FxCard theme={theme} padding={20}>
            <FxCol gap={MOBILE_V2_SPACING.md} style={{ alignItems: "center" }}>
              <View
                style={{
                  width: 48,
                  height: 48,
                  borderRadius: 14,
                  backgroundColor: theme.successSoft,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <FxIcon name="check" size={22} color={theme.success} />
              </View>
              <Text
                style={{
                  fontSize: 14,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection,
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
                  writingDirection,
                }}
              >
                {copy.emptyBody}
              </Text>
            </FxCol>
          </FxCard>
        )}
      </ScrollView>
      {more !== null ? (
        <MobileV2BottomSheet
          theme={theme}
          visible
          onClose={() => setMoreId(null)}
          title={more.parcel}
          subtitle={`${resolveReasonLabel(more.reason, copy)}${locale === "ar" ? "، " : ", "}${heldFor(more, copy.minutesOnHold)}`}
        >
          <FxCol gap={MOBILE_V2_SPACING["3xl"]}>
            <FxListCard theme={theme}>
              {decisionsFor(more).map((d) => (
                <FxListRow
                  key={d.action}
                  theme={theme}
                  icon={d.icon}
                  title={d.label}
                  sub={d.hint}
                  chevron
                  accessibilityLabel={formatFieldOpsTemplate(d.a11y, { parcel: more.parcel }, displayLocale)}
                  onPress={() => decide(more.id, d.action)}
                />
              ))}
            </FxListCard>
            <FxListCard theme={theme}>
              <FxListRow
                theme={theme}
                icon="x"
                tone="danger"
                title={copy.destroy}
                titleTone="danger"
                sub={copy.destroyHint}
                chevron
                accessibilityLabel={formatFieldOpsTemplate(copy.destroyA11y, { parcel: more.parcel }, displayLocale)}
                onPress={() => decide(more.id, "destroy")}
              />
            </FxListCard>
          </FxCol>
        </MobileV2BottomSheet>
      ) : null}
    </View>
  );
}
