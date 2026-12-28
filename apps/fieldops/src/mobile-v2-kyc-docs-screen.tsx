// Mobile V2 KYC Documents screen — pixel-faithful port of design source
// flow-onboard.jsx ScrKycDocs. Step 1 of 4 of the post-signup onboarding
// flow: capture National ID/Iqama, optional driving licence, and Iqama
// (work permit). Driver-only licence row is suppressed when the active
// role excludes "driver" (e.g. loader-only contractors).
//
// Stateless: parent owns each doc status, busy-key during upload, and
// dispatches scan/upload callbacks. Status tone + label mapping matches
// the source DocCard primitive.

import * as React from "react";
import { formatMobileV2UserError } from "./mobile-display-error";
import {
  ScrollView,
  Text as NativeText,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import { useCameraPermissions } from "expo-camera";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { deleteTemporaryCameraPhoto } from "./mobile-camera-cleanup";
import { MobileV2CameraCard, type MobileV2CameraHandle } from "./mobile-v2-camera-card";
import { AK_SCREEN, AkFooter, AkGroup, AkNote, AkRow, AkSteps, AkTile, akText } from "./mobile-v2-account-kit";
import { FxButton, FxChip } from "./mobile-v2-primitives";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import type { FxChipTone } from "./mobile-v2-primitives-styles";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import { type MobileV2Theme } from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2KycDocStatus = "pending" | "uploaded" | "approved" | "rejected";

export interface MobileV2KycDocSpec {
  readonly key: string;
  readonly icon: MobileV2IconName;
  readonly title: string;
  readonly sub: string;
  readonly hint?: string;
  readonly status: MobileV2KycDocStatus;
  /** When true, this doc is required to advance past Continue. */
  readonly required: boolean;
}

export interface MobileV2KycDocumentCapture {
  readonly base64: string;
  readonly mimeType: "image/jpeg";
  readonly extension: "jpg";
  readonly capturedAt: string;
}

export interface MobileV2KycDocsScreenProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly docs: ReadonlyArray<MobileV2KycDocSpec>;
  /** Key currently uploading (for optimistic UI). */
  readonly busyKey?: string | null;
  readonly onScan: (key: string, capture?: MobileV2KycDocumentCapture) => void | Promise<void>;
  /** Omit when no file picker backs it; the button is then left out. */
  readonly onUpload?: (key: string) => void;
  readonly onContinue: () => void;
  readonly onBack?: () => void;
  readonly requireCameraCapture?: boolean;
  readonly captureError?: string | null;
  readonly style?: StyleProp<ViewStyle>;
}

interface StatusMeta {
  readonly tone: FxChipTone;
  readonly label: string;
}

function statusMeta(
  s: MobileV2KycDocStatus,
  copy: FieldOpsStrings["kycDocsScreen"],
): StatusMeta {
  switch (s) {
    case "approved":
      return { tone: "success", label: copy.statusApproved };
    case "uploaded":
      return { tone: "info", label: copy.statusInReview };
    case "rejected":
      return { tone: "danger", label: copy.statusRejected };
    case "pending":
    default:
      return { tone: "warning", label: copy.statusRequired };
  }
}

function isDocSatisfied(status: MobileV2KycDocStatus): boolean {
  return status === "approved" || status === "uploaded";
}

export function MobileV2KycDocsScreen(
  props: MobileV2KycDocsScreenProps,
): React.ReactElement {
  const { theme, docs } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.kycDocsScreen;
  const sharedCopy = strings.kycOnboarding;
  const writingDirection = resolveDirectionForLocale(locale);
  const [cameraDocKey, setCameraDocKey] = React.useState<string | null>(null);
  const [cameraError, setCameraError] = React.useState<string | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = React.useRef<MobileV2CameraHandle | null>(null);
  const requiredDocs = docs.filter((d) => d.required);
  const allDone =
    requiredDocs.length > 0 && requiredDocs.every((d) => isDocSatisfied(d.status));
  const busy = props.busyKey !== null && props.busyKey !== undefined;
  const captureError = props.captureError ?? cameraError;
  const nextDoc = docs.find((d) => props.busyKey !== d.key && !isDocSatisfied(d.status));
  const rejectedDoc = docs.find((d) => d.status === "rejected");
  const titled = (template: string, title: string): string => formatFieldOpsTemplate(template, { title }, displayLocale);
  const activeCameraDoc = cameraDocKey === null ? null : docs.find((doc) => doc.key === cameraDocKey) ?? null;
  const handleScanPress = React.useCallback(async (key: string): Promise<void> => {
    if (busy) return;
    setCameraError(null);
    if (props.requireCameraCapture !== true) {
      await props.onScan(key);
      return;
    }
    if (cameraPermission?.granted !== true) {
      const nextPermission = await requestCameraPermission();
      if (nextPermission.granted !== true) {
        setCameraError(copy.cameraPermissionError);
        return;
      }
    }
    setCameraDocKey(key);
  }, [busy, cameraPermission?.granted, copy.cameraPermissionError, props, requestCameraPermission]);
  const captureCameraPhoto = async (): Promise<void> => {
    if (busy || cameraDocKey === null) return;
    const camera = cameraRef.current;
    if (camera?.takePictureAsync === undefined) {
      setCameraError(sharedCopy.cameraNotReadyError);
      return;
    }
    let capturedPhoto: Record<string, unknown> | null = null;
    try {
      const photo = await camera.takePictureAsync({
        quality: 0.55,
        imageType: "jpg",
        base64: true,
        skipProcessing: true,
      }) as Record<string, unknown>;
      capturedPhoto = photo;
      const base64 = typeof photo.base64 === "string" ? photo.base64 : null;
      if (base64 === null || base64.trim() === "") {
        setCameraError(sharedCopy.cameraNoImageError);
        return;
      }
      await props.onScan(cameraDocKey, {
        base64,
        mimeType: "image/jpeg",
        extension: "jpg",
        capturedAt: new Date().toISOString(),
      });
      setCameraDocKey(null);
    } catch (error) {
      setCameraError(formatMobileV2UserError(error, copy.cameraCaptureFailedError, strings.routeReadAccess.title));
    } finally {
      if (capturedPhoto) {
        void deleteTemporaryCameraPhoto(capturedPhoto);
      }
    }
  };

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={AK_SCREEN}>
        <AkSteps theme={theme} step={1} total={4} />
        <AkGroup theme={theme}>
          {docs.map((d) => {
            // While its photo is being saved, a document reads as received.
            const status = props.busyKey === d.key ? "uploaded" : d.status;
            const meta = statusMeta(status, copy);
            const needed = !isDocSatisfied(status);
            return (
              <AkRow
                key={d.key}
                theme={theme}
                dir={writingDirection}
                leading={<AkTile theme={theme} icon={d.icon} />}
                title={d.title}
                sub={status === "uploaded" ? copy.inReviewNotice : d.hint ?? d.sub}
                right={<FxChip theme={theme} tone={meta.tone}>{meta.label}</FxChip>}
                onPress={needed ? () => { void handleScanPress(d.key); } : undefined}
                accessibilityLabel={needed ? `${titled(copy.scanDocA11y, d.title)}. ${meta.label}` : undefined}
              />
            );
          })}
        </AkGroup>

        {rejectedDoc !== undefined ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="warning">
            {titled(copy.rejectedNotice, rejectedDoc.title)}
          </AkNote>
        ) : null}

        {cameraDocKey !== null ? (
          <MobileV2CameraCard
            theme={theme}
            cameraRef={cameraRef}
            busy={busy}
            captureLabel={busy ? sharedCopy.registering : titled(copy.captureDocCta, activeCameraDoc?.title ?? copy.documentFallback)}
            cancelLabel={sharedCopy.cancel}
            onCapture={() => { void captureCameraPhoto(); }}
            onCancel={() => setCameraDocKey(null)}
          />
        ) : null}

        {nextDoc !== undefined && cameraDocKey === null ? (
          <FxButton
            theme={theme}
            variant="soft"
            size="lg"
            full
            icon="camera"
            disabled={busy}
            onPress={() => { void handleScanPress(nextDoc.key); }}
            accessibilityLabel={titled(copy.scanDocA11y, nextDoc.title)}
          >
            {titled(copy.captureDocCta, nextDoc.title)}
          </FxButton>
        ) : null}
        {nextDoc !== undefined && props.onUpload !== undefined ? (
          <FxButton
            theme={theme}
            variant="ghost"
            full
            icon="doc"
            disabled={busy}
            onPress={() => props.onUpload?.(nextDoc.key)}
            accessibilityLabel={titled(copy.uploadDocA11y, nextDoc.title)}
          >
            {sharedCopy.uploadCta}
          </FxButton>
        ) : null}

        {captureError !== null && captureError !== undefined ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="danger">{captureError}</AkNote>
        ) : null}
        <Text style={akText(theme, writingDirection).sub}>{copy.whyWeCollectBody}</Text>
      </ScrollView>

      <AkFooter theme={theme}>
        <FxButton
          theme={theme}
          variant={allDone ? "primary" : "soft"}
          full
          size="lg"
          iconRight={allDone ? "chevron-right" : undefined}
          disabled={!allDone}
          onPress={() => allDone && props.onContinue()}
          accessibilityLabel={allDone ? copy.continueA11y : copy.uploadRequiredA11y}
        >
          {allDone ? copy.continueCta : copy.uploadRequiredCta}
        </FxButton>
      </AkFooter>
    </View>
  );
}
