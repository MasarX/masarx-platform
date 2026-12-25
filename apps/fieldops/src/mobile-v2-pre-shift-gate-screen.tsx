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
import { AK_SCREEN, AkCheckRow, AkFooter, AkGroup, AkLabel, AkNote, AkRow, AkTile, akText } from "./mobile-v2-account-kit";
import { FxButton, FxChip } from "./mobile-v2-primitives";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import {
  formatFieldOpsCleaningCadence,
  formatMobileV2Number,
} from "./mobile-v2-ops-helpers";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import { MOBILE_V2_FONT_SANS, MOBILE_V2_TYPE_WEIGHTS, type MobileV2Theme } from "./mobile-v2-themes";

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
  /** Every check this shift asks for, done or not; shows how far along the driver is. */
  readonly checkTotal?: number;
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
  const text = akText(theme, writingDirection);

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
  const total = Math.max(props.checkTotal ?? 0, remainingCount);
  const progress = total === 0 ? 0 : (total - remainingCount) / total;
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
      <ScrollView contentContainerStyle={AK_SCREEN}>
        <View style={{ rowGap: 8 }}>
          <AkLabel
            theme={theme}
            dir={writingDirection}
            right={props.checkTotal === undefined ? undefined : (
              <Text style={{ ...text.sub, color: theme.inkSoft }}>
                {formatFieldOpsTemplate(
                  copy.checksDone,
                  {
                    done: formatMobileV2Number(total - remainingCount, displayLocale),
                    total: formatMobileV2Number(total, displayLocale),
                  },
                  displayLocale,
                )}
              </Text>
            )}
          >
            {copy.dailyReadinessTitle}
          </AkLabel>
          {props.checkTotal === undefined ? null : (
            <View style={{ height: 4, borderRadius: 2, backgroundColor: theme.borderStrong }}>
              <View style={{ height: 4, borderRadius: 2, width: `${Math.round(progress * 100)}%`, backgroundColor: theme.accent }} />
            </View>
          )}
        </View>

        {externalBlockers.map((b) => (
          <AkGroup key={b.id} theme={theme}>
            <AkRow
              theme={theme}
              dir={writingDirection}
              leading={<AkTile theme={theme} size={44} icon={b.icon} tone={b.severity === "high" ? "danger" : b.severity === "med" ? "warning" : "accent"} />}
              title={b.title}
              sub={b.sub}
              below={(
                <Text
                  style={{
                    ...text.sub,
                    marginTop: 4,
                    color: theme.accent,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  }}
                >
                  {b.cta}
                </Text>
              )}
              right={<FxChip theme={theme} tone={b.severity === "high" ? "danger" : "warning"}>{copy.requiredBadge}</FxChip>}
              onPress={() => props.onOpenBlocker(b)}
              accessibilityLabel={formatFieldOpsTemplate(
                copy.blockerA11y,
                { title: b.title, sub: b.sub, cta: b.cta },
                displayLocale,
              )}
            />
          </AkGroup>
        ))}

        {cadence.healthAttestation ? (
          <AkGroup theme={theme}>
            <AkCheckRow
              theme={theme}
              dir={writingDirection}
              title={copy.healthTitle}
              sub={copy.healthBody}
              checked={healthOk}
              onPress={() => props.onToggleHealth(!healthOk)}
              accessibilityLabel={copy.healthConfirmA11y}
            />
          </AkGroup>
        ) : null}

        {props.readbackError !== undefined && props.readbackError !== null ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="danger">{props.readbackError}</AkNote>
        ) : props.latestReadback !== undefined && props.latestReadback !== null ? (
          <AkNote theme={theme} dir={writingDirection} icon="check-double" tone="success">
            {formatFieldOpsTemplate(
              copy.shiftSavedState,
              { state: formatFieldOpsReadbackState(props.latestReadback.state, strings) },
              displayLocale,
            )}
          </AkNote>
        ) : allExternalCleared && (!cadence.healthAttestation || healthOk) ? (
          <AkNote theme={theme} dir={writingDirection} icon="check-double" tone="success">{copy.clearedTitle}</AkNote>
        ) : null}

        <Text style={text.sub}>{formatCadenceSummary(cadence, displayLocale, copy)}</Text>
      </ScrollView>

      <AkFooter theme={theme}>
        <FxButton
          theme={theme}
          variant={canStart ? "primary" : "soft"}
          full
          size="lg"
          icon={ready ? undefined : "alert"}
          iconRight={canStart ? "chevron-right" : undefined}
          disabled={!canStart}
          onPress={() => canStart && (nextStep?.onPress ?? props.onStart)()}
          accessibilityLabel={ctaA11yLabel}
        >
          {ctaLabel}
        </FxButton>
      </AkFooter>
    </View>
  );
}
