// Mobile V2 KYC Vehicle Photos screen — pixel-faithful port of design
// source flow-onboard.jsx ScrKycVehiclePhotos. Step 3 of 4: capture 4
// angle photos of the vehicle (front, rear, left, right). Each captured
// tile renders a stroked silhouette of the vehicle for that angle plus
// a "Captured" chip, matching the source SVG specimens.
//
// Stateless: parent owns the set of captured angle keys and the snap
// callback; submit is gated until all 4 are present.

import * as React from "react";
import { formatMobileV2UserError } from "./mobile-display-error";
import {
  Pressable,
  ScrollView,
  Text as NativeText,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import { useCameraPermissions } from "expo-camera";
import Svg, { Circle, G, Path, Rect } from "react-native-svg";

import {
  formatFieldOpsTemplate,
  formatFieldOpsVehicleState,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { deleteTemporaryCameraPhoto } from "./mobile-camera-cleanup";
import { MobileV2CameraCard, type MobileV2CameraHandle } from "./mobile-v2-camera-card";
import { AK_SCREEN, AkFooter, AkGroup, AkNote, AkSteps, akText } from "./mobile-v2-account-kit";
import { FxButton } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import { MOBILE_V2_FONT_SANS, MOBILE_V2_TYPE_WEIGHTS, type MobileV2Theme } from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2VehicleAngleId = "front" | "rear" | "left" | "right";

export interface MobileV2VehicleAngle {
  readonly id: MobileV2VehicleAngleId;
  readonly label: string;
  readonly hint: string;
}

export interface MobileV2VehiclePhotoCapture {
  readonly base64: string;
  readonly mimeType: "image/jpeg";
  readonly extension: "jpg";
  readonly capturedAt: string;
}

export interface MobileV2VehiclePhotosReadbackCard {
  readonly photoSetId: string;
  readonly decisionLogId: string;
  readonly state: string;
  readonly photoCount: number;
  readonly submittedAt?: string | null;
}

export interface MobileV2KycVehiclePhotosScreenProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  /**
   * Source list of all four angles — matches the design source vocabulary.
   * Pass the canonical 4-angle list via props so per-tenant fleets (e.g.
   * trailer vs. van) can extend without UI changes.
   */
  readonly angles: ReadonlyArray<MobileV2VehicleAngle>;
  readonly capturedAngleIds: ReadonlyArray<MobileV2VehicleAngleId>;
  readonly onSnap: (id: MobileV2VehicleAngleId, capture?: MobileV2VehiclePhotoCapture) => void | Promise<void>;
  readonly onSubmit: () => void;
  readonly onContinue?: () => void;
  readonly onBack?: () => void;
  readonly requireCameraCapture?: boolean;
  readonly captureBusyAngleId?: MobileV2VehicleAngleId | null;
  readonly captureError?: string | null;
  readonly submitting?: boolean;
  readonly readbackError?: string | null;
  readonly latestReadback?: MobileV2VehiclePhotosReadbackCard | null;
  /** Photos taken since the last save, or a rejected set: save again before moving on. */
  readonly unsavedPhotos?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

function VehicleSilhouette(props: {
  readonly angle: MobileV2VehicleAngleId;
  readonly chrome: string;
  readonly onChrome: string;
}): React.ReactElement {
  const { angle, chrome, onChrome } = props;
  return (
    <Svg width="100%" height="100%" viewBox="0 0 200 110">
      <Rect x={0} y={0} width={200} height={110} fill={chrome} />
      <G opacity={0.5} fill="none" stroke={onChrome} strokeWidth={1.5}>
        {angle === "front" ? (
          <>
            <Rect x={55} y={35} width={90} height={50} rx={6} />
            <Rect x={62} y={50} width={76} height={20} />
            <Circle cx={68} cy={85} r={6} />
            <Circle cx={132} cy={85} r={6} />
            <Rect x={78} y={74} width={44} height={6} rx={2} />
          </>
        ) : null}
        {angle === "rear" ? (
          <>
            <Rect x={55} y={35} width={90} height={50} rx={6} />
            <Rect x={62} y={50} width={76} height={22} />
            <Circle cx={68} cy={85} r={6} />
            <Circle cx={132} cy={85} r={6} />
            <Rect x={78} y={76} width={44} height={6} rx={2} />
            <Circle cx={64} cy={50} r={3} />
            <Circle cx={136} cy={50} r={3} />
          </>
        ) : null}
        {angle === "left" ? (
          <>
            <Path d="M30 70 L40 50 L120 50 L140 35 L170 35 L170 70" />
            <Circle cx={55} cy={78} r={9} />
            <Circle cx={155} cy={78} r={9} />
          </>
        ) : null}
        {angle === "right" ? (
          <>
            <Path d="M170 70 L160 50 L80 50 L60 35 L30 35 L30 70" />
            <Circle cx={55} cy={78} r={9} />
            <Circle cx={155} cy={78} r={9} />
          </>
        ) : null}
      </G>
    </Svg>
  );
}

function formatPhotoCount(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["kycVehiclePhotosScreen"],
): string {
  const template = selectFieldOpsPluralForm(
    copy,
    "photoCount",
    displayLocale,
    count,
  );
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

function resolveAngleLabel(
  angleId: MobileV2VehicleAngleId,
  angles: ReadonlyArray<MobileV2VehicleAngle>,
  copy: FieldOpsStrings["kycVehiclePhotosScreen"],
): string {
  const matched = angles.find((angle) => angle.id === angleId);
  if (matched !== undefined) return matched.label;
  switch (angleId) {
    case "front":
      return copy.angleFront;
    case "rear":
      return copy.angleRear;
    case "left":
      return copy.angleLeft;
    case "right":
    default:
      return copy.angleRight;
  }
}

export function MobileV2KycVehiclePhotosScreen(
  props: MobileV2KycVehiclePhotosScreenProps,
): React.ReactElement {
  const { theme, angles, capturedAngleIds } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.kycVehiclePhotosScreen;
  const sharedCopy = strings.kycOnboarding;
  const writingDirection = resolveDirectionForLocale(locale);
  const text = akText(theme, writingDirection);
  const [cameraAngle, setCameraAngle] = React.useState<MobileV2VehicleAngleId | null>(null);
  const [cameraError, setCameraError] = React.useState<string | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = React.useRef<MobileV2CameraHandle | null>(null);
  const capturedSet = React.useMemo(() => new Set(capturedAngleIds), [capturedAngleIds]);
  const allDone = angles.length > 0 && angles.every((a) => capturedSet.has(a.id));
  const nextAngle = angles.find((a) => !capturedSet.has(a.id));
  const hasBackendReadback = props.latestReadback !== null && props.latestReadback !== undefined
    && props.unsavedPhotos !== true;
  const rejected = props.latestReadback?.state === "rejected";
  const submitCtaLabel = hasBackendReadback ? copy.continueCleaningCta : copy.submitPhotosCta;
  const submitAccessibilityLabel = hasBackendReadback
    ? copy.continueCleaningA11y
    : copy.submitPhotosA11y;
  const busy =
    props.submitting === true
    || (props.captureBusyAngleId !== null && props.captureBusyAngleId !== undefined);
  const captureError = props.captureError ?? cameraError;
  const handleAnglePress = React.useCallback(async (angle: MobileV2VehicleAngleId): Promise<void> => {
    if (busy) return;
    setCameraError(null);
    if (props.requireCameraCapture !== true) {
      await props.onSnap(angle);
      return;
    }
    if (cameraPermission?.granted !== true) {
      const nextPermission = await requestCameraPermission();
      if (nextPermission.granted !== true) {
        setCameraError(copy.cameraPermissionError);
        return;
      }
    }
    setCameraAngle(angle);
  }, [busy, cameraPermission?.granted, copy.cameraPermissionError, props, requestCameraPermission]);
  const captureCameraPhoto = async (): Promise<void> => {
    if (busy || cameraAngle === null) return;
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
      await props.onSnap(cameraAngle, {
        base64,
        mimeType: "image/jpeg",
        extension: "jpg",
        capturedAt: new Date().toISOString(),
      });
      setCameraAngle(null);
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
        <AkSteps theme={theme} step={3} total={4} />
        <Text style={text.sub}>{copy.guidanceBody}</Text>

        {cameraAngle !== null ? (
          <MobileV2CameraCard
            theme={theme}
            cameraRef={cameraRef}
            busy={busy}
            captureLabel={busy ? sharedCopy.registering : formatFieldOpsTemplate(copy.captureAngleCta, { angle: resolveAngleLabel(cameraAngle, angles, copy) }, displayLocale)}
            cancelLabel={sharedCopy.cancel}
            onCapture={() => { void captureCameraPhoto(); }}
            onCancel={() => setCameraAngle(null)}
          />
        ) : null}

        <View style={{ flexDirection: "row", flexWrap: "wrap", margin: -4 }}>
          {angles.map((a) => {
            const has = capturedSet.has(a.id);
            return (
              <View key={a.id} style={{ width: "50%", padding: 4 }}>
                <Pressable
                  onPress={() => { void handleAnglePress(a.id); }}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={formatFieldOpsTemplate(
                    copy.captureAngleA11y,
                    { label: a.label, hint: a.hint },
                    displayLocale,
                  )}
                  accessibilityState={{ selected: has }}
                >
                  <AkGroup theme={theme}>
                    <View style={{ height: 96, backgroundColor: has ? theme.chrome : theme.surfaceAlt, alignItems: "center", justifyContent: "center", rowGap: 6 }}>
                      {has ? (
                        <VehicleSilhouette angle={a.id} chrome={theme.chrome} onChrome={theme.onChrome} />
                      ) : (
                        <>
                          <FxIcon name="camera" size={24} color={theme.ink} />
                          <Text style={{ ...text.sub, color: theme.ink, textAlign: "center", fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
                            {copy.tapToCapture}
                          </Text>
                        </>
                      )}
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "flex-start", columnGap: 8, paddingHorizontal: 12, paddingVertical: 10 }}>
                      <View style={{ flex: 1, minWidth: 0, rowGap: 2 }}>
                        <Text style={text.title}>{a.label}</Text>
                        <Text style={text.sub}>{a.hint}</Text>
                      </View>
                      {has ? <FxIcon name="check" size={18} color={theme.success} /> : null}
                    </View>
                  </AkGroup>
                </Pressable>
              </View>
            );
          })}
        </View>

        {captureError !== null && captureError !== undefined ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="danger">{captureError}</AkNote>
        ) : null}
        {props.readbackError !== null && props.readbackError !== undefined ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="danger">{props.readbackError}</AkNote>
        ) : null}
        {rejected ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="danger">{copy.retakeTitle}</AkNote>
        ) : props.latestReadback !== null && props.latestReadback !== undefined ? (
          <AkNote theme={theme} dir={writingDirection} icon="check" tone="success">
            {formatFieldOpsTemplate(
              copy.readbackSummary,
              {
                state: formatFieldOpsVehicleState(props.latestReadback.state, strings),
                photos: formatPhotoCount(props.latestReadback.photoCount, displayLocale, copy),
              },
              displayLocale,
            )}
          </AkNote>
        ) : null}
      </ScrollView>

      <AkFooter theme={theme}>
        {nextAngle !== undefined ? (
          <FxButton
            theme={theme}
            variant="primary"
            full
            size="lg"
            icon="camera"
            disabled={busy || cameraAngle !== null}
            onPress={() => { void handleAnglePress(nextAngle.id); }}
          >
            {formatFieldOpsTemplate(copy.captureAngleCta, { angle: nextAngle.label }, displayLocale)}
          </FxButton>
        ) : (
          <FxButton
            theme={theme}
            variant="primary"
            full
            size="lg"
            iconRight="chevron-right"
            disabled={!allDone || props.submitting === true}
            onPress={() => {
              if (!allDone || props.submitting === true) return;
              if (hasBackendReadback && props.onContinue !== undefined) {
                props.onContinue();
                return;
              }
              props.onSubmit();
            }}
            accessibilityLabel={submitAccessibilityLabel}
          >
            {props.submitting === true ? copy.savingPhotos : submitCtaLabel}
          </FxButton>
        )}
      </AkFooter>
    </View>
  );
}
