// Camera capture controls for FieldOps V2 incident evidence (#991).
// Lives in its own module so unit tests that import `mobile-v2-sheet-incident.tsx`
// directly without mocking `expo-camera` do not load ESM `expo-camera`.

import * as React from "react";
import { Pressable, Text as NativeText, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";

import type { FieldOpsStrings } from "./i18n";
import { deleteTemporaryCameraPhoto } from "./mobile-camera-cleanup";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IncidentPhotoCapture } from "./mobile-v2-incident-evidence";
import { FxButton, FxCol, FxRow } from "./mobile-v2-primitives";
import { createFieldOpsText } from "./mobile-v2-text";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2IncidentCameraCaptureProps {
  readonly theme: MobileV2Theme;
  readonly copy: FieldOpsStrings["incident"];
  readonly direction: "ltr" | "rtl";
  readonly photoCaptured: boolean;
  readonly canAddMore: boolean;
  readonly busy: boolean;
  readonly captureError: string | null;
  readonly onCapture: (capture?: MobileV2IncidentPhotoCapture) => void | Promise<void>;
}

export function MobileV2IncidentCameraCapture(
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
  }, [
    cameraPermission?.granted,
    copy.cameraPermission,
    props.busy,
    props.canAddMore,
    requestCameraPermission,
  ]);

  const capturePhoto = React.useCallback(async (): Promise<void> => {
    if (props.busy) return;
    const camera = cameraRef.current;
    if (camera?.takePictureAsync === undefined) {
      setCameraError(copy.cameraNotReady);
      return;
    }
    let capturedPhoto: Record<string, unknown> | null = null;
    try {
      const photo = (await camera.takePictureAsync({
        quality: 0.55,
        imageType: "jpg",
        base64: true,
        skipProcessing: true,
      })) as Record<string, unknown>;
      capturedPhoto = photo;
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
    } finally {
      if (capturedPhoto) {
        void deleteTemporaryCameraPhoto(capturedPhoto);
      }
    }
  }, [copy.cameraNotReady, copy.captureFailed, copy.captureNoData, props]);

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
