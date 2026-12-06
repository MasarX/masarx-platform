// Mobile V2 Incident sheet — pixel-faithful port of design source
// flow-extras.jsx SheetIncident. Collision / theft / breakdown /
// complaint report with severity-aware UX: high-severity types open a
// danger banner + danger-tone primary CTA; low-severity types use the
// neutral path. Required artefacts (photo, statement) gate the submit
// button by composing flags from the incident-type registry.

import * as React from "react";
import {
  Pressable,
  Text as NativeText,
  TextInput,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { createFieldOpsText } from "./mobile-v2-text";

import { FxButton, FxCard, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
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
  EN_STRINGS,
  formatFieldOpsSubmittedTime,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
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
  MOBILE_V2_DIMENSIONS,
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
  readonly timeZone?: string | null;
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
  readonly submitting?: boolean;
  readonly requireCameraCapture?: boolean;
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

function chipToneForNeed(need: MobileV2IncidentNeed): FxChipTone {
  return need === "call_112" || need === "call_999" ? "danger" : "info";
}

function incidentTypeLabel(
  type: MobileV2IncidentType,
  strings: FieldOpsStrings,
): string {
  const defaults: Readonly<Record<string, string>> = EN_STRINGS.incident.types;
  const localized: Readonly<Record<string, string>> = strings.incident.types;
  if (defaults[type.id] === type.label) {
    return localized[type.id] ?? type.label;
  }
  return formatMobileV2StopIncidentOptionLabel(type, strings);
}

interface MobileV2IncidentCameraCaptureProps {
  readonly theme: MobileV2Theme;
  readonly copy: FieldOpsStrings["incident"];
  readonly direction: "ltr" | "rtl";
  readonly photoCaptured: boolean;
  readonly canAddMore: boolean;
  readonly busy: boolean;
  readonly captureError: string | null;
  readonly onCapture: (capture?: MobileV2IncidentPhotoCapture) => void | Promise<void>;
}

/**
 * Isolated child component holding camera hooks so direct function calls to
 * `MobileV2IncidentSheet(props)` in pure unit tests remain hook-free.
 */
function MobileV2IncidentCameraCapture(
  props: MobileV2IncidentCameraCaptureProps,
): React.ReactElement {
  const { theme, copy } = props;
  const [cameraOpen, setCameraOpen] = React.useState(false);
  const [cameraError, setCameraError] = React.useState<string | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = React.useRef<{
    takePictureAsync?: (options?: Record<string, unknown>) => Promise<unknown>;
  } | null>(null);
  const visibleError = props.captureError ?? cameraError;

  const openCamera = React.useCallback(async (): Promise<void> => {
    if (props.busy || !props.canAddMore) return;
    setCameraError(null);
    if (cameraPermission?.granted !== true) {
      const nextPermission = await requestCameraPermission();
      if (nextPermission.granted !== true) {
        setCameraError(copy.cameraPermission);
        return;
      }
    }
    setCameraOpen(true);
  }, [cameraPermission?.granted, copy.cameraPermission, props.busy, props.canAddMore, requestCameraPermission]);

  const capturePhoto = React.useCallback(async (): Promise<void> => {
    if (props.busy) return;
    const camera = cameraRef.current;
    if (camera?.takePictureAsync === undefined) {
      setCameraError(copy.cameraNotReady);
      return;
    }
    try {
      const photo = (await camera.takePictureAsync({
        quality: 0.55,
        base64: true,
        skipProcessing: true,
      })) as Record<string, unknown>;
      const base64 = typeof photo.base64 === "string" ? photo.base64 : null;
      if (base64 === null || base64.trim() === "") {
        throw new Error(copy.captureNoData);
      }
      await Promise.resolve(
        props.onCapture({
          mimeType: "image/jpeg",
          base64,
          capturedAt: new Date().toISOString(),
        }),
      );
      setCameraOpen(false);
    } catch (error) {
      setCameraError(
        error instanceof Error && error.message === copy.captureNoData
          ? copy.captureNoData
          : copy.captureFailed,
      );
    }
  }, [copy.captureFailed, copy.captureNoData, copy.cameraNotReady, props]);

  const buttonLabel = props.photoCaptured ? copy.addAnotherPhoto : copy.capturePhoto;

  return (
    <FxCol gap={MOBILE_V2_SPACING.md}>
      <Pressable
        onPress={() => {
          void openCamera();
        }}
        disabled={props.busy || !props.canAddMore}
        accessibilityRole="button"
        accessibilityLabel={buttonLabel}
        style={{
          paddingVertical: MOBILE_V2_SPACING["3xl"],
          paddingHorizontal: MOBILE_V2_SPACING.lg,
          backgroundColor: props.photoCaptured ? theme.successSoft : theme.surfaceAlt,
          borderColor: props.photoCaptured ? theme.success : theme.border,
          borderWidth: 1,
          borderRadius: MOBILE_V2_RADII.button,
          flexDirection: "row",
          alignItems: "center",
          columnGap: MOBILE_V2_SPACING.md,
          opacity: props.busy || !props.canAddMore ? 0.6 : 1,
        }}
      >
        <FxIcon
          name={props.photoCaptured ? "check" : "camera"}
          size={18}
          color={props.photoCaptured ? theme.success : theme.muted}
        />
        <Text
          style={{
            fontSize: MOBILE_V2_TYPE_SIZES.body,
            color: props.photoCaptured ? theme.success : theme.ink,
            fontFamily: MOBILE_V2_FONT_SANS,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            writingDirection: props.direction,
          }}
        >
          {buttonLabel}
        </Text>
      </Pressable>

      {visibleError ? (
        <Text
          style={{
            fontSize: MOBILE_V2_TYPE_SIZES.caption,
            color: theme.danger,
            fontFamily: MOBILE_V2_FONT_SANS,
            writingDirection: props.direction,
          }}
        >
          {visibleError}
        </Text>
      ) : null}

      {cameraOpen ? (
        <FxCol gap={MOBILE_V2_SPACING.md}>
          <View
            style={{
              height: 220,
              borderRadius: MOBILE_V2_RADII.button,
              overflow: "hidden",
              backgroundColor: theme.surfaceAlt,
              borderColor: theme.border,
              borderWidth: 1,
            }}
          >
            <CameraView
              ref={cameraRef as unknown as React.Ref<CameraView>}
              style={{ flex: 1 }}
              facing="back"
            />
          </View>
          <FxRow gap={MOBILE_V2_SPACING.md}>
            <FxButton
              theme={theme}
              variant="danger"
              icon="camera"
              size="md"
              onPress={() => {
                void capturePhoto();
              }}
              disabled={props.busy}
              style={{ flex: 1 } as never}
            >
              {copy.takeEvidencePhoto}
            </FxButton>
            <FxButton
              theme={theme}
              variant="ghost"
              size="md"
              onPress={() => setCameraOpen(false)}
              disabled={props.busy}
            >
              {copy.cancelCapture}
            </FxButton>
          </FxRow>
        </FxCol>
      ) : null}
    </FxCol>
  );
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
      {/* Type picker — full-bleed rows separated by 1px borders. The
          negative side margin escapes the sheet content's 14px inset so
          the rows reach the panel edges, matching design SheetIncident. */}
      <MobileV2ListStateView
        theme={theme}
        locale={props.locale}
        isLoading={props.typesState?.isLoading ?? false}
        isError={props.typesState?.isError ?? false}
        errorMessage={props.typesState?.errorMessage}
        retryLabel={props.typesState?.retryLabel}
        onRetry={props.typesState?.onRetry}
      >
      <View
        style={{
          marginHorizontal: -MOBILE_V2_SPACING["3xl"],
          backgroundColor: theme.border,
          borderTopWidth: 1,
          borderBottomWidth: 1,
          borderColor: theme.border,
          rowGap: 1,
        }}
      >
        {types.map((i) => {
          const on = props.selectedTypeId === i.id;
          const iconBg =
            i.severity === "high"
              ? theme.dangerSoft
              : i.severity === "med"
                ? theme.warningSoft
                : theme.surfaceAlt;
          const iconFg =
            i.severity === "high"
              ? theme.danger
              : i.severity === "med"
                ? theme.warning
                : theme.muted;
          const typeLabel = incidentTypeLabel(i, strings);
          return (
            <Pressable
              key={i.id}
              onPress={() => props.onSelectType(i.id)}
              accessibilityRole="button"
              accessibilityLabel={copy.selectTypeAccessibilityLabel.replace("{type}", () => typeLabel)}
              style={{
                backgroundColor: theme.surface,
                paddingVertical: MOBILE_V2_SPACING["3xl"],
                paddingHorizontal: MOBILE_V2_SPACING["4xl"],
                flexDirection: "row",
                alignItems: "center",
                columnGap: MOBILE_V2_SPACING["2xl"],
              }}
            >
              <View
                style={{
                  width: MOBILE_V2_DIMENSIONS.sheetTypeIcon,
                  height: MOBILE_V2_DIMENSIONS.sheetTypeIcon,
                  borderRadius: MOBILE_V2_RADII.iconDisk,
                  backgroundColor: iconBg,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <FxIcon name={i.icon} size={16} color={iconFg} />
              </View>
              <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  style={{
                    fontSize: MOBILE_V2_TYPE_SIZES.rowLabel,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {typeLabel}
                </Text>
                <FxRow gap={4} wrap>
                  {i.needs.map((n) => (
                    <FxChip key={n} theme={theme} tone={chipToneForNeed(n)} dense>
                      {incidentNeedLabel(n, copy)}
                    </FxChip>
                  ))}
                </FxRow>
              </FxCol>
              {on ? <FxIcon name="check" size={18} color={theme.danger} /> : null}
            </Pressable>
          );
        })}
      </View>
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
          {reqPhoto ? (
            <FxCol gap={MOBILE_V2_SPACING.md}>
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.label,
                  color: theme.muted,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {copy.photosHeading}
              </Text>
              {props.requireCameraCapture === true ? (
                <MobileV2IncidentCameraCapture
                  theme={theme}
                  copy={copy}
                  direction={direction}
                  photoCaptured={hasPhoto}
                  canAddMore={evidenceArtifacts.length < maxEvidenceItems}
                  busy={busy}
                  captureError={props.captureError ?? null}
                  onCapture={props.onTogglePhoto}
                />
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
                      borderColor: hasPhoto ? theme.success : theme.border,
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
                    {copy.evidenceAttachedCount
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
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.label,
                  color: theme.muted,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                  letterSpacing: 0.6,
                  textTransform: "uppercase",
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {copy.statementHeading}
              </Text>
              <TextInput
                value={props.statement}
                onChangeText={props.onStatementChange}
                placeholder={copy.statementPlaceholder}
                placeholderTextColor={theme.muted}
                multiline
                numberOfLines={4}
                style={{
                  borderColor: theme.border,
                  borderWidth: 1,
                  borderRadius: MOBILE_V2_RADII.button,
                  backgroundColor: theme.surface,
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
          <FxRow gap={MOBILE_V2_SPACING.md} wrap>
            <FxChip theme={theme} icon="phone" tone="danger">
              {copy.callDispatch}
            </FxChip>
            <FxChip theme={theme} icon="message" tone="info">
              {copy.openChat}
            </FxChip>
            <FxChip theme={theme} icon="pin" tone="info">
              {copy.shareLocation}
            </FxChip>
          </FxRow>
        </FxCol>
      ) : null}

    </MobileV2BottomSheet>
  );
}
