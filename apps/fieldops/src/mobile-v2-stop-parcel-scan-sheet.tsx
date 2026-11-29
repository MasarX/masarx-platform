// #983: V2 stop parcel scan sheet. Camera or handheld-scanner input only,
// as the scan policy allows; manual entry is #602. The orchestrator owns
// the write and readback and passes the result back as `status`.

import * as React from "react";
import { Linking, Pressable, Text, TextInput, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";

import { getStrings, resolveLocaleCode } from "./i18n";
import type { MobilePlatform } from "./mobile-shell-policy";
import {
  MOBILE_SCAN_CAMERA_BARCODE_TYPES,
  type MobileScanInputMode,
  normalizeScanBarcode,
  resolveEffectiveScanInputMode,
} from "./mobile-shell-scan-input";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { FxButton, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  type MobileV2Theme,
} from "./mobile-v2-themes";

// Same window as the older ScanScreen: one label held in view scans once.
const CAMERA_REPEAT_MS = 1200;

export interface MobileV2StopParcelScanStatus {
  readonly tone: "info" | "success" | "error";
  readonly text: string;
}

export interface MobileV2StopParcelScanSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly locale?: string | null;
  readonly platform: MobilePlatform;
  readonly modes: ReadonlyArray<MobileScanInputMode>;
  readonly busy: boolean;
  readonly status: MobileV2StopParcelScanStatus | null;
  readonly onBarcode: (barcode: string, mode: MobileScanInputMode) => void;
  readonly onClose: () => void;
}

export function MobileV2StopParcelScanSheet(
  props: MobileV2StopParcelScanSheetProps,
): React.ReactElement {
  const { theme } = props;
  const strings = getStrings(resolveLocaleCode(props.locale));
  const copy = strings.stopScan;
  const [pickedMode, setPickedMode] = React.useState<MobileScanInputMode | null>(null);
  const mode = resolveEffectiveScanInputMode({
    storedMode: pickedMode,
    platform: props.platform,
    allowedModes: [...props.modes],
  });
  const [scannerText, setScannerText] = React.useState("");
  const [permission, requestPermission] = useCameraPermissions();
  const lastCameraScan = React.useRef<{ data: string; at: number } | null>(null);

  const submit = (raw: string, inputMode: MobileScanInputMode): void => {
    const barcode = normalizeScanBarcode(raw);
    if (!barcode || props.busy) return;
    props.onBarcode(barcode, inputMode);
  };
  const onCameraScan = (result: { data?: string }): void => {
    const data = normalizeScanBarcode(String(result.data ?? ""));
    const now = Date.now();
    const last = lastCameraScan.current;
    if (!data || (last && last.data === data && now - last.at < CAMERA_REPEAT_MS)) return;
    lastCameraScan.current = { data, at: now };
    submit(data, "camera");
  };

  const statusColor = props.status?.tone === "error"
    ? theme.danger
    : props.status?.tone === "success" ? theme.success : theme.inkSoft;
  const textStyle = {
    fontSize: MOBILE_V2_TYPE_SIZES.body,
    fontFamily: MOBILE_V2_FONT_SANS,
    color: theme.inkSoft,
  } as const;

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      primary={
        <FxButton theme={theme} variant="primary" full size="lg" onPress={props.onClose} testID="mobile-v2-stop-scan-done">
          {copy.done}
        </FxButton>
      }
    >
      <FxCol gap={MOBILE_V2_SPACING["2xl"]} style={{ paddingVertical: MOBILE_V2_SPACING.lg }}>
        {props.modes.length > 1 ? (
          <FxRow gap={MOBILE_V2_SPACING.md}>
            {props.modes.map((option) => (
              <Pressable
                key={option}
                onPress={() => setPickedMode(option)}
                accessibilityRole="button"
                accessibilityState={{ selected: mode === option }}
                hitSlop={8}
              >
                <FxChip theme={theme} tone={mode === option ? "accent" : "neutral"}>
                  {option === "camera" ? strings.scan.modeCamera : strings.scan.modeScanner}
                </FxChip>
              </Pressable>
            ))}
          </FxRow>
        ) : null}

        {mode === "camera" ? (
          permission?.granted === true ? (
            <FxCol gap={MOBILE_V2_SPACING.md}>
              <Text style={textStyle}>{copy.cameraHint}</Text>
              <View style={{ height: 220, borderRadius: MOBILE_V2_RADII.input, overflow: "hidden" }}>
                <CameraView
                  style={{ flex: 1 }}
                  facing="back"
                  onBarcodeScanned={props.busy ? undefined : onCameraScan}
                  barcodeScannerSettings={{ barcodeTypes: MOBILE_SCAN_CAMERA_BARCODE_TYPES }}
                />
              </View>
            </FxCol>
          ) : (
            <FxCol gap={MOBILE_V2_SPACING.md}>
              <Text style={textStyle}>
                {permission?.canAskAgain === false ? strings.scan.permissionDenied : strings.scan.permissionPrompt}
              </Text>
              {permission?.canAskAgain === false ? (
                <FxButton
                  theme={theme}
                  variant="soft"
                  onPress={() => { void Linking.openSettings(); }}
                  accessibilityLabel={strings.actionAccessibility.settingsCamera}
                >
                  {strings.scan.openSettings}
                </FxButton>
              ) : (
                <FxButton
                  theme={theme}
                  variant="soft"
                  onPress={() => { void requestPermission(); }}
                  accessibilityLabel={strings.actionAccessibility.grantCamera}
                >
                  {strings.scan.grantPermission}
                </FxButton>
              )}
            </FxCol>
          )
        ) : mode === "scanner" ? (
          <FxCol gap={MOBILE_V2_SPACING.md}>
            <Text style={textStyle}>{copy.scannerHint}</Text>
            <TextInput
              value={scannerText}
              onChangeText={setScannerText}
              onSubmitEditing={() => { submit(scannerText, "scanner"); setScannerText(""); }}
              autoFocus
              blurOnSubmit={false}
              showSoftInputOnFocus={false}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!props.busy}
              accessibilityLabel={strings.scan.barcodePlaceholder}
              placeholder={strings.scan.barcodePlaceholder}
              placeholderTextColor={theme.muted}
              testID="mobile-v2-stop-scan-scanner-input"
              style={{
                borderColor: theme.border,
                borderWidth: 1,
                borderRadius: MOBILE_V2_RADII.input,
                backgroundColor: theme.surface,
                color: theme.ink,
                fontFamily: MOBILE_V2_FONT_MONO,
                fontSize: MOBILE_V2_TYPE_SIZES.body,
                paddingHorizontal: MOBILE_V2_SPACING["2xl"],
                paddingVertical: MOBILE_V2_SPACING.xl,
                // Barcodes read left to right in both locales.
                writingDirection: "ltr",
              }}
            />
          </FxCol>
        ) : null}

        {props.busy ? (
          <Text style={textStyle} accessibilityLiveRegion="polite">{copy.recording}</Text>
        ) : props.status ? (
          <Text
            style={{ ...textStyle, color: statusColor }}
            accessibilityRole={props.status.tone === "error" ? "alert" : "text"}
            accessibilityLiveRegion={props.status.tone === "error" ? "assertive" : "polite"}
            testID="mobile-v2-stop-scan-status"
          >
            {props.status.text}
          </Text>
        ) : null}
      </FxCol>
    </MobileV2BottomSheet>
  );
}
