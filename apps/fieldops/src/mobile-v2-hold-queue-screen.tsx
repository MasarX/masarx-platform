// Mobile V2 Hold Queue screen — pixel-faithful port of design source
// flow-network-extras.jsx ScrHold. Exceptions awaiting a decision. Each
// row card: tone-coded icon, mono parcel id + reason chip, free-form
// note, "Nm on hold" mono ribbon, and action footer (Re-induct / Return
// to merchant / Destroy). Reason metadata is data-driven (parsed from
// row.reason against a resolved registry) so new reasons can be added
// by config without UI changes.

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
import { FxButton, FxCard, FxChip, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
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

interface ReasonMeta {
  readonly icon: MobileV2IconName;
  readonly tone: FxChipTone;
}

const REASON_REGISTRY: Readonly<Record<MobileV2HoldReason, ReasonMeta>> = Object.freeze({
  addr: Object.freeze({ icon: "pin", tone: "warning" }),
  damage: Object.freeze({ icon: "alert", tone: "danger" }),
  wrong_route: Object.freeze({ icon: "route", tone: "warning" }),
  other: Object.freeze({ icon: "flag", tone: "neutral" }),
});

function resolveSoftColors(theme: MobileV2Theme, tone: FxChipTone): { bg: string; fg: string } {
  switch (tone) {
    case "danger":
      return { bg: theme.dangerSoft, fg: theme.danger };
    case "warning":
      return { bg: theme.warningSoft, fg: theme.warning };
    case "success":
      return { bg: theme.successSoft, fg: theme.success };
    case "info":
      return { bg: theme.infoSoft, fg: theme.info };
    case "accent":
      return { bg: theme.accentSoft, fg: theme.accent };
    default:
      return { bg: theme.surfaceAlt, fg: theme.muted };
  }
}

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

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["3xl"],
          rowGap: MOBILE_V2_SPACING.md,
          paddingBottom: 96,
        }}
      >
        {props.latestDecision ? (
          <FxCard theme={theme} padding={14}>
            <FxCol gap={MOBILE_V2_SPACING.sm}>
              <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.md}>
                <Text
                  style={{
                    fontSize: 10.5,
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
                  fontSize: 10.5,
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
        {items.length > 0 ? (
          items.map((h) => {
            const meta = REASON_REGISTRY[h.reason] ?? REASON_REGISTRY.other;
            const reasonLabel = resolveReasonLabel(h.reason, copy);
            const colors = resolveSoftColors(theme, meta.tone);
            return (
              <FxCard key={h.id} theme={theme} padding={0}>
                {/* Body */}
                <FxRow
                  gap={MOBILE_V2_SPACING.md}
                  align="flex-start"
                  style={{ paddingHorizontal: 14, paddingVertical: 12 }}
                >
                  <View
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 10,
                      backgroundColor: colors.bg,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FxIcon name={meta.icon} size={18} color={colors.fg} />
                  </View>
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <FxRow gap={MOBILE_V2_SPACING.sm} align="center" wrap>
                      <FxLtrText
                        style={{
                          fontSize: 10.5,
                          color: theme.muted,
                          fontFamily: MOBILE_V2_FONT_MONO,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        }}
                      >
                        {h.parcel}
                      </FxLtrText>
                      <FxChip theme={theme} tone={meta.tone} dense>
                        {reasonLabel}
                      </FxChip>
                    </FxRow>
                    <Text
                      style={{
                        fontSize: 12.5,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        marginTop: 2,
                        writingDirection,
                      }}
                    >
                      {h.note}
                    </Text>
                    <Text
                      style={{
                        fontSize: 10.5,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        marginTop: 2,
                        writingDirection,
                      }}
                    >
                      {formatFieldOpsTemplate(
                        copy.minutesOnHold,
                        { minutes: formatMobileV2Number(minutesSinceMs(h.atMs), displayLocale) },
                        displayLocale,
                      )}
                    </Text>
                  </FxCol>
                </FxRow>
                {h.canDecide === true ? (
                  <FxRow
                    gap={MOBILE_V2_SPACING.sm}
                    align="center"
                    wrap
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 10,
                      backgroundColor: theme.surfaceAlt,
                      borderTopColor: theme.border,
                      borderTopWidth: 1,
                    }}
                  >
                    <FxButton
                      theme={theme}
                      variant="soft"
                      size="sm"
                      icon="route"
                      onPress={() => props.onResolve(h.id, "requeue")}
                      accessibilityLabel={formatFieldOpsTemplate(
                        copy.reinductA11y,
                        { parcel: h.parcel },
                        displayLocale,
                      )}
                    >
                      {copy.reinduct}
                    </FxButton>
                    <FxButton
                      theme={theme}
                      variant="soft"
                      size="sm"
                      icon="arrow-left"
                      onPress={() => props.onResolve(h.id, "rto")}
                      accessibilityLabel={formatFieldOpsTemplate(
                        copy.returnToMerchantA11y,
                        { parcel: h.parcel },
                        displayLocale,
                      )}
                    >
                      {copy.returnToMerchant}
                    </FxButton>
                    <View style={{ flex: 1 }} />
                    <FxButton
                      theme={theme}
                      variant="ghost"
                      size="sm"
                      icon="x"
                      onPress={() => props.onResolve(h.id, "destroy")}
                      accessibilityLabel={formatFieldOpsTemplate(
                        copy.destroyA11y,
                        { parcel: h.parcel },
                        displayLocale,
                      )}
                    >
                      {copy.destroy}
                    </FxButton>
                  </FxRow>
                ) : null}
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
    </View>
  );
}
