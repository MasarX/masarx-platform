// Mobile V2 Cash Drop screen — pixel-faithful port of design source
// flow-network-extras.jsx ScrCashDrop. Driver drops collected COD at
// the hub safe: a counted card with direct number entry and the difference
// from the expected amount, a note counter or ±10/±50/±100 steps, one-tap
// Set to expected, an approval card only when the count is short or over
// (supervisor name + envelope photo), and a pinned hand-over button.
//
// The cash-drop resolver supplies the expected amount and currency.

import * as React from "react";
import { deleteTemporaryCameraPhoto } from "./mobile-camera-cleanup";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text as NativeText,
  TextInput,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText, resolveFieldOpsInputStyle } from "./mobile-v2-text";
import { CameraView, useCameraPermissions } from "expo-camera";

import { FxButton, FxCard, FxChip, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { AK_SCREEN, AkFooter, AkGroup, AkLabel, AkPills, AkRow, AkSegments, akText } from "./mobile-v2-account-kit";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { FxIcon } from "./mobile-v2-icon";
import { formatFieldOpsSubmittedTime, formatFieldOpsTemplate, getStrings, resolveDirectionForLocale, resolveLocaleCode } from "./i18n";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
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
  type MobileV2CodHandover,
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
  /** Organization time zone (`me.timezone`) for the saved time; UTC when null. */
  readonly timeZone: string | null;
  readonly supervisorName: string;
  readonly safeLocation: string;
  readonly lastDrop?: MobileV2CashDropLastDrop | null;
  /** Live mode passes the signing currency or null when signing is blocked. */
  readonly currency?: string | null;
  /** Recorded currency buckets on a mixed-currency route (one selectable handover per currency). */
  readonly currencyOptions?: ReadonlyArray<MobileV2CodHandover>;
  readonly onSelectCurrency?: (currency: string) => void;
  readonly mixedCurrencies?: boolean;
  readonly hasUnrecordedCash?: boolean;
  readonly unrecordedAmount?: number;
  readonly submitting?: boolean;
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

/** Notes in circulation, largest first. Any other currency is typed as a total. */
const CASH_NOTES: Readonly<Record<string, ReadonlyArray<number>>> = Object.freeze({
  SAR: Object.freeze([500, 200, 100, 50, 20, 10, 5]),
  AED: Object.freeze([1000, 500, 200, 100, 50, 20, 10, 5]),
});
const NO_NOTES: Readonly<Record<number, number>> = Object.freeze({});

function NoteStep(props: {
  readonly theme: MobileV2Theme;
  readonly icon: "minus" | "plus";
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}): React.ReactElement {
  const { theme } = props;
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      style={{
        width: MIN_TOUCH_TARGET_PX,
        height: MIN_TOUCH_TARGET_PX,
        borderRadius: MOBILE_V2_RADII.button,
        borderWidth: 1,
        borderColor: theme.borderStrong,
        backgroundColor: theme.surfaceAlt,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <FxIcon name={props.icon} size={20} color={props.disabled === true ? theme.mutedSoft : theme.ink} />
    </Pressable>
  );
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
  const lastCurrencyRef = React.useRef<string | null>(currency);

  const notes = CASH_NOTES[currency ?? ""];
  const [entryMode, setEntryMode] = React.useState<"notes" | "total">("notes");
  const [noteCounts, setNoteCounts] = React.useState(NO_NOTES);

  React.useEffect(() => {
    const localeChanged = lastLocaleRef.current !== displayLocale;
    lastLocaleRef.current = displayLocale;
    const currencyChanged = lastCurrencyRef.current !== currency;
    lastCurrencyRef.current = currency;
    if (currencyChanged) {
      setNoteCounts(NO_NOTES);
    }
    const externalCountedChanged = countedSar !== lastEmittedCountedRef.current;
    if (!isCountedFocused || localeChanged || currencyChanged || externalCountedChanged) {
      lastEmittedCountedRef.current = countedSar;
      setCountedDraft(formattedCounted);
    }
  }, [countedSar, currency, displayLocale, formattedCounted, isCountedFocused]);

  const handleCountedTextChange = React.useCallback(
    (raw: string): void => {
      setCountedDraft(raw);
      setNoteCounts(NO_NOTES);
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
    (next: number, nextNotes = NO_NOTES): void => {
      setNoteCounts(nextNotes);
      lastEmittedCountedRef.current = next;
      setCountedDraft(formatCountedInputValue(next));
      onCountedChange(next);
    },
    [formatCountedInputValue, onCountedChange],
  );
  const changeNote = (note: number, by: number): void => {
    const next = { ...noteCounts, [note]: Math.max(0, (noteCounts[note] ?? 0) + by) };
    applyExternalCounted((notes ?? []).reduce((sum, value) => sum + value * (next[value] ?? 0), 0), next);
  };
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
    ? resolveSavedCashDropLines(lastDrop, formatFieldOpsSubmittedTime(lastDrop.submittedAt, displayLocale, props.timeZone), displayLocale)
    : null;
  const savedPhotoId = lastDrop?.photoArtifactRegistered === true ? lastDrop.photoId : null;
  const [cameraOpen, setCameraOpen] = React.useState(false);
  const [cameraError, setCameraError] = React.useState<string | null>(null);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = React.useRef<{ takePictureAsync?: (options?: Record<string, unknown>) => Promise<unknown> } | null>(null);
  const captureBusy = props.photoCaptureBusy === true;
  const direction = resolveDirectionForLocale(locale);
  const text = akText(theme, direction);
  const submitBlocked = hasVariance &&
    (props.supervisorName.trim().length === 0 || props.photoCaptured !== true);
  const currencyOptions = props.currencyOptions ?? [];
  const showCurrencySelector = currency !== null && currencyOptions.length > 1;
  const currencySegments = showCurrencySelector
    ? currencyOptions.map((entry) => ({
        key: entry.currency,
        testID: `mobile-v2-cash-drop-currency-${entry.currency}`,
        label: isolateFieldOpsValue(
          `${entry.currency} · ${formatMobileV2Amount(entry.amount, displayLocale)}`,
        ),
        accessibilityLabel: copy.selectCurrency
          .replace("{currency}", () => isolateFieldOpsValue(entry.currency))
          .replace("{amount}", () => currencyAmount(entry.amount, entry.currency)),
      }))
    : [];
  const showNotes = notes !== undefined && entryMode === "notes";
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
    } catch {
      setCameraError(copy.cameraCaptureFailed);
    } finally {
      if (capturedPhoto) {
        void deleteTemporaryCameraPhoto(capturedPhoto);
      }
    }
  }, [captureBusy, copy, props]);

  return (
    <KeyboardAvoidingView
      style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={AK_SCREEN}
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
            {showCurrencySelector ? (
              <FxCol gap={MOBILE_V2_SPACING.sm}>
                <AkLabel theme={theme} dir={direction}>{copy.currencySelectorLabel}</AkLabel>
                {currencySegments.length <= 3 ? (
                  <AkSegments
                    theme={theme}
                    activeKey={currency}
                    onSelect={(next) => props.onSelectCurrency?.(next)}
                    segments={currencySegments}
                  />
                ) : (
                  <AkPills
                    theme={theme}
                    activeKey={currency}
                    onSelect={(next) => props.onSelectCurrency?.(next)}
                    pills={currencySegments}
                  />
                )}
              </FxCol>
            ) : null}
            <AkGroup theme={theme} accent>
              <View style={{ padding: 14, rowGap: 10 }}>
                <AkLabel theme={theme} dir={direction}>{copy.counted}</AkLabel>
                {/* LTR row, so the amount and its currency keep one order in both languages. */}
                <View style={{ flexDirection: "row", alignItems: "baseline", columnGap: 10, direction: "ltr" }}>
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
                        minHeight: MIN_TOUCH_TARGET_PX,
                        fontSize: 36,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        color: theme.ink,
                        paddingVertical: 0,
                        paddingHorizontal: 0,
                        borderBottomWidth: 2,
                        borderBottomColor: isCountedFocused ? theme.accent : theme.borderStrong,
                        writingDirection: "ltr",
                        textAlign: direction === "rtl" ? "right" : "left",
                      },
                      countedDraft,
                      "—",
                    )}
                  />
                  <Text style={{ ...text.title, fontSize: 18, lineHeight: 24, color: theme.muted }}>
                    {isolateFieldOpsValue(resolveMobileV2CurrencySymbol(currency))}
                  </Text>
                </View>
                <FxRow justify="space-between" align="center" gap={10} wrap>
                  <Text style={text.sub}>
                    {formatFieldOpsTemplate(copy.expectedLine, { amount: currencyAmount(expectedSar, currency) }, displayLocale)}
                  </Text>
                  {notCounted ? null : (
                    <FxChip theme={theme} tone={hasVariance ? "warning" : "success"} icon={hasVariance ? "alert" : "check"}>
                      {hasVariance
                        ? (variance < 0 ? copy.shortBy : copy.overBy).replace("{amount}", () => currencyAmount(Math.abs(variance), currency))
                        : copy.matches}
                    </FxChip>
                  )}
                </FxRow>
              </View>
            </AkGroup>

            {notes !== undefined ? (
              <AkSegments
                theme={theme}
                activeKey={entryMode}
                onSelect={(key) => setEntryMode(key === "total" ? "total" : "notes")}
                segments={[
                  { key: "notes", label: copy.countNotes, icon: "cash" },
                  { key: "total", label: copy.typeTotal, icon: "sig" },
                ]}
              />
            ) : null}

            {showNotes ? (
              <AkGroup theme={theme}>
                {notes.map((note) => {
                  const noteLabel = currencyAmount(note, currency);
                  const count = noteCounts[note] ?? 0;
                  return (
                    <View
                      key={note}
                      style={{ minHeight: 56, paddingHorizontal: 14, paddingVertical: 5, flexDirection: "row", alignItems: "center", columnGap: 12 }}
                    >
                      <Text style={{ ...text.title, flex: 1, fontFamily: MOBILE_V2_FONT_MONO }}>{noteLabel}</Text>
                      <NoteStep
                        theme={theme}
                        icon="minus"
                        disabled={count === 0}
                        label={copy.removeNote.replace("{note}", () => noteLabel)}
                        onPress={() => changeNote(note, -1)}
                      />
                      <FxLtrText style={{ ...text.value, fontSize: 18, minWidth: 24, textAlign: "center" }}>
                        {formatMobileV2Amount(count, displayLocale)}
                      </FxLtrText>
                      <NoteStep
                        theme={theme}
                        icon="plus"
                        label={copy.addNote.replace("{note}", () => noteLabel)}
                        onPress={() => changeNote(note, 1)}
                      />
                    </View>
                  );
                })}
              </AkGroup>
            ) : (
              <FxRow gap={8} align="center" wrap>
                {ADJUST_DELTAS.map((delta) => {
                  const amount = signedAmount(delta);
                  return (
                    <FxButton
                      key={delta}
                      theme={theme}
                      variant="ghost"
                      size="md"
                      mono
                      style={{ flexGrow: 1, flexBasis: "30%" }}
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
            )}
            <FxButton
              theme={theme}
              variant="ghost"
              size="md"
              icon="refresh"
              full
              onPress={() => applyExternalCounted(expectedSar)}
              accessibilityLabel={copy.resetToExpected}
            >
              {copy.resetToExpected}
            </FxButton>
          </>
        )}

        {lastDrop && savedLines ? (
          <AkGroup theme={theme}>
            <AkRow
              theme={theme}
              dir={direction}
              icon="check"
              tone="success"
              title={copy.latestSaved}
              sub={copy.savedAmountAndState
                .replace("{amount}", () => currencyAmount(lastDrop.actualSar, lastDropCurrency))
                .replace("{state}", () => savedLines.state)}
              below={
                <>
                  <Text style={text.sub}>
                    {expectedAndVariance(lastDrop.expectedSar, lastDrop.varianceSar, lastDropCurrency)}
                  </Text>
                  <Text style={{ ...text.sub, fontSize: 12 }}>{savedLines.decision}</Text>
                  {savedPhotoId ? (
                    <Text style={{ ...text.sub, fontSize: 12, color: theme.success }}>
                      {copy.envelopePhotoId.replace("{id}", () =>
                        isolateFieldOpsValue(shortFieldOpsId(savedPhotoId)))}
                    </Text>
                  ) : null}
                </>
              }
            />
          </AkGroup>
        ) : null}

        {showEvidenceCapture ? (
          <View
            style={{
              borderRadius: MOBILE_V2_RADII.card,
              borderColor: showVariance ? theme.warning : theme.borderStrong,
              borderWidth: 1,
              backgroundColor: theme.surface,
              padding: 14,
              rowGap: 10,
            }}
          >
            {showVariance ? (
              <>
                <AkRow
                  theme={theme}
                  dir={direction}
                  icon="alert"
                  tone="warning"
                  title={copy.approvalRequired}
                  sub={copy.approvalInstructions}
                  style={{ paddingHorizontal: 0, paddingVertical: 0 }}
                />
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
                    minHeight: 48,
                    paddingHorizontal: 14,
                    borderColor: theme.borderStrong,
                    borderWidth: 1,
                    borderRadius: MOBILE_V2_RADII.button,
                    fontSize: 15,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    backgroundColor: theme.surfaceAlt,
                    color: theme.ink,
                    textAlign: direction === "rtl" ? "right" : "left",
                  }}
                />
              </>
            ) : null}
            <FxButton
              theme={theme}
              variant="soft"
              size="md"
              full
              icon="camera"
              disabled={captureBusy || props.onCapturePhoto === undefined}
              onPress={() => { void handlePhotoPress(); }}
              accessibilityLabel={captureLabel}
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
                      fontSize: 12,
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
      </ScrollView>
      {currency === null ? null : (
        <AkFooter theme={theme}>
          <FxButton
            theme={theme}
            variant={hasVariance ? "primary" : "success"}
            full
            size="lg"
            icon="check"
            // A difference needs the supervisor's name and the envelope photo first.
            disabled={submitBlocked || notCounted || props.submitting === true}
            onPress={props.onSubmit}
            accessibilityLabel={submitLabel}
          >
            {submitLabel}
          </FxButton>
          {notCounted || submitBlocked ? (
            <Text style={{ ...text.sub, textAlign: "center" }}>
              {notCounted ? copy.countedEmpty : copy.submissionRequirements}
            </Text>
          ) : null}
        </AkFooter>
      )}
    </KeyboardAvoidingView>
  );
}
