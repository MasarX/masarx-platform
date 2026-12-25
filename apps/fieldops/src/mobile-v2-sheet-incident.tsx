// Mobile V2 Incident sheet: call for help first, then pick what happened and
// fill what that type needs. The types, what they need and the emergency numbers
// come from the server's incident policy.

import * as React from "react";
import {
  Pressable,
  Text as NativeText,
  TextInput,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { FxButton, FxCard, FxChip, FxCol, FxListCard, FxListRow, FxRow, FxSectionHead } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { MobileV2ListStateView } from "./mobile-v2-list-state-view";
import { isMobileV2IncidentReady } from "./mobile-v2-sheet-readiness";
// Incident-type contract lives in the RN-free `mobile-v2-incident-types`
// module so the RPC hooks layer + this sheet share one definition.
// Re-exported here for backward compatibility with existing importers.
import type {
  MobileV2IncidentNeed,
  MobileV2IncidentType,
} from "./mobile-v2-incident-types";
import type { MobileV2IncidentReadback } from "./mobile-v2-rpc-hooks";
import {
  formatFieldOpsSubmittedTime,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import {
  formatMobileV2Number,
  isolateFieldOpsValue,
  shortFieldOpsId,
} from "./mobile-v2-ops-helpers";
import {
  MOBILE_V2_INCIDENT_EVIDENCE_MAX_ITEMS,
  formatMobileV2StopIncidentOptionLabel,
  type MobileV2IncidentEvidenceArtifact,
  type MobileV2IncidentPhotoCapture,
  type MobileV2StopIncidentHistoryState,
} from "./mobile-v2-incident-evidence";
import { MobileV2StopIncidentHistorySection } from "./mobile-v2-stop-incident-history";

export type {
  MobileV2IncidentNeed,
  MobileV2IncidentSeverity,
  MobileV2IncidentType,
} from "./mobile-v2-incident-types";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2IncidentSheetProps {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly timeZone: string | null;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly types: ReadonlyArray<MobileV2IncidentType>;
  readonly selectedTypeId: string | null;
  readonly photoCaptured: boolean;
  readonly statement: string;
  readonly onSelectType: (id: string) => void;
  readonly onTogglePhoto: (capture?: MobileV2IncidentPhotoCapture) => void | Promise<void>;
  readonly onStatementChange: (next: string) => void;
  readonly onSubmit: () => void;
  /** Opens the phone's dialer; the call buttons show only with it. */
  readonly onCall?: (phone: string) => void;
  readonly submitting?: boolean;
  readonly photoCaptureElement?: React.ReactNode;
  readonly captureBusy?: boolean;
  readonly captureError?: string | null;
  readonly evidenceArtifacts?: ReadonlyArray<MobileV2IncidentEvidenceArtifact>;
  readonly maxEvidenceItems?: number;
  readonly onRemoveEvidence?: (artifactId: string) => void;
  readonly stopTrackingCode?: string | null;
  readonly stopIncidentHistory?: MobileV2StopIncidentHistoryState | null;
  readonly onRefreshStopIncidents?: () => void;
  readonly latestIncident?: MobileV2IncidentReadback | null;
  readonly readbackError?: string | null;
  /** #600: the live type read's state; the picker shows loading or error-with-retry instead of a list. */
  readonly typesState?: {
    readonly isLoading: boolean;
    readonly isError: boolean;
    readonly errorMessage: string;
    readonly retryLabel: string;
    readonly onRetry: () => void;
  };
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * #600: the type picker's read state. The database contract always
 * returns types, so a settled empty registry is an error with a retry.
 */
export function resolveMobileV2IncidentTypesState(input: {
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly count: number | undefined;
  readonly errorMessage: string;
  readonly emptyMessage: string;
  readonly retryLabel: string;
  readonly onRetry: () => void;
}): NonNullable<MobileV2IncidentSheetProps["typesState"]> {
  const empty = !input.isError && input.count === 0;
  return {
    isLoading: input.isLoading,
    isError: input.isError || empty,
    errorMessage: empty ? input.emptyMessage : input.errorMessage,
    retryLabel: input.retryLabel,
    onRetry: input.onRetry,
  };
}

// The labels the server's default policy ships with. A type still carrying its default
// shows this app's own words; a label the tenant changed is shown as written.
const DEFAULT_POLICY_LABELS: Readonly<Record<string, string>> = {
  collision: "Vehicle collision",
  medical: "Medical emergency",
  theft: "Theft / robbery",
  damage: "Vehicle damage (no incident)",
  complaint: "Customer complaint",
  breakdown: "Vehicle breakdown",
};

function incidentTypeLabel(
  type: MobileV2IncidentType,
  strings: FieldOpsStrings,
): string {
  const localized: Readonly<Record<string, string>> = strings.incident.types;
  if (DEFAULT_POLICY_LABELS[type.id] === type.label) {
    return localized[type.id] ?? type.label;
  }
  return formatMobileV2StopIncidentOptionLabel(type, strings);
}



function incidentNeedLabel(
  need: MobileV2IncidentNeed,
  copy: FieldOpsStrings["incident"],
): string {
  const localized: Readonly<Record<string, string>> = copy.needs;
  return Object.hasOwn(localized, need) ? localized[need]! : need.replace("_", " ");
}

function incidentSeverityLabel(
  severity: string,
  copy: FieldOpsStrings["incident"],
): string {
  const key = severity.trim().toLowerCase();
  const localized: Readonly<Record<string, string>> = copy.severities;
  return Object.hasOwn(localized, key) ? localized[key]! : isolateFieldOpsValue(severity);
}

export function MobileV2IncidentSheet(
  props: MobileV2IncidentSheetProps,
): React.ReactElement {
  const { theme, types } = props;
  const locale = resolveLocaleCode(props.locale);
  const displayLocale = props.locale || locale;
  const direction = resolveDirectionForLocale(locale);
  const strings = getStrings(locale);
  const copy = strings.incident;
  const picked = types.find((x) => x.id === props.selectedTypeId);
  const latestIncidentType = types.find((x) => x.id === props.latestIncident?.typeId);
  const reqPhoto = picked?.needs.includes("photo") ?? false;
  const reqStatement = picked?.needs.includes("statement") ?? false;
  const evidenceArtifacts = props.evidenceArtifacts ?? [];
  const maxEvidenceItems = props.maxEvidenceItems ?? MOBILE_V2_INCIDENT_EVIDENCE_MAX_ITEMS;
  const hasPhoto = props.photoCaptured || evidenceArtifacts.length > 0;
  const ready = isMobileV2IncidentReady({
    types,
    selectedTypeId: props.selectedTypeId,
    photoCaptured: hasPhoto,
    statement: props.statement,
  });
  const busy = props.submitting === true || props.captureBusy === true;
  const subtitle = props.stopTrackingCode
    ? copy.stopSubtitle.replace("{stop}", () => isolateFieldOpsValue(props.stopTrackingCode!))
    : copy.subtitle;
  const latestIncident = props.latestIncident ?? null;
  const latestTypeLabel = latestIncident === null
    ? ""
    : latestIncidentType !== undefined
      ? incidentTypeLabel(latestIncidentType, strings)
      : Object.hasOwn(copy.types, latestIncident.typeId)
        ? copy.types[latestIncident.typeId as keyof typeof copy.types]
        : isolateFieldOpsValue(latestIncident.typeId);
  const latestSeverityLine = latestIncident === null
    ? ""
    : copy.severityLine
      .replace("{type}", () => latestTypeLabel)
      .replace("{severity}", () => incidentSeverityLabel(latestIncident.severity, copy));
  const latestReceiptMeta = latestIncident === null
    ? ""
    : copy.receiptMeta
      .replace("{incident}", () => isolateFieldOpsValue(shortFieldOpsId(latestIncident.incidentId)))
      .replace("{decision}", () => isolateFieldOpsValue(shortFieldOpsId(latestIncident.decisionLogId)))
      .replace("{time}", () => isolateFieldOpsValue(formatFieldOpsSubmittedTime(latestIncident.submittedAt, displayLocale, props.timeZone)));

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      subtitle={subtitle}
      style={props.style}
      primary={
        picked !== undefined ? (
          <FxButton
            theme={theme}
            variant={ready ? "danger" : "soft"}
            full
            size="lg"
            icon="alert"
            disabled={!ready || busy}
            onPress={props.onSubmit}
            accessibilityLabel={copy.submitAccessibilityLabel}
          >
            {props.submitting === true
              ? copy.submitting
              : ready
              ? picked.severity === "high"
                ? copy.submitHighCta
                : copy.submitCta
              : copy.completeRequired}
          </FxButton>
        ) : undefined
      }
    >
      {props.onCall !== undefined && types.some((type) => type.needs.includes("call_112")) ? (
        <FxButton
          theme={theme}
          variant="outline-danger"
          size="lg"
          full
          icon="phone"
          onPress={() => props.onCall!("112")}
          style={{ marginBottom: MOBILE_V2_SPACING["2xl"] }}
        >
          {copy.emergencyCall.replace("{number}", () => isolateFieldOpsValue("112", locale))}
        </FxButton>
      ) : null}
      <MobileV2ListStateView
        theme={theme}
        locale={props.locale}
        isLoading={props.typesState?.isLoading ?? false}
        isError={props.typesState?.isError ?? false}
        errorMessage={props.typesState?.errorMessage}
        retryLabel={props.typesState?.retryLabel}
        onRetry={props.typesState?.onRetry}
      >
      <FxListCard theme={theme}>
        {types.map((i) => {
          const selected = props.selectedTypeId === i.id;
          const typeLabel = incidentTypeLabel(i, strings);
          const needs = i.needs.map((n) => incidentNeedLabel(n, copy)).join(locale === "ar" ? "، " : ", ");
          return (
            <FxListRow
              key={i.id}
              theme={theme}
              icon={i.icon}
              tone={i.severity === "high" ? "danger" : i.severity === "med" ? "warning" : "neutral"}
              title={typeLabel}
              sub={needs.charAt(0).toUpperCase() + needs.slice(1)}
              selected={selected}
              chevron={!selected}
              accessibilityLabel={copy.selectTypeAccessibilityLabel.replace("{type}", () => typeLabel)}
              onPress={() => props.onSelectType(i.id)}
            />
          );
        })}
      </FxListCard>
      </MobileV2ListStateView>

      {/* Detail / required-fields panel — only shown after a type is picked */}
      {props.readbackError ? (
        <FxCard
          theme={theme}
          padding={MOBILE_V2_SPACING["2xl"]}
          style={{
            backgroundColor: theme.dangerSoft,
            borderColor: theme.danger,
            marginTop: MOBILE_V2_SPACING["2xl"],
          }}
        >
          <FxRow gap={MOBILE_V2_SPACING.md} align="flex-start">
            <FxIcon name="alert" size={18} color={theme.danger} />
            <FxCol gap={3} style={{ flex: 1, minWidth: 0 }}>
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.body,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  color: theme.danger,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection: direction,
                }}
              >
                {copy.savedConfirming}
              </Text>
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.caption,
                  color: theme.danger,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection: direction,
                }}
              >
                {props.readbackError}
              </Text>
            </FxCol>
          </FxRow>
        </FxCard>
      ) : null}

      {props.stopIncidentHistory !== null && props.stopIncidentHistory !== undefined ? (
        <View style={{ marginTop: MOBILE_V2_SPACING["2xl"] }}>
          <MobileV2StopIncidentHistorySection
            theme={theme}
            locale={props.locale}
            history={props.stopIncidentHistory}
            onRefresh={props.onRefreshStopIncidents}
          />
        </View>
      ) : null}

      {latestIncident !== null ? (
        <FxCard
          theme={theme}
          testID="mobile-v2-incident-latest-receipt"
          padding={MOBILE_V2_SPACING["2xl"]}
          style={{
            backgroundColor: theme.successSoft,
            borderColor: theme.success,
            marginTop: MOBILE_V2_SPACING["2xl"],
          }}
        >
          <FxRow gap={MOBILE_V2_SPACING.md} align="flex-start">
            <FxIcon name="check" size={18} color={theme.success} />
            <FxCol gap={3} style={{ flex: 1, minWidth: 0 }}>
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.body,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection: direction,
                }}
              >
                {copy.latestSaved}
              </Text>
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.caption,
                  color: theme.inkSoft,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection: direction,
                }}
              >
                {latestSeverityLine}
              </Text>
              {latestIncident.statement ? (
                <Text
                  style={{
                    fontSize: MOBILE_V2_TYPE_SIZES.caption,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection: direction,
                  }}
                >
                  {latestIncident.statement}
                </Text>
              ) : null}
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.caption,
                  color: theme.muted,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  writingDirection: direction,
                }}
              >
                {latestReceiptMeta}
              </Text>
            </FxCol>
          </FxRow>
        </FxCard>
      ) : null}

      {picked !== undefined ? (
        <FxCol gap={MOBILE_V2_SPACING["2xl"]} style={{ paddingTop: MOBILE_V2_SPACING["3xl"] }}>
          {picked.severity === "high" ? (
            <FxCard
              theme={theme}
              padding={MOBILE_V2_SPACING["2xl"]}
              style={{
                backgroundColor: theme.dangerSoft,
                borderColor: theme.danger,
              }}
            >
              <FxRow gap={MOBILE_V2_SPACING.xl} align="flex-start">
                <FxIcon name="alert" size={18} color={theme.danger} />
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      fontSize: MOBILE_V2_TYPE_SIZES.body,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      color: theme.danger,
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                  >
                    {copy.safetyTitle}
                  </Text>
                  <Text
                    style={{
                      fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      color: theme.danger,
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                  >
                    {copy.safetyBody}
                  </Text>
                </FxCol>
              </FxRow>
            </FxCard>
          ) : null}
          {props.onCall !== undefined && picked.needs.includes("call_999") ? (
            <FxButton theme={theme} variant="outline-danger" full icon="phone" onPress={() => props.onCall!("999")}>
              {copy.callNumber.replace("{number}", () => isolateFieldOpsValue("999", locale))}
            </FxButton>
          ) : null}
          {reqPhoto ? (
            <FxCol gap={MOBILE_V2_SPACING.md}>
              <FxSectionHead theme={theme} label={copy.photosHeading} />
              {props.photoCaptureElement !== undefined ? (
                props.photoCaptureElement
              ) : (
                <>
                  <Pressable
                    onPress={() => {
                      void props.onTogglePhoto();
                    }}
                    disabled={busy}
                    accessibilityRole="button"
                    accessibilityLabel={hasPhoto ? copy.photoRetakeAccessibilityLabel : copy.capturePhoto}
                    style={{
                      paddingVertical: MOBILE_V2_SPACING["3xl"],
                      paddingHorizontal: MOBILE_V2_SPACING.lg,
                      backgroundColor: hasPhoto ? theme.successSoft : theme.surfaceAlt,
                      borderColor: hasPhoto ? theme.success : theme.borderStrong,
                      borderWidth: 1,
                      borderRadius: MOBILE_V2_RADII.button,
                      flexDirection: "row",
                      alignItems: "center",
                      columnGap: MOBILE_V2_SPACING.md,
                    }}
                  >
                    <FxIcon
                      name={hasPhoto ? "check" : "camera"}
                      size={18}
                      color={hasPhoto ? theme.success : theme.muted}
                    />
                    <Text
                      style={{
                        fontSize: MOBILE_V2_TYPE_SIZES.body,
                        color: hasPhoto ? theme.success : theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        writingDirection: direction,
                      }}
                    >
                      {hasPhoto ? copy.photoCapturedRetake : copy.capturePhoto}
                    </Text>
                  </Pressable>
                  {props.captureError ? (
                    <Text
                      style={{
                        fontSize: MOBILE_V2_TYPE_SIZES.caption,
                        color: theme.danger,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection: direction,
                      }}
                    >
                      {props.captureError}
                    </Text>
                  ) : null}
                </>
              )}
              {evidenceArtifacts.length > 0 ? (
                <FxCol gap={MOBILE_V2_SPACING.sm}>
                  <Text
                    style={{
                      fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection: direction,
                    }}
                  >
                    {selectFieldOpsPluralForm(copy, "evidenceAttachedCount", displayLocale, maxEvidenceItems)
                      .replace("{count}", () => formatMobileV2Number(evidenceArtifacts.length, displayLocale))
                      .replace("{max}", () => formatMobileV2Number(maxEvidenceItems, displayLocale))}
                  </Text>
                  <FxRow gap={MOBILE_V2_SPACING.sm} wrap>
                    {evidenceArtifacts.map((artifact, idx) => {
                      const itemIndex = formatMobileV2Number(idx + 1, displayLocale);
                      const itemLabel = copy.evidencePhotoItem.replace("{index}", () => itemIndex);
                      return props.onRemoveEvidence !== undefined ? (
                        <Pressable
                          key={artifact.artifactId}
                          onPress={() => props.onRemoveEvidence!(artifact.artifactId)}
                          accessibilityRole="button"
                          accessibilityLabel={copy.removePhotoLabel.replace("{index}", () => itemIndex)}
                        >
                          <FxChip theme={theme} tone="success" icon="check" dense>
                            {itemLabel}
                          </FxChip>
                        </Pressable>
                      ) : (
                        <FxChip key={artifact.artifactId} theme={theme} tone="success" icon="check" dense>
                          {itemLabel}
                        </FxChip>
                      );
                    })}
                  </FxRow>
                </FxCol>
              ) : null}
            </FxCol>
          ) : null}
          {reqStatement ? (
            <FxCol gap={MOBILE_V2_SPACING.md}>
              <FxSectionHead theme={theme} label={copy.statementHeading} />
              <TextInput
                value={props.statement}
                onChangeText={props.onStatementChange}
                placeholder={copy.statementPlaceholder}
                placeholderTextColor={theme.muted}
                multiline
                numberOfLines={4}
                style={{
                  borderColor: theme.borderStrong,
                  borderWidth: 1,
                  borderRadius: MOBILE_V2_RADII.button,
                  backgroundColor: theme.surfaceAlt,
                  color: theme.ink,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  fontSize: MOBILE_V2_TYPE_SIZES.body,
                  padding: MOBILE_V2_SPACING["2xl"],
                  minHeight: 88,
                  textAlignVertical: "top",
                }}
              />
            </FxCol>
          ) : null}
        </FxCol>
      ) : null}

    </MobileV2BottomSheet>
  );
}
