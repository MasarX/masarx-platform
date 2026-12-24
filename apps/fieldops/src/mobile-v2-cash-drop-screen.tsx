// Mobile V2 Cash Drop screen — pixel-faithful port of design source
// flow-network-extras.jsx ScrCashDrop. Driver drops collected COD at
// the hub safe: hero card with direct numeric keypad input (counted
// vs expected + variance), one-tap Reset to expected above compact
// ±10/±50/±100 quick-adjust chips, variance card that appears only
// when counted ≠ expected (supervisor name + envelope photo capture),
// and submit CTA that flips success ↔ primary based on variance.
//
// The cash-drop resolver supplies the expected amount and currency.

import * as React from "react";
import {
  ActivityIndicator,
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
import { CameraView, useCameraPermissions } from "expo-camera";

import { FxButton, FxCard, FxCol, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { getStrings, resolveDirectionForLocale, resolveLocaleCode } from "./i18n";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";
import {
  applyMobileV2CashAdjust,
  computeMobileV2CashVariance,
  formatMobileV2Amount,
  formatMobileV2CurrencyCompact,
  isolateFieldOpsValue,
  MOBILE_V2_LEGACY_CASH_DROP_CURRENCY,
  parseMobileV2CashInput,
  resolveMobileV2CurrencySymbol,
  resolveSavedCashDropLines,
  shortFieldOpsId,
} from "./mobile-v2-ops-helpers";

const Text = createFieldOpsText(NativeText);

export interface MobileV2CashDropLastDrop {
  readonly decisionLogId: string;
  readonly state: string;
  readonly expectedSar: number;
  readonly actualSar: number;
  readonly varianceSar: number;
  readonly currency?: string;
  readonly supervisorName?: string | null;
  readonly submittedAt?: string | null;
  readonly photoId?: string | null;
  readonly photoArtifactRegistered?: boolean | null;
  readonly photoStorageKey?: string | null;
}

export interface MobileV2CashDropPhotoCapture {
  readonly base64: string;
  readonly mimeType: "image/jpeg";
  readonly extension: "jpg";
  readonly capturedAt: string;
}

export interface MobileV2CashDropScreenProps {
  readonly theme: MobileV2Theme;
  readonly expectedSar: number;
  /** `null`: nothing counted yet. Live mode starts here, never at the expected amount (#600). */
  readonly countedSar: number | null;
  readonly locale?: string;
  readonly supervisorName: string;
  readonly safeLocation: string;
  readonly lastDrop?: MobileV2CashDropLastDrop | null;
  /** Live mode passes the signing currency or null when signing is blocked. */
  readonly currency?: string | null;
  readonly mixedCurrencies?: boolean;
  readonly hasUnrecordedCash?: boolean;
  readonly unrecordedAmount?: number;
  /** When true, an envelope photo has been captured (variance approval). */
  readonly photoCaptured?: boolean;
  readonly photoArtifactId?: string | null;
  readonly photoCaptureBusy?: boolean;
  readonly photoCaptureError?: string | null;
  readonly requireCameraCapture?: boolean;
  readonly onCountedChange: (next: number) => void;
  readonly onSupervisorChange: (next: string) => void;
  readonly onCapturePhoto?: (capture?: MobileV2CashDropPhotoCapture) => void | Promise<void>;
  readonly onSubmit?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

const ADJUST_DELTAS: ReadonlyArray<number> = Object.freeze([-100, -50, -10, 10, 50, 100]);

const SECTION_HEAD_STYLE = {
  fontSize: 10,
  fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
  letterSpacing: 0.8,
  textTransform: "uppercase" as const,
  fontFamily: MOBILE_V2_FONT_SANS,
};

// Device time as on main; #1653 owns this site's time format.
function formatCashDropSubmittedAt(value: string | null | undefined, justNow: string): string {
  if (!value) return justNow;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return justNow;
  return parsed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function MobileV2CashDropScreen(
  props: MobileV2CashDropScreenProps,
): React.ReactElement {
  const { theme, expectedSar, countedSar, lastDrop, onCountedChange } = props;
  const locale = resolveLocaleCode(props.locale);
  const strings = getStrings(locale);
  // Digits follow the full display locale (ar-AE Latin, ar-SA Arabic-Indic); the language picks only the catalog.
  const displayLocale = props.locale ?? locale;
  const copy = strings.cashDrop;
  const notCounted = countedSar === null;
  const { variance, hasVariance } = computeMobileV2CashVariance(countedSar ?? expectedSar, expectedSar);
  const { currency = MOBILE_V2_LEGACY_CASH_DROP_CURRENCY } = props;
  const showVariance = currency !== null && hasVariance;
  const showEvidenceCapture = showVariance || props.hasUnrecordedCash === true;
  const formatCountedInputValue = React.useCallback(
    (amount: number | null): string =>
      amount === null
        ? ""
        : formatMobileV2Amount(amount, displayLocale, { exact: true, useGrouping: false }),
    [displayLocale],
  );
  const formattedCounted = formatCountedInputValue(countedSar);
  const [countedDraft, setCountedDraft] = React.useState<string>(formattedCounted);
  const [isCountedFocused, setIsCountedFocused] = React.useState(false);
  const lastEmittedCountedRef = React.useRef<number | null>(countedSar);
  const lastLocaleRef = React.useRef<string>(displayLocale);

  React.useEffect(() => {
    const localeChanged = lastLocaleRef.current !== displayLocale;
    lastLocaleRef.current = displayLocale;
    const externalCountedChanged = countedSar !== lastEmittedCountedRef.current;
    if (!isCountedFocused || localeChanged || externalCountedChanged) {
      lastEmittedCountedRef.current = countedSar;
      setCountedDraft(formattedCounted);
    }
  }, [countedSar, displayLocale, formattedCounted, isCountedFocused]);

  const handleCountedTextChange = React.useCallback(
    (raw: string): void => {
      setCountedDraft(raw);
      const parsed = parseMobileV2CashInput(raw);
      if (parsed !== null) {
        lastEmittedCountedRef.current = parsed;
        onCountedChange(parsed);
      }
    },
    [onCountedChange],
  );

  const handleCountedFocus = React.useCallback((): void => {
    setIsCountedFocused(true);
  }, []);

  const handleCountedBlur = React.useCallback((): void => {
    setIsCountedFocused(false);
    lastEmittedCountedRef.current = countedSar;
    setCountedDraft(formattedCounted);
  }, [countedSar, formattedCounted]);

  const applyExternalCounted = React.useCallback(
    (next: number): void => {
      lastEmittedCountedRef.current = next;
      setCountedDraft(formatCountedInputValue(next));
      onCountedChange(next);
    },
    [formatCountedInputValue, onCountedChange],
  );
  const signedAmount = (amount: number) =>
    isolateFieldOpsValue(formatMobileV2Amount(amount === 0 ? 0 : amount, displayLocale, { signDisplay: "always", useGrouping: false, exact: true }));
  const currencyAmount = (amount: number, code: string) =>
    isolateFieldOpsValue(formatMobileV2CurrencyCompact(amount, code, { locale: displayLocale }));
  const expectedAndVariance = (expected: number, difference: number | null, code: string) =>
    copy.expectedAndVariance
      .replace("{expected}", () => currencyAmount(expected, code))
      .replace("{variance}", () => difference === null ? isolateFieldOpsValue("—") : signedAmount(difference));
  const submitLabel = currency === null || countedSar === null ? copy.submit
    : copy.submitWithAmount.replace("{amount}", () => currencyAmount(countedSar, currency));
  const lastDropCurrency = lastDrop?.currency ?? MOBILE_V2_LEGACY_CASH_DROP_CURRENCY;
  const savedLines = lastDrop
    ? resolveSavedCashDropLines(lastDrop, formatCashDropSubmittedAt(lastDrop.submittedAt, strings.eor.justNow), displayLocale)
    : null;
  const savedPhotoId = lastDrop?.photoArtifactRegistered === true ? lastDrop.photoId : null;
  const [cameraOpen, setCameraOpen] = React.useState(false);
  const [cameraError, setCameraError] = React.useState<string | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = React.useRef<{ takePictureAsync?: (options?: Record<string, unknown>) => Promise<unknown> } | null>(null);
  const captureBusy = props.photoCaptureBusy === true;
  const captureLabel = captureBusy ? copy.registeringEnvelopePhoto : copy.captureEnvelopePhoto;
  const captureError = props.photoCaptureError ?? cameraError;
  const photoStatusId = props.photoArtifactId ?? lastDrop?.photoId ?? null;

  const handlePhotoPress = React.useCallback(async (): Promise<void> => {
    if (captureBusy || props.onCapturePhoto === undefined) return;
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
  }, [cameraPermission?.granted, captureBusy, copy.cameraPermissionRequired, props, requestCameraPermission]);

  const captureCameraPhoto = React.useCallback(async (): Promise<void> => {
    if (captureBusy || props.onCapturePhoto === undefined) return;
    const camera = cameraRef.current;
    if (camera?.takePictureAsync === undefined) {
      setCameraError(copy.cameraNotReady);
      return;
    }
    try {
      const photo = await camera.takePictureAsync({
        quality: 0.55,
        imageType: "jpg",
        base64: true,
        skipProcessing: true,
      }) as Record<string, unknown>;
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
    } catch {
      setCameraError(copy.cameraCaptureFailed);
    }
  }, [captureBusy, copy, props]);

  return (
    <KeyboardAvoidingView
      style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["3xl"],
          rowGap: MOBILE_V2_SPACING.lg,
          paddingBottom: 96,
        }}
      >
        {currency === null ? (
          <FxCard theme={theme}>
            <FxCol gap={MOBILE_V2_SPACING.sm}>
              <Text style={{ color: theme.ink, writingDirection: resolveDirectionForLocale(locale), fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold }}>
                {props.mixedCurrencies ? strings.eor.cashCurrencyUnavailable : strings.eor.cashUnassigned}
              </Text>
              {props.unrecordedAmount === undefined ? null : (
                <Text style={{ color: theme.ink }}>
                  {formatMobileV2Amount(props.unrecordedAmount, displayLocale, { exact: true })}
                </Text>
              )}
              <Text style={{ color: theme.ink, writingDirection: resolveDirectionForLocale(locale) }}>
                {props.mixedCurrencies ? strings.liveReads.codMixedCurrencyHandover : copy.currencyRequiredToSign}
              </Text>
            </FxCol>
          </FxCard>
        ) : (
          <>
            {/* Chrome hero: counted */}
            <View
              style={{
                backgroundColor: theme.chrome,
                borderRadius: 22,
                padding: MOBILE_V2_SPACING["3xl"],
              }}
            >
              <FxCol gap={MOBILE_V2_SPACING.xs}>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.onChrome,
                    opacity: 0.7,
                    letterSpacing: 0.6,
                    textTransform: "uppercase",
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {copy.counted}
                </Text>
                <FxRow gap={MOBILE_V2_SPACING.sm} align="flex-end">
                  <TextInput
                    value={countedDraft}
                    onChangeText={handleCountedTextChange}
                    onFocus={handleCountedFocus}
                    onBlur={handleCountedBlur}
                    inputMode="decimal"
                    keyboardType="decimal-pad"
                    returnKeyType="done"
                    selectTextOnFocus
                    maxLength={16}
                    placeholder="—"
                    placeholderTextColor={theme.muted}
                    selectionColor={theme.accent}
                    accessibilityLabel={copy.counted}
                    style={resolveFieldOpsInputStyle(
                      {
                        flex: 1,
                        minWidth: 0,
                        fontSize: 46,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        color: theme.onChrome,
                        letterSpacing: -1.5,
                        paddingVertical: 0,
                        paddingHorizontal: 0,
                        borderBottomWidth: 2,
                        borderBottomColor: isCountedFocused ? theme.accent : theme.muted,
                        writingDirection: "ltr",
                        textAlign: resolveDirectionForLocale(locale) === "rtl" ? "right" : "left",
                      },
                      countedDraft,
                      "—",
                    )}
                  />
                  <Text
                    style={{
                      fontSize: 14,
                      color: theme.onChrome,
                      opacity: 0.6,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      paddingBottom: 6,
                    }}
                  >
                    {isolateFieldOpsValue(resolveMobileV2CurrencySymbol(currency))}
                  </Text>
                </FxRow>
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.onChrome,
                    opacity: 0.7,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection: resolveDirectionForLocale(locale),
                  }}
                >
                  {expectedAndVariance(expectedSar, notCounted ? null : variance, currency)}
                </Text>
              </FxCol>
            </View>

            {/* Adjust counted: prominent one-tap expected action above compact quick-adjust chips */}
            <FxCard theme={theme} padding={14}>
              <Text
                style={[
                  SECTION_HEAD_STYLE,
                  { color: theme.muted, marginBottom: MOBILE_V2_SPACING.md },
                ]}
              >
                {copy.adjustCounted}
              </Text>
              <FxButton
                theme={theme}
                variant={notCounted || hasVariance ? "outline-accent" : "ghost"}
                size="md"
                icon="refresh"
                full
                onPress={() => applyExternalCounted(expectedSar)}
                accessibilityLabel={copy.resetToExpected}
                style={{ marginBottom: MOBILE_V2_SPACING.md }}
              >
                {copy.resetToExpected}
              </FxButton>
              <FxRow gap={MOBILE_V2_SPACING.sm} align="center" wrap>
                {ADJUST_DELTAS.map((delta) => {
                  const amount = signedAmount(delta);
                  return (
                    <FxButton
                      key={delta}
                      theme={theme}
                      variant="soft"
                      size="sm"
                      mono
                      onPress={() =>
                        applyExternalCounted(applyMobileV2CashAdjust(countedSar ?? 0, delta))
                      }
                      accessibilityLabel={copy.adjustCountedBy.replace("{delta}", () => amount)}
                    >
                      {amount}
                    </FxButton>
                  );
                })}
              </FxRow>
            </FxCard>
          </>
        )}

        {lastDrop && savedLines ? (
          <FxCard theme={theme} padding={14}>
            <FxRow gap={MOBILE_V2_SPACING.md} align="flex-start">
              <View
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 17,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: theme.successSoft,
                }}
              >
                <FxIcon name="check" size={18} color={theme.success} />
              </View>
              <FxCol gap={4} style={{ flex: 1, minWidth: 0 }}>
                <Text
                  style={{
                    fontSize: 13,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    color: theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                  }}
                >
                  {copy.latestSaved}
                </Text>
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.inkSoft,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection: resolveDirectionForLocale(locale),
                  }}
                >
                  {copy.savedAmountAndState
                    .replace("{amount}", () => currencyAmount(lastDrop.actualSar, lastDropCurrency))
                    .replace("{state}", () => savedLines.state)}
                </Text>
                <Text
                  style={{
                    fontSize: 11.5,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    writingDirection: resolveDirectionForLocale(locale),
                  }}
                >
                  {expectedAndVariance(lastDrop.expectedSar, lastDrop.varianceSar, lastDropCurrency)}
                </Text>
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_MONO,
                  }}
                >
                  {savedLines.decision}
                </Text>
                {savedPhotoId ? (
                  <Text
                    style={{
                      fontSize: 11,
                      color: theme.success,
                      fontFamily: MOBILE_V2_FONT_MONO,
                    }}
                  >
                    {copy.envelopePhotoId.replace("{id}", () =>
                      isolateFieldOpsValue(shortFieldOpsId(savedPhotoId)))}
                  </Text>
                ) : null}
              </FxCol>
            </FxRow>
          </FxCard>
        ) : null}

        {showEvidenceCapture ? (
          <View
            style={{
              borderRadius: 18,
              borderColor: showVariance ? theme.warning : theme.border,
              borderWidth: 1,
              backgroundColor: showVariance ? theme.warningSoft : theme.surface,
              padding: 14,
            }}
          >
            {showVariance ? (
              <>
                <FxRow gap={MOBILE_V2_SPACING.md} align="flex-start">
                  <FxIcon name="alert" size={20} color={theme.warning} />
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        color: theme.warning,
                        fontFamily: MOBILE_V2_FONT_SANS,
                      }}
                    >
                      {copy.approvalRequired}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11.5,
                        color: theme.warning,
                        opacity: 0.85,
                        fontFamily: MOBILE_V2_FONT_SANS,
                      }}
                    >
                      {copy.approvalInstructions}
                    </Text>
                  </FxCol>
                </FxRow>
                <TextInput
                  value={props.supervisorName}
                  onChangeText={props.onSupervisorChange}
                  placeholder={copy.supervisorName}
                  placeholderTextColor={theme.muted}
                  autoCapitalize="words"
                  returnKeyType="done"
                  maxLength={64}
                  accessibilityLabel={copy.supervisorName}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    borderColor: theme.warning,
                    borderWidth: 1,
                    borderRadius: 10,
                    fontSize: 13,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    marginTop: MOBILE_V2_SPACING.md,
                    backgroundColor: theme.surface,
                    color: theme.ink,
                  }}
                />
              </>
            ) : null}
            <FxButton
              theme={theme}
              variant="soft"
              size="sm"
              full
              icon="camera"
              disabled={captureBusy || props.onCapturePhoto === undefined}
              onPress={() => { void handlePhotoPress(); }}
              accessibilityLabel={captureLabel}
              style={showVariance ? { marginTop: MOBILE_V2_SPACING.sm } : undefined}
            >
              {captureLabel}
            </FxButton>
            {props.photoCaptured === true ? (
              <Text
                style={{
                  fontSize: 11,
                  color: theme.success,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  marginTop: MOBILE_V2_SPACING.xs,
                }}
              >
                {photoStatusId === null ? copy.envelopePhotoRegistered
                  : copy.envelopePhotoRegisteredWithId.replace("{id}", () =>
                      isolateFieldOpsValue(shortFieldOpsId(photoStatusId)))}
              </Text>
            ) : null}
            {cameraOpen ? (
              <FxCard theme={theme} padding={0} style={{ overflow: "hidden", marginTop: MOBILE_V2_SPACING.sm }}>
                <View style={{ height: 220, backgroundColor: theme.chrome }}>
                  <CameraView
                    ref={cameraRef as unknown as React.Ref<CameraView>}
                    style={{ flex: 1 }}
                  />
                </View>
                <View style={{ padding: 12 }}>
                  <FxRow gap={MOBILE_V2_SPACING.md} align="center">
                    <FxButton
                      theme={theme}
                      variant="primary"
                      size="md"
                      icon="camera"
                      disabled={captureBusy}
                      onPress={() => { void captureCameraPhoto(); }}
                    >
                      {captureBusy ? copy.registeringEvidence : copy.captureEvidence}
                    </FxButton>
                    <FxButton
                      theme={theme}
                      variant="ghost"
                      size="md"
                      icon="x"
                      disabled={captureBusy}
                      onPress={() => setCameraOpen(false)}
                    >
                      {strings.confirm.cancel_button}
                    </FxButton>
                    {captureBusy ? <ActivityIndicator color={theme.accent} /> : null}
                  </FxRow>
                </View>
              </FxCard>
            ) : null}
            {captureError !== null && captureError !== undefined ? (
              <FxCard
                theme={theme}
                padding={12}
                style={{
                  backgroundColor: theme.dangerSoft,
                  borderColor: theme.danger,
                  marginTop: MOBILE_V2_SPACING.sm,
                }}
              >
                <FxRow gap={10} align="flex-start">
                  <FxIcon name="alert" size={16} color={theme.danger} />
                  <Text
                    style={{
                      fontSize: 11.5,
                      color: theme.danger,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      lineHeight: 17,
                      flex: 1,
                      minWidth: 0,
                    }}
                  >
                    {captureError}
                  </Text>
                </FxRow>
              </FxCard>
            ) : null}
          </View>
        ) : null}

        {/* Submit — P1 audit fix: when variance is non-zero, both
            supervisor name AND envelope photo are required before submit
            is enabled. */}
        {currency !== null && (() => {
          const submitBlocked =
            hasVariance &&
            (props.supervisorName.trim().length === 0 || props.photoCaptured !== true);
          return (
            <>
              <FxButton
                theme={theme}
                variant={hasVariance ? "primary" : "success"}
                full
                size="lg"
                icon="check"
                disabled={submitBlocked || notCounted}
                onPress={props.onSubmit}
                accessibilityLabel={submitLabel}
              >
                {submitLabel}
              </FxButton>
              {notCounted ? (
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    textAlign: "center",
                    marginTop: MOBILE_V2_SPACING.xs,
                  }}
                >
                  {copy.countedEmpty}
                </Text>
              ) : submitBlocked ? (
                <Text
                  style={{
                    fontSize: 11,
                    color: theme.warning,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    textAlign: "center",
                    marginTop: MOBILE_V2_SPACING.xs,
                  }}
                >
                  {copy.submissionRequirements}
                </Text>
              ) : null}
            </>
          );
        })()}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
