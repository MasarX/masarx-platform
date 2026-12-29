// #983: V2 stop parcel scan sheet. Camera or handheld-scanner input, as the
// scan policy allows. #602: when the policy allows manual entry, the driver
// can type the parcel code and pick a reason from the lookup. The
// orchestrator owns the write and readback and passes the result back as
// `status`.

import * as React from "react";
import { Linking, Pressable, Text as NativeText, TextInput, View, useWindowDimensions } from "react-native";
import { createFieldOpsText, resolveFieldOpsInputStyle } from "./mobile-v2-text";
import { CameraView, useCameraPermissions } from "expo-camera";

import { StatusText } from "./mobile-status-announcement";
import { getStrings, resolveLocaleCode } from "./i18n";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import type { MobilePlatform } from "./mobile-shell-policy";
import {
  MOBILE_SCAN_CAMERA_BARCODE_TYPES,
  type MobileScanEntryMode,
  type MobileScanInputMode,
  normalizeScanBarcode,
  resolveEffectiveScanInputMode,
} from "./mobile-shell-scan-input";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { MOBILE_V2_BOTTOM_SHEET_DEFAULT_HEIGHT_FRACTION } from "./mobile-v2-bottom-sheet-layering";
import type { MobileV2StopScanReason } from "./mobile-v2-stop-parcel-scan";
import { FxButton, FxChip, FxCol, FxRow } from "./mobile-v2-primitives";
import {
  MOBILE_V2_CAMERA_PANEL_SHEET_HEIGHT_FRACTION,
  MOBILE_V2_DIMENSIONS,
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

// Same window as the older ScanScreen: one label held in view scans once.
const CAMERA_REPEAT_MS = 1200;

/**
 * #1115: size the parcel scan camera panel from the bottom sheet's layout
 * fraction and the V2 camera-panel dimension tokens rather than a fixed height.
 */
export function resolveMobileV2StopScanCameraPanelHeight(windowHeight: number): number {
  const min = MOBILE_V2_DIMENSIONS.cameraPanelMinHeight;
  const max = MOBILE_V2_DIMENSIONS.cameraPanelMaxHeight;
  if (!Number.isFinite(windowHeight) || windowHeight <= 0) {
    return min;
  }
  const target = Math.round(
    windowHeight *
      MOBILE_V2_BOTTOM_SHEET_DEFAULT_HEIGHT_FRACTION *
      MOBILE_V2_CAMERA_PANEL_SHEET_HEIGHT_FRACTION,
  );
  return Math.min(max, Math.max(min, target));
}

export interface MobileV2StopParcelScanStatus {
  readonly tone: "info" | "success" | "error";
  readonly text: string;
}

export interface MobileV2StopParcelScanSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly locale?: string | null;
  readonly platform: MobilePlatform;
  readonly modes: ReadonlyArray<MobileScanEntryMode>;
  readonly busy: boolean;
  readonly status: MobileV2StopParcelScanStatus | null;
  /** Manual-entry reasons, already labelled; read only when `modes` has `manual_entry`. */
  readonly reasons: ReadonlyArray<MobileV2StopScanReason>;
  readonly reasonsState: "loading" | "error" | "ready";
  readonly onRetryReasons: () => void;
  readonly onBarcode: (barcode: string, mode: MobileScanEntryMode, reasonCode?: string) => void;
  /** #678: the pickup detail reuses this sheet with its own title and, for "Add manually", manual entry. */
  readonly title?: string;
  readonly initialMode?: MobileScanEntryMode;
  /** #678/#1892: identifies the scan target so local state resets without remounting the sheet. */
  readonly sessionKey?: string;
  readonly onClose: () => void;
}

export function MobileV2StopParcelScanSheet(
  props: MobileV2StopParcelScanSheetProps,
): React.ReactElement {
  const { theme } = props;
  const { height: windowHeight } = useWindowDimensions();
  const cameraPanelHeight = resolveMobileV2StopScanCameraPanelHeight(windowHeight);
  const strings = getStrings(resolveLocaleCode(props.locale));
  const copy = strings.stopScan;
  const [pickedMode, setPickedMode] = React.useState<MobileScanEntryMode | null>(props.initialMode ?? null);
  const manualAllowed = props.modes.includes("manual_entry");
  // A device mode stays the default; manual entry is the driver's pick.
  const mode: MobileScanEntryMode | null = pickedMode === "manual_entry" && manualAllowed
    ? "manual_entry"
    : resolveEffectiveScanInputMode({
      storedMode: pickedMode,
      platform: props.platform,
      allowedModes: props.modes.filter((option): option is MobileScanInputMode => option !== "manual_entry"),
    }) ?? (manualAllowed ? "manual_entry" : null);
  const [scannerText, setScannerText] = React.useState("");
  const scannerTextRef = React.useRef("");
  const scannerInputRef = React.useRef<TextInput>(null);
  const [manualCode, setManualCode] = React.useState("");
  const [pickedReason, setPickedReason] = React.useState<string | null>(null);
  const reasonCode = props.reasons.some((reason) => reason.code === pickedReason) ? pickedReason : null;
  const [permission, requestPermission] = useCameraPermissions();
  const lastCameraScan = React.useRef<{ data: string; at: number } | null>(null);

  // #678/#1892: reset local input/mode state when opening or switching targets
  // without remounting MobileV2BottomSheet. Never reset while closing so an
  // active 200 ms exit slide does not flip mode or steal focus back.
  React.useEffect(() => {
    if (!props.visible) return;
    scannerTextRef.current = "";
    lastCameraScan.current = null;
    scannerInputRef.current?.clear();
    setScannerText("");
    setManualCode("");
    setPickedReason(null);
    setPickedMode(props.initialMode ?? null);
  }, [props.visible, props.sessionKey, props.initialMode]);

  // Keep handheld-scanner focus active when the sheet opens or switches back to
  // scanner mode while already mounted.
  React.useEffect(() => {
    if (props.visible && mode === "scanner") {
      scannerInputRef.current?.focus();
    }
  }, [props.visible, mode, props.sessionKey]);

  // The next parcel starts from an empty code once the stop confirms this one.
  React.useEffect(() => {
    if (props.status?.tone === "success") setManualCode("");
  }, [props.status]);

  const submit = (raw: string, inputMode: MobileScanEntryMode, reason?: string): void => {
    const barcode = normalizeScanBarcode(raw);
    // The sheet stays mounted during its exit animation, after the target clears.
    // Scanner wedges can emit a burst while the previous batch is being
    // persisted. The in-memory pipeline owns ordering and duplicate checks, so
    // only camera/manual submissions are gated by the busy state.
    if (!props.visible || (props.busy && inputMode !== "scanner") || inputMode !== mode || !barcode) return;
    props.onBarcode(barcode, inputMode, reason);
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
  const inputStyle = {
    minHeight: MIN_TOUCH_TARGET_PX,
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
  } as const;

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={props.title ?? copy.title}
      primary={
        // The result sits with Done: under the form, a small phone scrolled it out of view.
        <FxCol gap={MOBILE_V2_SPACING.lg}>
          {props.busy ? (
            <StatusText style={textStyle} politeness="polite">{copy.recording}</StatusText>
          ) : props.status ? (
            <StatusText
              style={{ ...textStyle, color: statusColor }}
              politeness={props.status.tone === "error" ? "assertive" : "polite"}
              testID="mobile-v2-stop-scan-status"
            >
              {props.status.text}
            </StatusText>
          ) : null}
          <FxButton theme={theme} variant="primary" full size="lg" onPress={props.onClose} testID="mobile-v2-stop-scan-done">
            {copy.done}
          </FxButton>
        </FxCol>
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
                style={{ minHeight: MIN_TOUCH_TARGET_PX, justifyContent: "center" }}
              >
                <FxChip theme={theme} tone={mode === option ? "accent" : "neutral"}>
                  {option === "camera"
                    ? strings.scan.modeCamera
                    : option === "scanner" ? strings.scan.modeScanner : copy.modeManual}
                </FxChip>
              </Pressable>
            ))}
          </FxRow>
        ) : null}

        {mode === "camera" ? (
          permission?.granted === true ? (
            <FxCol gap={MOBILE_V2_SPACING.md}>
              <Text style={textStyle}>{copy.cameraHint}</Text>
              <View
                testID="mobile-v2-stop-scan-camera-panel"
                style={{ height: cameraPanelHeight, borderRadius: MOBILE_V2_RADII.input, overflow: "hidden" }}
              >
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
                  accessibilityLabel={`${strings.scan.openSettings} — ${strings.actionAccessibility.settingsCamera}`}
                >
                  {strings.scan.openSettings}
                </FxButton>
              ) : (
                <FxButton
                  theme={theme}
                  variant="soft"
                  onPress={() => { void requestPermission(); }}
                  accessibilityLabel={`${strings.scan.grantPermission} — ${strings.actionAccessibility.grantCamera}`}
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
              ref={scannerInputRef}
              value={scannerText}
              onChangeText={(next) => {
                scannerTextRef.current = next;
                setScannerText(next);
              }}
              onSubmitEditing={(event) => {
                const eventText = event?.nativeEvent?.text;
                const raw = typeof eventText === "string" && eventText.trim().length > 0
                  ? eventText
                  : (scannerTextRef.current || scannerText);
                submit(raw, "scanner");
                scannerTextRef.current = "";
                scannerInputRef.current?.clear();
                setScannerText("");
              }}
              autoFocus={props.visible}
              blurOnSubmit={false}
              showSoftInputOnFocus={false}
              autoCapitalize="none"
              autoCorrect={false}
              editable={mode === "scanner" || !props.busy}
              accessibilityLabel={strings.scan.barcodePlaceholder}
              placeholder={strings.scan.barcodePlaceholder}
              placeholderTextColor={theme.muted}
              testID="mobile-v2-stop-scan-scanner-input"
              style={resolveFieldOpsInputStyle(inputStyle, scannerText, strings.scan.barcodePlaceholder)}
            />
          </FxCol>
        ) : mode === "manual_entry" ? (
          // Column order is the focus order: code, reason, record. It mirrors in RTL.
          <FxCol gap={MOBILE_V2_SPACING.md}>
            <Text style={textStyle}>{copy.manualHint}</Text>
            <Text style={{ ...textStyle, color: theme.ink }} nativeID="mobile-v2-stop-scan-manual-code-label">
              {copy.manualCodeLabel}
            </Text>
            <TextInput
              value={manualCode}
              onChangeText={setManualCode}
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel={copy.manualCodeLabel}
              accessibilityLabelledBy="mobile-v2-stop-scan-manual-code-label"
              placeholder={strings.scan.barcodePlaceholder}
              placeholderTextColor={theme.muted}
              testID="mobile-v2-stop-scan-manual-code"
              style={resolveFieldOpsInputStyle(inputStyle, manualCode, strings.scan.barcodePlaceholder)}
            />
            <Text style={{ ...textStyle, color: theme.ink }}>{copy.manualReasonLabel}</Text>
            {props.reasonsState === "loading" ? (
              <StatusText style={textStyle} politeness="polite">{copy.reasonsLoading}</StatusText>
            ) : props.reasonsState === "error" || props.reasons.length === 0 ? (
              <FxCol gap={MOBILE_V2_SPACING.md}>
                <StatusText
                  style={{ ...textStyle, color: theme.danger }}
                  politeness="assertive"
                  testID="mobile-v2-stop-scan-reasons-error"
                >
                  {copy.reasonsUnavailable}
                </StatusText>
                <FxButton theme={theme} variant="soft" onPress={props.onRetryReasons}>
                  {copy.reasonsRetry}
                </FxButton>
              </FxCol>
            ) : (
              <View accessibilityRole="radiogroup" accessibilityLabel={copy.manualReasonLabel}>
                <FxCol gap={MOBILE_V2_SPACING.md}>
                  {props.reasons.map((reason) => {
                    const active = reason.code === reasonCode;
                    return (
                      <Pressable
                        key={reason.code}
                        onPress={() => setPickedReason(reason.code)}
                        accessibilityRole="radio"
                        accessibilityLabel={reason.label}
                        accessibilityState={{ checked: active }}
                        aria-checked={active}
                        testID={`mobile-v2-stop-scan-reason-${reason.code}`}
                        style={{
                          minHeight: MIN_TOUCH_TARGET_PX,
                          justifyContent: "center",
                          borderWidth: 1,
                          borderColor: active ? theme.accent : theme.border,
                          backgroundColor: active ? theme.accentSoft : theme.surface,
                          borderRadius: MOBILE_V2_RADII.input,
                          paddingHorizontal: MOBILE_V2_SPACING["2xl"],
                        }}
                      >
                        <Text style={{ ...textStyle, color: theme.ink }}>{reason.label}</Text>
                      </Pressable>
                    );
                  })}
                </FxCol>
              </View>
            )}
            <FxButton
              theme={theme}
              variant="soft"
              size="lg"
              full
              disabled={props.busy || reasonCode === null || normalizeScanBarcode(manualCode) === ""}
              onPress={() => { if (reasonCode !== null) submit(manualCode, "manual_entry", reasonCode); }}
              testID="mobile-v2-stop-scan-manual-submit"
            >
              {copy.manualSubmit}
            </FxButton>
          </FxCol>
        ) : null}
      </FxCol>
    </MobileV2BottomSheet>
  );
}
