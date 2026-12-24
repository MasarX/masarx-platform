// Mobile V2 Pre-shift Gate screen — pixel-faithful port of design source
// flow-onboard.jsx ScrPreShift. Daily/weekly readiness gate driven by
// unmet preShift requirements computed upstream from
// appConfig.preShift cadences. Each blocker tile links to its
// remediation screen (vehicle photos, cleaning, KYC, etc.).
//
// Stateless: parent supplies the resolved blockers + cadence summary
// + whether health attestation is required + current attestation
// state. The CTA flips success ↔ soft based on readiness.

import * as React from "react";
import {
  Pressable,
  ScrollView,
  Text as NativeText,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsReadbackState,
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { FxButton, FxCard, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import {
  formatFieldOpsCleaningCadence,
  formatMobileV2Number,
} from "./mobile-v2-ops-helpers";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2PreShiftBlockerSeverity = "high" | "med" | "low";

export interface MobileV2PreShiftBlocker {
  readonly id: string;
  readonly icon: MobileV2IconName;
  readonly title: string;
  readonly sub: string;
  readonly cta: string;
  readonly severity: MobileV2PreShiftBlockerSeverity;
  /** Marker that downstream remediation will route to (route key/id). */
  readonly route: string;
}

export interface MobileV2PreShiftCadenceSummary {
  /** Days between vehicle photo refreshes (e.g. 7d). */
  readonly photoCadenceDays: number;
  /**
   * Optional raw cleaning cadence in hours (0 means every shift). When supplied,
   * formatted in the active display locale via `formatFieldOpsCleaningCadence`.
   */
  readonly cleaningCadenceHours?: number;
  /**
   * Cleaning cadence label fragment: pre-formatted upstream when
   * `cleaningCadenceHours` is not supplied.
   */
  readonly cleaningCadenceLabel: string;
  /** When true, render the fit-to-drive attestation block. */
  readonly healthAttestation: boolean;
}

export interface MobileV2PreShiftReadbackCard {
  readonly passId: string;
  readonly decisionLogId: string;
  readonly shiftId: string;
  readonly state: string;
  readonly submittedAt?: string | null;
}

export interface MobileV2PreShiftGateScreenProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  /** Shift identifier (e.g. "RTE-2026-05-04-RUH-08"). */
  readonly shiftId: string;
  /** Stop count, used in the subtitle "<n> stops". */
  readonly stopCount: number;
  /** All blockers — health is filtered out and rendered inline. */
  readonly blockers: ReadonlyArray<MobileV2PreShiftBlocker>;
  readonly cadence: MobileV2PreShiftCadenceSummary;
  readonly healthOk: boolean;
  readonly onToggleHealth: (next: boolean) => void;
  readonly onOpenBlocker: (blocker: MobileV2PreShiftBlocker) => void;
  readonly onStart: () => void;
  readonly onBack?: () => void;
  readonly latestReadback?: MobileV2PreShiftReadbackCard | null;
  readonly readbackError?: string | null;
  readonly submitting?: boolean;
  /** Where to go once this shift is cleared; replaces the start button. */
  readonly nextStep?: { readonly label: string; readonly onPress: () => void };
  readonly style?: StyleProp<ViewStyle>;
}

function resolveSoftPair(
  theme: MobileV2Theme,
  severity: MobileV2PreShiftBlockerSeverity,
): { readonly bg: string; readonly fg: string } {
  switch (severity) {
    case "high":
      return { bg: theme.dangerSoft, fg: theme.danger };
    case "med":
      return { bg: theme.warningSoft, fg: theme.warning };
    case "low":
    default:
      return { bg: theme.accentSoft, fg: theme.accent };
  }
}

function formatCadenceSummary(
  cadence: MobileV2PreShiftCadenceSummary,
  displayLocale: string,
  copy: FieldOpsStrings["preShiftGateScreen"],
): string {
  const template = selectFieldOpsPluralForm(
    copy,
    "cadenceSummary",
    displayLocale,
    cadence.photoCadenceDays,
  );
  const cleaning =
    cadence.cleaningCadenceHours !== undefined
      ? formatFieldOpsCleaningCadence(cadence.cleaningCadenceHours, displayLocale)
      : cadence.cleaningCadenceLabel;
  return formatFieldOpsTemplate(
    template,
    {
      days: formatMobileV2Number(cadence.photoCadenceDays, displayLocale),
      cleaning,
    },
    displayLocale,
  );
}

function formatRemainingSteps(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["preShiftGateScreen"],
): string {
  const template = selectFieldOpsPluralForm(
    copy,
    "remainingSteps",
    displayLocale,
    count,
  );
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

export function MobileV2PreShiftGateScreen(
  props: MobileV2PreShiftGateScreenProps,
): React.ReactElement {
  const { theme, blockers, cadence, healthOk } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.preShiftGateScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const textAlign = writingDirection === "rtl" ? "right" : "left";

  // "health" is a synthetic blocker handled inline.
  const externalBlockers = blockers.filter((b) => b.id !== "health");
  const hasHealthBlocker = blockers.some((b) => b.id === "health");
  const allExternalCleared = externalBlockers.length === 0;
  const ready =
    allExternalCleared && (!hasHealthBlocker || !cadence.healthAttestation || healthOk);
  const canStart = ready && props.submitting !== true;
  const remainingCount =
    externalBlockers.length + (cadence.healthAttestation && !healthOk && hasHealthBlocker ? 1 : 0);
  const remainingStepsLabel = formatRemainingSteps(remainingCount, displayLocale, copy);
  const nextStep = ready ? props.nextStep : undefined;
  const ctaLabel = nextStep !== undefined
    ? nextStep.label
    : props.submitting
    ? copy.startingRouteCta
    : ready
      ? copy.startRouteCta
      : remainingStepsLabel;
  const ctaA11yLabel = nextStep !== undefined
    ? nextStep.label
    : props.submitting
    ? copy.startingRouteA11y
    : ready
      ? copy.startRouteCta
      : remainingStepsLabel;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      {/* App bar is rendered by the gallery / host ScreenShell via FxAppBar
          (title "Before you start", sub `Shift <shiftId> · <n> stop(s)`). */}
      <ScrollView contentContainerStyle={{ paddingBottom: 140 }}>
        <FxCol gap={12} style={{ padding: 16 }}>
          <FxCard theme={theme} soft padding={12}>
            <FxRow gap={10} align="flex-start">
              <FxIcon name="info" size={16} color={theme.muted} />
              <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                    textAlign,
                  }}
                >
                  {copy.dailyReadinessTitle}
                </Text>
                <Text
                  style={{
                    fontSize: 11.5,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    lineHeight: 17,
                    writingDirection,
                    textAlign,
                  }}
                >
                  {formatCadenceSummary(cadence, displayLocale, copy)}
                </Text>
              </FxCol>
            </FxRow>
          </FxCard>

          {/* External blockers */}
          {externalBlockers.map((b) => {
            const pair = resolveSoftPair(theme, b.severity);
            return (
              <Pressable
                key={b.id}
                onPress={() => props.onOpenBlocker(b)}
                accessibilityRole="button"
                accessibilityLabel={formatFieldOpsTemplate(
                  copy.blockerA11y,
                  { title: b.title, sub: b.sub, cta: b.cta },
                  displayLocale,
                )}
              >
                <FxCard theme={theme} padding={14}>
                  <FxRow gap={12} align="center">
                    <View
                      style={{
                        width: 42,
                        height: 42,
                        borderRadius: 11,
                        backgroundColor: pair.bg,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <FxIcon name={b.icon} size={20} color={pair.fg} stroke={2.2} />
                    </View>
                    <FxCol gap={3} style={{ flex: 1, minWidth: 0 }}>
                      <FxRow justify="space-between" align="center">
                        <Text
                          style={{
                            fontSize: 14,
                            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                            color: theme.ink,
                            fontFamily: MOBILE_V2_FONT_SANS,
                            flex: 1,
                            minWidth: 0,
                            writingDirection,
                            textAlign,
                          }}
                        >
                          {b.title}
                        </Text>
                        <FxChip
                          theme={theme}
                          dense
                          tone={b.severity === "high" ? "danger" : b.severity === "med" ? "warning" : "neutral"}
                        >
                          {copy.requiredBadge}
                        </FxChip>
                      </FxRow>
                      <Text
                        style={{
                          fontSize: 12,
                          color: theme.muted,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          writingDirection,
                          textAlign,
                        }}
                      >
                        {b.sub}
                      </Text>
                      <FxRow gap={MOBILE_V2_SPACING.md} align="center" style={{ marginTop: MOBILE_V2_SPACING.md }}>
                        <Text
                          style={{
                            fontSize: 11.5,
                            color: theme.accent,
                            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                            fontFamily: MOBILE_V2_FONT_SANS,
                            writingDirection,
                            textAlign,
                          }}
                        >
                          {b.cta}
                        </Text>
                        <FxIcon name="arrow-right" size={14} color={theme.accent} />
                      </FxRow>
                    </FxCol>
                  </FxRow>
                </FxCard>
              </Pressable>
            );
          })}

          {/* Health attestation — inline */}
          {cadence.healthAttestation ? (
            <FxCard theme={theme}>
              <FxRow gap={12} align="flex-start">
                <View
                  style={{
                    width: 42,
                    height: 42,
                    borderRadius: 11,
                    backgroundColor: theme.successSoft,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <FxIcon name="shield" size={20} color={theme.success} />
                </View>
                <FxCol gap={3} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.healthTitle}
                  </Text>
                  <Text
                    style={{
                      fontSize: 12,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      lineHeight: 18,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.healthBody}
                  </Text>
                </FxCol>
              </FxRow>
              <Pressable
                onPress={() => props.onToggleHealth(!healthOk)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: healthOk }}
                aria-checked={healthOk}
                accessibilityLabel={copy.healthConfirmA11y}
                style={{
                  flexDirection: "row",
                  gap: 10,
                  alignItems: "center",
                  marginTop: 12,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  backgroundColor: healthOk ? theme.successSoft : theme.surfaceAlt,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: healthOk ? theme.success : theme.border,
                }}
              >
                <View
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: 6,
                    backgroundColor: healthOk ? theme.success : "transparent",
                    borderWidth: 1.5,
                    borderColor: healthOk ? theme.success : theme.border,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {healthOk ? <FxIcon name="check" size={14} color="#FFFFFF" stroke={2.6} /> : null}
                </View>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: healthOk ? theme.success : theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection,
                    textAlign,
                  }}
                >
                  {copy.healthConfirmLabel}
                </Text>
              </Pressable>
            </FxCard>
          ) : null}

          {/* Already-OK summary */}
          {allExternalCleared && (!cadence.healthAttestation || healthOk) ? (
            <FxCard
              theme={theme}
              padding={16}
              style={{
                backgroundColor: theme.successSoft,
                borderColor: theme.success,
              }}
            >
              <FxRow gap={12} align="center">
                <FxIcon name="check-double" size={26} color={theme.success} />
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 14,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      color: theme.success,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.clearedTitle}
                  </Text>
                  <Text
                    style={{
                      fontSize: 12,
                      color: theme.success,
                      opacity: 0.85,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.clearedSub}
                  </Text>
                </FxCol>
              </FxRow>
            </FxCard>
          ) : null}

          {props.readbackError !== undefined && props.readbackError !== null ? (
            <FxCard
              theme={theme}
              padding={14}
              style={{
                backgroundColor: theme.dangerSoft,
                borderColor: theme.danger,
              }}
            >
              <FxRow gap={10} align="flex-start">
                <FxIcon name="alert" size={18} color={theme.danger} />
                <FxCol gap={3} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      color: theme.danger,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.confirmationNeededTitle}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11.5,
                      color: theme.danger,
                      lineHeight: 17,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {props.readbackError}
                  </Text>
                </FxCol>
              </FxRow>
            </FxCard>
          ) : props.latestReadback !== undefined && props.latestReadback !== null ? (
            <FxCard
              theme={theme}
              padding={14}
              style={{
                backgroundColor: theme.successSoft,
                borderColor: theme.success,
              }}
            >
              <FxRow gap={10} align="flex-start">
                <FxIcon name="check-double" size={18} color={theme.success} />
                <FxCol gap={4} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: 13,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      color: theme.success,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.shiftStartSavedTitle}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11.5,
                      color: theme.success,
                      lineHeight: 17,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {formatFieldOpsTemplate(
                      copy.shiftSavedState,
                      { state: formatFieldOpsReadbackState(props.latestReadback.state, strings) },
                      displayLocale,
                    )}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11,
                      color: theme.success,
                      opacity: 0.8,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign,
                    }}
                  >
                    {copy.shiftCheckRecorded}
                  </Text>
                </FxCol>
              </FxRow>
            </FxCard>
          ) : null}
        </FxCol>
      </ScrollView>

      <View
        style={{
          paddingHorizontal: 16,
          paddingTop: MOBILE_V2_SPACING["2xl"],
          paddingBottom: 14,
          borderTopColor: theme.border,
          borderTopWidth: 1,
          backgroundColor: theme.surface,
        }}
      >
        <FxButton
          theme={theme}
          variant={canStart ? "success" : "soft"}
          full
          size="lg"
          icon={canStart ? "flag" : "alert"}
          iconRight={canStart ? "arrow-right" : undefined}
          disabled={!canStart}
          onPress={() => canStart && (nextStep?.onPress ?? props.onStart)()}
          accessibilityLabel={ctaA11yLabel}
        >
          {ctaLabel}
        </FxButton>
      </View>
    </View>
  );
}
