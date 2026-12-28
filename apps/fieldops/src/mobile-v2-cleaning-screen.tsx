// Mobile V2 Vehicle Cleaning screen — pixel-faithful port of design
// source flow-onboard.jsx ScrCleaning. Step 4 of 4: daily cleaning
// attestation. Items are data-driven (cabin/cargo/glass/odour/plate
// etc.) and submission is gated until every item is checked AND a
// proof photo of the cargo bay is captured. The captured photo tile
// renders a faux cargo-bay silhouette + a time/GPS stamp passed in
// via props (zero-hardcoding for stamps).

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
import { useCameraPermissions } from "expo-camera";
import Svg, { Circle, G, Rect, Text as SvgText } from "react-native-svg";

import {
  formatFieldOpsReadbackState,
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { deleteTemporaryCameraPhoto } from "./mobile-camera-cleanup";
import { MobileV2CameraCard, type MobileV2CameraHandle } from "./mobile-v2-camera-card";
import { AK_SCREEN, AkCheckRow, AkFooter, AkGroup, AkNote, AkSteps, akText } from "./mobile-v2-account-kit";
import { FxButton } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { createFieldOpsText } from "./mobile-v2-text";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import { MOBILE_V2_FONT_MONO, type MobileV2Theme } from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2CleaningItem {
  readonly id: string;
  readonly label: string;
  readonly sub: string;
}

export interface MobileV2CleaningReadbackCard {
  readonly checkId: string;
  readonly decisionLogId: string;
  readonly state: string;
  readonly itemCount: number;
  readonly submittedAt?: string | null;
}

export interface MobileV2CleaningPhotoCapture {
  readonly base64: string;
  readonly mimeType: "image/jpeg";
  readonly extension: "jpg";
  readonly capturedAt: string;
}

export interface MobileV2CleaningScreenProps {
  readonly theme: MobileV2Theme;
  readonly items: ReadonlyArray<MobileV2CleaningItem>;
  readonly checkedIds: ReadonlyArray<string>;
  readonly photoCaptured: boolean;
  readonly locale?: string;
  /**
   * Stamp rendered on the captured photo specimen (e.g. "2026-05-02 · 06:42 · 24.71°N 46.67°E").
   * Required when `photoCaptured` is true; ignored otherwise.
   */
  readonly photoStamp?: string;
  readonly onToggleItem: (id: string) => void;
  readonly onCapturePhoto: (capture?: MobileV2CleaningPhotoCapture) => void | Promise<void>;
  readonly onSubmit: () => void;
  readonly onBack?: () => void;
  readonly latestReadback?: MobileV2CleaningReadbackCard | null;
  readonly readbackError?: string | null;
  readonly submitting?: boolean;
  readonly requireCameraCapture?: boolean;
  readonly captureBusy?: boolean;
  readonly captureError?: string | null;
  readonly style?: StyleProp<ViewStyle>;
}

function formatCleaningLoggedItems(
  itemCount: number,
  state: string,
  displayLocale: string,
  strings: FieldOpsStrings,
): string {
  const copy = strings.cleaningScreen;
  const template = selectFieldOpsPluralForm(
    copy,
    "loggedItems",
    displayLocale,
    itemCount,
  );
  return formatFieldOpsTemplate(
    template,
    {
      count: formatMobileV2Number(itemCount, displayLocale),
      state: formatFieldOpsReadbackState(state, strings),
    },
    displayLocale,
  );
}

function CargoBaySilhouette(props: {
  readonly chrome: string;
  readonly onChrome: string;
  readonly stamp?: string;
}): React.ReactElement {
  const { chrome, onChrome, stamp } = props;
  return (
    <Svg width="100%" height="100%" viewBox="0 0 320 140">
      <Rect x={0} y={0} width={320} height={140} fill={chrome} />
      <G opacity={0.5} fill="none" stroke={onChrome} strokeWidth={1.5}>
        <Rect x={80} y={50} width={160} height={60} rx={8} />
        <Rect x={92} y={62} width={136} height={36} rx={2} />
        <Circle cx={108} cy={118} r={10} />
        <Circle cx={212} cy={118} r={10} />
      </G>
      {stamp !== undefined && stamp.length > 0 ? (
        <SvgText
          x={16}
          y={128}
          fontSize={10}
          fill={onChrome}
          opacity={0.7}
          fontFamily={MOBILE_V2_FONT_MONO}
        >
          {stamp}
        </SvgText>
      ) : null}
    </Svg>
  );
}

export function MobileV2CleaningScreen(
  props: MobileV2CleaningScreenProps,
): React.ReactElement {
  const { theme, items, checkedIds, photoCaptured } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.cleaningScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const [cameraOpen, setCameraOpen] = React.useState(false);
  const [cameraError, setCameraError] = React.useState<string | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = React.useRef<MobileV2CameraHandle | null>(null);
  const checkedSet = React.useMemo(() => new Set(checkedIds), [checkedIds]);
  const allItemsChecked = items.length > 0 && items.every((i) => checkedSet.has(i.id));
  const allOk = allItemsChecked && photoCaptured;
  const busy = props.submitting === true || props.captureBusy === true;
  const canSubmit = allOk && !busy;
  const captureError = props.captureError ?? cameraError;
  const left = items.filter((i) => !checkedSet.has(i.id)).length;
  // Every item is ticked and only the photo is missing: the button takes it.
  const photoNext = allItemsChecked && !photoCaptured;
  const submitLabel = props.submitting
    ? copy.savingCta
    : allOk
      ? copy.submitReadyCta
      : photoNext
        ? copy.addPhotoCta
        : formatFieldOpsTemplate(
            selectFieldOpsPluralForm(strings.checklistScreen, "checksLeft", displayLocale, left),
            { count: formatMobileV2Number(left, displayLocale) },
            displayLocale,
          );
  const handlePhotoPress = React.useCallback(async (): Promise<void> => {
    if (busy) return;
    setCameraError(null);
    if (props.requireCameraCapture !== true) {
      await props.onCapturePhoto();
      return;
    }
    if (cameraPermission?.granted !== true) {
      const nextPermission = await requestCameraPermission();
      if (nextPermission.granted !== true) {
        setCameraError(copy.cameraPermissionRequired);
        return;
      }
    }
    setCameraOpen(true);
  }, [busy, cameraPermission?.granted, copy.cameraPermissionRequired, props, requestCameraPermission]);
  const captureCameraPhoto = async (): Promise<void> => {
    if (busy) return;
    const camera = cameraRef.current;
    if (camera?.takePictureAsync === undefined) {
      setCameraError(copy.cameraNotReady);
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
        setCameraError(copy.cameraNoImage);
        return;
      }
      await props.onCapturePhoto({
        base64,
        mimeType: "image/jpeg",
        extension: "jpg",
        capturedAt: new Date().toISOString(),
      });
      setCameraOpen(false);
    } catch (error) {
      setCameraError(formatMobileV2UserError(error, copy.cameraCaptureFailed, strings.routeReadAccess.title));
    } finally {
      if (capturedPhoto) {
        void deleteTemporaryCameraPhoto(capturedPhoto);
      }
    }
  };

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={AK_SCREEN}>
        <AkSteps theme={theme} step={4} total={4} />
        <AkGroup theme={theme}>
          {items.map((i) => (
            <AkCheckRow
              key={i.id}
              theme={theme}
              dir={writingDirection}
              title={i.label}
              sub={i.sub}
              checked={checkedSet.has(i.id)}
              onPress={() => props.onToggleItem(i.id)}
              accessibilityLabel={formatFieldOpsTemplate(copy.itemA11y, { label: i.label, sub: i.sub }, displayLocale)}
            />
          ))}
        </AkGroup>

        {cameraOpen ? (
          <MobileV2CameraCard
            theme={theme}
            cameraRef={cameraRef}
            busy={busy}
            captureLabel={busy ? copy.registeringEvidence : copy.captureEvidence}
            cancelLabel={strings.confirm.cancelButton}
            onCapture={() => { void captureCameraPhoto(); }}
            onCancel={() => setCameraOpen(false)}
          />
        ) : null}

        <Pressable
          onPress={() => { void handlePhotoPress(); }}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={photoCaptured ? copy.photoCapturedA11y : copy.takePhotoA11y}
          accessibilityState={{ selected: photoCaptured }}
        >
          <AkGroup theme={theme}>
            <View
              style={{
                height: photoCaptured ? 140 : 96,
                backgroundColor: photoCaptured ? theme.chrome : theme.surfaceAlt,
                alignItems: "center",
                justifyContent: "center",
                rowGap: 8,
              }}
            >
              {photoCaptured ? (
                <CargoBaySilhouette chrome={theme.chrome} onChrome={theme.onChrome} stamp={props.photoStamp} />
              ) : (
                <>
                  <FxIcon name="camera" size={24} color={theme.ink} />
                  <Text style={{ ...akText(theme).title, textAlign: "center" }}>{copy.tapToCapturePhoto}</Text>
                </>
              )}
            </View>
            {photoCaptured ? (
              <View style={{ flexDirection: "row", alignItems: "center", columnGap: 8, paddingHorizontal: 14, paddingVertical: 10 }}>
                <FxIcon name="check" size={18} color={theme.success} />
                <Text style={akText(theme, writingDirection).title}>{copy.tapToCapturePhoto}</Text>
              </View>
            ) : null}
          </AkGroup>
        </Pressable>

        {captureError !== null && captureError !== undefined ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="danger">{captureError}</AkNote>
        ) : null}
        {props.readbackError !== undefined && props.readbackError !== null ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="danger">{props.readbackError}</AkNote>
        ) : props.latestReadback !== undefined && props.latestReadback !== null ? (
          <AkNote theme={theme} dir={writingDirection} icon="check-double" tone="success">
            {formatCleaningLoggedItems(
              props.latestReadback.itemCount,
              props.latestReadback.state,
              displayLocale,
              strings,
            )}
          </AkNote>
        ) : null}
      </ScrollView>

      <AkFooter theme={theme}>
        <FxButton
          theme={theme}
          variant={canSubmit || photoNext ? "primary" : "soft"}
          full
          size="lg"
          icon={photoNext ? "camera" : canSubmit ? "check" : undefined}
          disabled={photoNext ? busy || cameraOpen : !canSubmit}
          onPress={() => {
            if (photoNext) void handlePhotoPress();
            else if (canSubmit) props.onSubmit();
          }}
          accessibilityLabel={submitLabel}
        >
          {submitLabel}
        </FxButton>
      </AkFooter>
    </View>
  );
}
