// Reusable actor-scoped stop incident history section for FieldOps V2 (#991).
// Renders confirmed (server-verified via ui_get_route_stop_incident_readback_v1)
// and pending (awaiting server confirmation / offline) incident reports for the
// selected stop, with localized English/Arabic copy and policy-formatted numbers.

import * as React from "react";
import { Text as NativeText, View } from "react-native";

import {
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
} from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import {
  formatMobileV2StopIncidentEvidenceCount,
  formatMobileV2StopIncidentMetaLine,
  formatMobileV2StopIncidentReviewLine,
  formatMobileV2StopIncidentTypeLabel,
  type MobileV2StopIncidentHistoryState,
} from "./mobile-v2-incident-evidence";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import {
  FxButton,
  FxCard,
  FxChip,
  FxCol,
  FxRow,
  FxSectionHead,
} from "./mobile-v2-primitives";
import { createFieldOpsText } from "./mobile-v2-text";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2StopIncidentHistorySectionProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly history: MobileV2StopIncidentHistoryState;
  readonly onRefresh?: () => void;
  readonly showSectionHead?: boolean;
}

export function MobileV2StopIncidentHistorySection(
  props: MobileV2StopIncidentHistorySectionProps,
): React.ReactElement | null {
  const { theme, history } = props;
  if (history.displayState !== "error" && history.items.length === 0) {
    return null;
  }

  const locale = resolveLocaleCode(props.locale);
  const displayLocale = props.locale ?? locale;
  const direction = resolveDirectionForLocale(locale);
  const strings = getStrings(locale);
  const copy = strings.incident;
  const showHead = props.showSectionHead !== false;

  const countLabel = selectFieldOpsPluralForm(copy, "stopHistoryCount", locale, history.items.length).replace(
    "{count}",
    () => formatMobileV2Number(history.items.length, displayLocale),
  );

  return (
    <View testID="mobile-v2-stop-incident-history">
      <FxCol gap={MOBILE_V2_SPACING.lg}>
      {showHead ? (
        <FxSectionHead
          theme={theme}
          label={copy.stopHistoryHeading}
          right={
            history.items.length > 0 ? (
              <Text
                style={{
                  fontFamily: MOBILE_V2_FONT_MONO,
                  color: theme.muted,
                  fontSize: MOBILE_V2_TYPE_SIZES.label,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  writingDirection: direction,
                }}
              >
                {countLabel}
              </Text>
            ) : undefined
          }
        />
      ) : null}

      {history.displayState === "error" ? (
        <FxCard
          theme={theme}
          testID="mobile-v2-stop-incident-error"
          padding={MOBILE_V2_SPACING["2xl"]}
          style={{
            backgroundColor: theme.dangerSoft,
            borderColor: theme.danger,
          }}
        >
          <FxCol gap={MOBILE_V2_SPACING.md}>
            <FxRow gap={MOBILE_V2_SPACING.md} align="flex-start">
              <FxIcon name="alert" size={18} color={theme.danger} />
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: MOBILE_V2_TYPE_SIZES.caption,
                  color: theme.danger,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection: direction,
                }}
              >
                {copy.stopErrorNotice}
              </Text>
            </FxRow>
            {props.onRefresh !== undefined ? (
              <View>
                <FxButton
                  theme={theme}
                  variant="ghost"
                  size="sm"
                  icon="refresh"
                  disabled={history.isRefreshing}
                  onPress={props.onRefresh}
                  accessibilityLabel={copy.stopRefreshAction}
                >
                  {copy.stopRefreshAction}
                </FxButton>
              </View>
            ) : null}
          </FxCol>
        </FxCard>
      ) : null}

      {history.items.map((item) => {
        const verified =
          history.displayState === "verified" &&
          item.state === "verified" &&
          item.proof !== null;
        const proof = verified ? item.proof : null;
        return (
          <FxCard
            key={item.queueId}
            theme={theme}
            testID={`mobile-v2-stop-incident-item-${item.queueId}`}
            padding={MOBILE_V2_SPACING["2xl"]}
            style={{
              backgroundColor: verified ? theme.successSoft : theme.warningSoft,
              borderColor: verified ? theme.success : theme.warning,
            }}
          >
            <FxCol gap={MOBILE_V2_SPACING.sm}>
              <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.md}>
                <FxRow gap={MOBILE_V2_SPACING.md} align="center" style={{ flex: 1, minWidth: 0 }}>
                  <FxIcon
                    name={verified ? "check" : "clock"}
                    size={16}
                    color={verified ? theme.success : theme.warning}
                  />
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: MOBILE_V2_TYPE_SIZES.body,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection: direction,
                    }}
                  >
                    {proof !== null
                      ? formatMobileV2StopIncidentTypeLabel(proof.incidentType, strings)
                      : copy.stopPendingChip}
                  </Text>
                </FxRow>
                <FxChip theme={theme} tone={verified ? "success" : "warning"} dense>
                  {verified ? copy.stopConfirmedChip : copy.stopPendingChip}
                </FxChip>
              </FxRow>

              {proof !== null ? (
                <>
                  <Text
                    style={{
                      fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      color: theme.inkSoft,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection: direction,
                    }}
                  >
                    {proof.summary}
                  </Text>
                  <Text
                    style={{
                      fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      color: theme.inkSoft,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection: direction,
                    }}
                  >
                    {formatMobileV2StopIncidentReviewLine(proof, displayLocale, strings)}
                  </Text>
                  <Text
                    style={{
                      fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection: direction,
                    }}
                  >
                    {formatMobileV2StopIncidentMetaLine(proof, strings)}
                  </Text>
                </>
              ) : (
                <>
                  <Text
                    style={{
                      fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      color: theme.inkSoft,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection: direction,
                    }}
                  >
                    {copy.stopPendingNotice}
                  </Text>
                  <Text
                    style={{
                      fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection: direction,
                    }}
                  >
                    {formatMobileV2StopIncidentEvidenceCount(
                      item.artifactIds.length,
                      displayLocale,
                      strings,
                    )}
                  </Text>
                </>
              )}
            </FxCol>
          </FxCard>
        );
      })}

      {history.items.length > 0 &&
      history.displayState !== "error" &&
      props.onRefresh !== undefined ? (
        <View>
          <FxButton
            theme={theme}
            variant="ghost"
            size="sm"
            icon="refresh"
            disabled={history.isRefreshing}
            onPress={props.onRefresh}
            accessibilityLabel={copy.stopRefreshAction}
          >
            {copy.stopRefreshAction}
          </FxButton>
        </View>
      ) : null}
      </FxCol>
    </View>
  );
}
