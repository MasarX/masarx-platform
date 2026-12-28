// Mobile V2 KYC Vehicle screen — pixel-faithful port of design source
// flow-onboard.jsx ScrKycVehicle. Step 2 of 4: capture the Istimara
// registration card, then OCR-confirm plate, year, make/model, and VIN.
// Insurance + Mulkia expiry are pulled from MoT registry automatically.
//
// Stateless: parent owns the istimara status + every text field +
// scan callback. The submit gate matches the source (plate >= 5,
// VIN >= 8, istimara not pending).

import * as React from "react";
import { formatMobileV2UserError } from "./mobile-display-error";
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Text as NativeText,
  TextInput,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText, resolveFieldOpsInputStyle } from "./mobile-v2-text";
import { useCameraPermissions } from "expo-camera";

import {
  formatFieldOpsTemplate,
  formatFieldOpsVehicleState,
  getStrings,
  isolateFieldOpsValue,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "./i18n";
import { formatMobileV2Number, normalizeFieldOpsDigits } from "./mobile-v2-ops-helpers";
import { deleteTemporaryCameraPhoto } from "./mobile-camera-cleanup";
import { MobileV2CameraCard, type MobileV2CameraHandle } from "./mobile-v2-camera-card";
import { AK_SCREEN, AkFooter, AkGroup, AkLabel, AkNote, AkSteps, AkTile, akText } from "./mobile-v2-account-kit";
import { FxButton, FxChip, FxRow } from "./mobile-v2-primitives";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import { MOBILE_V2_FONT_MONO, MOBILE_V2_FONT_SANS, MOBILE_V2_RADII, MOBILE_V2_TYPE_WEIGHTS, type MobileV2Theme } from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type MobileV2IstimaraStatus = "pending" | "uploaded" | "approved" | "rejected";

export interface MobileV2IstimaraCapture {
  readonly base64: string;
  readonly mimeType: "image/jpeg";
  readonly extension: "jpg";
  readonly capturedAt: string;
}

export interface MobileV2KycVehicleReadbackCard {
  readonly reviewReason?: string | null;
  readonly vehicleId: string;
  readonly plate: string;
  readonly state: string;
  readonly decisionLogId: string;
  readonly submittedAt?: string | null;
}

export interface MobileV2KycVehicleScreenProps {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly istimaraStatus: MobileV2IstimaraStatus;
  readonly plate: string;
  readonly vin: string;
  readonly year: string;
  readonly model: string;
  readonly onScanIstimara: (capture?: MobileV2IstimaraCapture) => void | Promise<void>;
  /** Omit when no file picker backs it; the button is then left out. */
  readonly onUploadIstimara?: () => void;
  readonly onPlateChange: (next: string) => void;
  readonly onVinChange: (next: string) => void;
  readonly onYearChange: (next: string) => void;
  readonly onModelChange: (next: string) => void;
  readonly onSubmit: () => void;
  readonly onBack?: () => void;
  readonly requireCameraCapture?: boolean;
  readonly captureBusy?: boolean;
  readonly captureError?: string | null;
  readonly submitting?: boolean;
  readonly readbackError?: string | null;
  readonly latestReadback?: MobileV2KycVehicleReadbackCard | null;
  readonly style?: StyleProp<ViewStyle>;
}

const INPUT_BASE = {
  minHeight: 50,
  paddingHorizontal: 14,
  borderWidth: 1,
  borderRadius: MOBILE_V2_RADII.button,
  width: "100%" as const,
  fontSize: 15,
};

export function MobileV2KycVehicleScreen(
  props: MobileV2KycVehicleScreenProps,
): React.ReactElement {
  const { theme, istimaraStatus, plate, vin, year, model } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.kycVehicleScreen;
  const sharedCopy = strings.kycOnboarding;
  const writingDirection = resolveDirectionForLocale(locale);
  const textAlign = writingDirection === "rtl" ? "right" : "left";
  const text = akText(theme, writingDirection);
  // Plates, years and chassis numbers read left to right in both languages.
  const codeInput = {
    ...INPUT_BASE,
    fontFamily: MOBILE_V2_FONT_MONO,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
    backgroundColor: theme.surface,
    borderColor: theme.borderStrong,
    color: theme.ink,
    writingDirection: "ltr",
    textAlign,
  } as const;
  const platePlaceholder = formatFieldOpsTemplate(
    copy.platePlaceholder,
    { digits: formatMobileV2Number(0, displayLocale, { minimumIntegerDigits: 4 }) },
    displayLocale,
  );
  const [cameraOpen, setCameraOpen] = React.useState(false);
  const [cameraError, setCameraError] = React.useState<string | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = React.useRef<MobileV2CameraHandle | null>(null);
  const busy = props.submitting === true || props.captureBusy === true;
  const valid =
    plate.trim().length >= 5 && vin.trim().length >= 8 && /^\d{4}$/.test(year) && model.trim() !== ""
    // A rejected card needs a new photo.
    && (istimaraStatus === "uploaded" || istimaraStatus === "approved") && !busy;
  const captureError = props.captureError ?? cameraError;
  const handleScanPress = React.useCallback(async (): Promise<void> => {
    if (busy) return;
    setCameraError(null);
    if (props.requireCameraCapture !== true) {
      await props.onScanIstimara();
      return;
    }
    if (cameraPermission?.granted !== true) {
      const nextPermission = await requestCameraPermission();
      if (nextPermission.granted !== true) {
        setCameraError(copy.cameraPermissionError);
        return;
      }
    }
    setCameraOpen(true);
  }, [busy, cameraPermission?.granted, copy.cameraPermissionError, props, requestCameraPermission]);
  const captureCameraPhoto = async (): Promise<void> => {
    if (busy) return;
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
      await props.onScanIstimara({
        base64,
        mimeType: "image/jpeg",
        extension: "jpg",
        capturedAt: new Date().toISOString(),
      });
      setCameraOpen(false);
    } catch (error) {
      setCameraError(formatMobileV2UserError(error, copy.cameraCaptureFailedError, strings.routeReadAccess.title));
    } finally {
      if (capturedPhoto) {
        void deleteTemporaryCameraPhoto(capturedPhoto);
      }
    }
  };
  const captured = istimaraStatus === "uploaded" || istimaraStatus === "approved";
  const statusTone =
    istimaraStatus === "approved"
      ? "success"
      : istimaraStatus === "uploaded"
        ? "info"
        : istimaraStatus === "rejected"
          ? "danger"
          : "warning";
  const statusLabel =
    istimaraStatus === "approved"
      ? copy.statusApproved
      : istimaraStatus === "uploaded"
        ? copy.statusScanned
        : istimaraStatus === "rejected"
          ? copy.statusRejected
          : copy.statusRequired;

  return (
    <KeyboardAvoidingView
      style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={AK_SCREEN}>
        <AkSteps theme={theme} step={2} total={4} />
        <AkGroup theme={theme}>
          <View style={{ padding: 14, rowGap: 12 }}>
            <FxRow justify="space-between" align="center" gap={12}>
              <Text style={{ ...text.title, flexShrink: 1 }}>{copy.cardTitle}</Text>
              <FxChip theme={theme} tone={statusTone}>{statusLabel}</FxChip>
            </FxRow>
            <FxRow gap={12} align="center">
              <AkTile theme={theme} size={44} icon={captured ? "check" : "scan"} tone={captured ? "success" : "neutral"} />
              <Text style={{ ...text.sub, flex: 1, minWidth: 0, color: theme.inkSoft }}>
                {captured ? copy.capturedHint : copy.tapToScan}
              </Text>
            </FxRow>
            <FxRow gap={8}>
              {props.onUploadIstimara === undefined ? null : (
                <FxButton
                  theme={theme}
                  variant="ghost"
                  size="md"
                  icon="doc"
                  disabled={busy}
                  onPress={props.onUploadIstimara}
                  accessibilityLabel={copy.uploadDocA11y}
                >
                  {sharedCopy.uploadCta}
                </FxButton>
              )}
              <FxButton
                theme={theme}
                variant={captured ? "soft" : "primary"}
                size="md"
                icon="scan"
                disabled={busy}
                onPress={() => { void handleScanPress(); }}
                accessibilityLabel={copy.scanCardA11y}
                style={{ flex: 1 }}
              >
                {captured ? copy.scanAgainCta : copy.scanCardCta}
              </FxButton>
            </FxRow>
          </View>
        </AkGroup>

        {cameraOpen ? (
          <MobileV2CameraCard
            theme={theme}
            cameraRef={cameraRef}
            busy={busy}
            captureLabel={busy ? sharedCopy.registering : copy.captureIstimaraCta}
            cancelLabel={sharedCopy.cancel}
            onCapture={() => { void captureCameraPhoto(); }}
            onCancel={() => setCameraOpen(false)}
          />
        ) : null}

        <View style={{ rowGap: 8 }}>
          <AkLabel theme={theme} dir={writingDirection}>{copy.plateLabel}</AkLabel>
          <TextInput
            value={plate}
            onChangeText={(t) => props.onPlateChange(t.toUpperCase())}
            placeholder={platePlaceholder}
            placeholderTextColor={theme.muted}
            autoCapitalize="characters"
            autoCorrect={false}
            accessibilityLabel={copy.plateA11y}
            style={resolveFieldOpsInputStyle(codeInput, plate, platePlaceholder)}
          />
        </View>
        <FxRow gap={12} align="flex-start">
          <View style={{ flex: 1, minWidth: 0, rowGap: 8 }}>
            <AkLabel theme={theme} dir={writingDirection}>{copy.yearLabel}</AkLabel>
            <TextInput
              value={year}
              onChangeText={(t) => props.onYearChange(normalizeFieldOpsDigits(t).replace(/\D/g, "").slice(0, 4))}
              keyboardType="number-pad"
              accessibilityLabel={copy.yearA11y}
              style={resolveFieldOpsInputStyle(codeInput, year)}
            />
          </View>
          <View style={{ flex: 1, minWidth: 0, rowGap: 8 }}>
            <AkLabel theme={theme} dir={writingDirection}>{copy.makeModelLabel}</AkLabel>
            <TextInput
              value={model}
              onChangeText={props.onModelChange}
              accessibilityLabel={copy.makeModelA11y}
              style={{ ...codeInput, fontFamily: MOBILE_V2_FONT_SANS, writingDirection }}
            />
          </View>
        </FxRow>
        <View style={{ rowGap: 8 }}>
          <AkLabel theme={theme} dir={writingDirection}>{copy.vinLabel}</AkLabel>
          <TextInput
            value={vin}
            onChangeText={(t) => props.onVinChange(t.toUpperCase())}
            autoCapitalize="characters"
            autoCorrect={false}
            accessibilityLabel={copy.vinA11y}
            style={resolveFieldOpsInputStyle(codeInput, vin)}
          />
        </View>
        <Text style={text.sub}>{copy.fieldsNotice}</Text>

        {captureError !== null && captureError !== undefined ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="danger">{captureError}</AkNote>
        ) : props.readbackError !== null && props.readbackError !== undefined ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="danger">{props.readbackError}</AkNote>
        ) : props.latestReadback !== null && props.latestReadback !== undefined && istimaraStatus !== "rejected" ? (
          <AkNote theme={theme} dir={writingDirection} icon="check" tone="success">
            {formatFieldOpsTemplate(
              copy.updateConfirmed,
              {
                plate: isolateFieldOpsValue(props.latestReadback.plate, displayLocale),
                state: formatFieldOpsVehicleState(props.latestReadback.state, strings),
              },
              displayLocale,
            )}
          </AkNote>
        ) : istimaraStatus === "rejected" && props.latestReadback?.reviewReason ? (
          <AkNote theme={theme} dir={writingDirection} icon="alert" tone="warning">
            {formatFieldOpsTemplate(
              strings.kycDocsScreen.reviewReason,
              { reason: isolateFieldOpsValue(props.latestReadback.reviewReason, displayLocale) },
              displayLocale,
            )}
          </AkNote>
        ) : null}
      </ScrollView>

      <AkFooter theme={theme}>
        <FxButton
          theme={theme}
          variant={valid ? "primary" : "soft"}
          full
          size="lg"
          iconRight={valid ? "chevron-right" : undefined}
          disabled={!valid}
          onPress={() => valid && props.onSubmit()}
          accessibilityLabel={copy.submitA11y}
        >
          {copy.submitCta}
        </FxButton>
      </AkFooter>
    </KeyboardAvoidingView>
  );
}
