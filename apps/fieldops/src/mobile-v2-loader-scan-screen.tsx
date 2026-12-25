// Loader scan: pick the work, scan by camera, handheld scanner or typing, then
// save. Actions, modes and the confirm limit come from mobile_loader_policy.

import * as React from "react";
import { Pressable, ScrollView, Text as NativeText, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText, resolveFieldOpsInputStyle } from "./mobile-v2-text";

import { useCameraPermissions } from "expo-camera";
import { StatusText } from "./mobile-status-announcement";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { FxIcon, type MobileV2IconName } from "./mobile-v2-icon";
import { FxBarcodeCamera, FxBarcodeSketch, FxViewfinder } from "./mobile-v2-viewfinder";
import {
  FxButton,
  FxChip,
  FxListCard,
  FxListRow,
  FxRow,
  FxSectionHead,
  FxStickyAction,
} from "./mobile-v2-primitives";
import {
  getEnabledLoaderActions,
  loaderActionLabel,
  resolveEffectiveLoaderAction,
  type MobileV2LoaderPolicy,
  type MobileV2LoaderScanMode,
} from "./mobile-v2-loader-policy";
import { isMobileV2LoaderReadbackScanEntry } from "./mobile-v2-loader-readback";
import { formatMobileV2Bay } from "./mobile-v2-ops-helpers";
import { normalizeMobileV2LoaderBarcodeInput } from "./mobile-v2-loader-scan-input";
import { buildMobileV2LoaderSubmitControlState } from "./mobile-v2-loader-submit-control";
import { getStrings, resolveLocaleCode, selectFieldOpsPluralForm } from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2LoaderScanEntry {
  readonly id: string;
  readonly code: string;
  readonly action: string;
  readonly mode: MobileV2LoaderScanMode;
  readonly status: "ok" | "duplicate" | "error";
  readonly time: string;
}

export interface MobileV2LoaderScanScreenProps {
  readonly theme: MobileV2Theme;
  readonly policy: MobileV2LoaderPolicy;
  readonly mode: MobileV2LoaderScanMode;
  readonly onChangeMode: (mode: MobileV2LoaderScanMode) => void;
  readonly activeActionKey: string;
  readonly onChangeActionKey: (key: string) => void;
  readonly contextLabels: { readonly route?: string; readonly bay?: string };
  readonly recentScans: ReadonlyArray<MobileV2LoaderScanEntry>;
  readonly onUndoLast?: () => void;
  /** The showcase adds a sample scan here; the live app opens the camera instead. */
  readonly onSimulateScan?: () => void;
  readonly onBarcodeEntry?: (code: string) => void;
  readonly onSubmit: () => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2LoaderScanScreen(props: MobileV2LoaderScanScreenProps): React.ReactElement {
  const { theme, policy } = props;
  const strings = getStrings(resolveLocaleCode(props.locale));
  const copy = strings.loaderScan;
  const enabledActions = React.useMemo(() => getEnabledLoaderActions(policy), [policy]);
  const effectiveAction = resolveEffectiveLoaderAction(policy, props.activeActionKey);
  const [scanning, setScanning] = React.useState(false);
  const [cameraRefused, setCameraRefused] = React.useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const openCamera = async (): Promise<void> => {
    if (props.onSimulateScan !== undefined) {
      props.onSimulateScan();
      return;
    }
    const allowed = permission?.granted === true || (await requestPermission()).granted === true;
    setCameraRefused(!allowed);
    setScanning(allowed);
  };
  const onBarcodeEntry = props.onBarcodeEntry;
  const barcodeInputRef = React.useRef<TextInput>(null);
  const [barcodeValue, setBarcodeValue] = React.useState("");

  const scanCount = props.recentScans.length;
  const confirmedScanCount = props.recentScans.filter(isMobileV2LoaderReadbackScanEntry).length;
  const submitControl = buildMobileV2LoaderSubmitControlState({
    policy,
    mode: props.mode,
    scanCount,
    confirmedScanCount,
  });
  const pendingScanCount = submitControl.pendingScanCount;
  const allVisibleScansConfirmed = submitControl.allVisibleScansConfirmed;
  const willConfirmBulk = submitControl.willConfirmBulk;
  const submitDisabled = submitControl.disabled;
  // Same wording as submitControl.label, from the catalog.
  const submitLabel = allVisibleScansConfirmed
    ? copy.scansConfirmed
    : pendingScanCount === 0
      ? copy.submitScans
      : selectFieldOpsPluralForm(copy, willConfirmBulk ? "confirmScans" : "submitScan", resolveLocaleCode(props.locale), pendingScanCount)
        .replace("{count}", () => formatMobileV2Number(pendingScanCount, props.locale));
  const barcodeReady =
    onBarcodeEntry !== undefined && normalizeMobileV2LoaderBarcodeInput(barcodeValue).length > 0;
  const submitTouchHandledRef = React.useRef(false);
  const onSubmit = props.onSubmit;
  const submitBarcode = React.useCallback(
    (value?: string) => {
      if (onBarcodeEntry === undefined) return;
      const code = normalizeMobileV2LoaderBarcodeInput(value ?? barcodeValue);
      if (code.length === 0) return;
      onBarcodeEntry(code);
      setBarcodeValue("");
      // Enter can arrive before onChangeText. Clear the native buffer even
      // when the controlled value is already empty, and keep the wedge ready.
      barcodeInputRef.current?.clear();
      if (value === undefined) barcodeInputRef.current?.blur();
    },
    [barcodeValue, onBarcodeEntry],
  );
  const handleSubmitPress = React.useCallback(() => {
    if (submitDisabled || submitTouchHandledRef.current) return;
    submitTouchHandledRef.current = true;
    onSubmit();
    setTimeout(() => {
      submitTouchHandledRef.current = false;
    }, 250);
  }, [onSubmit, submitDisabled]);

  const choice = (key: string, label: string, active: boolean, onPress: () => void, icon?: MobileV2IconName): React.ReactElement => (
    <Pressable
      key={key}
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, checked: active }}
      aria-checked={active}
      style={{
        minHeight: MIN_TOUCH_TARGET_PX,
        flexDirection: "row",
        alignItems: "center",
        columnGap: MOBILE_V2_SPACING.md,
        paddingHorizontal: 13,
        borderRadius: MOBILE_V2_RADII.button,
        borderWidth: 1,
        borderColor: active ? theme.accent : theme.borderStrong,
        backgroundColor: active ? theme.accentSoft : theme.surface,
      }}
    >
      {icon !== undefined ? <FxIcon name={icon} size={18} color={active ? theme.accent : theme.muted} /> : null}
      <Text
        style={{
          color: active ? theme.accent : theme.ink,
          fontSize: MOBILE_V2_TYPE_SIZES.body,
          fontFamily: MOBILE_V2_FONT_SANS,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
  const context = [
    policy.contextChips.includes("route") ? props.contextLabels.route : undefined,
    policy.contextChips.includes("bay") && props.contextLabels.bay !== undefined
      ? copy.bay.replace("{bay}", () => formatMobileV2Bay(props.contextLabels.bay ?? "", props.locale))
      : undefined,
  ].filter((value): value is string => value !== undefined && value !== "");
  const actionName = (key: string): string => {
    const action = policy.actions.find((entry) => entry.key === key);
    return action === undefined ? key : loaderActionLabel(action, strings);
  };

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="always"
        contentContainerStyle={{ padding: MOBILE_V2_SPACING["4xl"], rowGap: MOBILE_V2_SPACING["2xl"] }}
      >
        {context.length > 0 ? (
          <FxRow gap={MOBILE_V2_SPACING.md} wrap>
            {context.map((text) => <FxChip key={text} theme={theme} mono>{text}</FxChip>)}
          </FxRow>
        ) : null}
        <View accessibilityRole="radiogroup" accessibilityLabel={copy.actionsLabel}>
          <FxRow gap={MOBILE_V2_SPACING.md} wrap>
            {enabledActions.map((action) => choice(
              action.key,
              loaderActionLabel(action, strings),
              action.key === effectiveAction,
              () => props.onChangeActionKey(action.key),
              action.icon,
            ))}
          </FxRow>
        </View>

        {scanning ? (
          <>
            <FxBarcodeCamera theme={theme} onBarcode={submitBarcode} />
            <FxButton theme={theme} variant="soft" full size="md" icon="x" onPress={() => setScanning(false)}>
              {strings.pod.stopScanning}
            </FxButton>
          </>
        ) : (
          <Pressable onPress={() => { void openCamera(); }} accessibilityRole="button" accessibilityLabel={copy.simulateScan}>
            <FxViewfinder theme={theme} hint={copy.tapToScan}>
              <FxBarcodeSketch />
            </FxViewfinder>
          </Pressable>
        )}
        {cameraRefused ? (
          <StatusText politeness="assertive" style={{ color: theme.danger, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS }}>
            {strings.pod.cameraPermissionRequired}
          </StatusText>
        ) : null}

        <FxRow gap={MOBILE_V2_SPACING.md} align="stretch">
          <TextInput
            ref={barcodeInputRef}
            value={barcodeValue}
            onChangeText={setBarcodeValue}
            onSubmitEditing={(event) => submitBarcode(event.nativeEvent.text)}
            placeholder={copy.barcodePlaceholder}
            placeholderTextColor={theme.muted}
            autoCapitalize="characters"
            autoCorrect={false}
            returnKeyType="done"
            blurOnSubmit={false}
            accessibilityLabel={copy.barcodeInput}
            testID="mobile-v2-loader-barcode-input"
            style={resolveFieldOpsInputStyle(
              {
                backgroundColor: theme.surface,
                borderColor: theme.borderStrong,
                borderWidth: 1,
                borderRadius: MOBILE_V2_RADII.button,
                color: theme.ink,
                flex: 1,
                fontFamily: MOBILE_V2_FONT_MONO,
                fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
                minHeight: 48,
                minWidth: 0,
                paddingHorizontal: MOBILE_V2_SPACING["3xl"],
              },
              barcodeValue,
              copy.barcodePlaceholder,
            )}
          />
          <FxButton
            theme={theme}
            variant="soft"
            size="md"
            onPress={() => submitBarcode()}
            disabled={!barcodeReady}
            accessibilityLabel={copy.addScanLabel}
            testID="mobile-v2-loader-add-barcode"
          >
            {copy.addScan}
          </FxButton>
        </FxRow>

        <FxSectionHead
          theme={theme}
          style={{ paddingVertical: 0 }}
          label={confirmedScanCount > 0
            ? copy.confirmedHeading
              .replace("{confirmed}", () => formatMobileV2Number(confirmedScanCount, props.locale))
              .replace("{total}", () => formatMobileV2Number(scanCount, props.locale))
            : copy.recentHeading.replace("{count}", () => formatMobileV2Number(scanCount, props.locale))}
        />
        {policy.scanModes.length > 1 ? (
          <View accessibilityRole="radiogroup" accessibilityLabel={copy.modeHeading}>
            <FxRow gap={MOBILE_V2_SPACING.md}>
              {policy.scanModes.map((mode) => choice(
                mode,
                mode === "bulk" ? copy.modeBulk : copy.modeSingle,
                mode === props.mode,
                () => props.onChangeMode(mode),
              ))}
            </FxRow>
          </View>
        ) : null}
        {scanCount === 0 ? (
          <Text style={{ color: theme.muted, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS }}>
            {copy.empty}
          </Text>
        ) : (
          <FxListCard theme={theme}>
            {props.recentScans.map((entry) => (
              <FxListRow
                key={entry.id}
                theme={theme}
                icon={entry.status === "ok" ? "check" : "alert"}
                tone={entry.status === "ok" ? "success" : entry.status === "duplicate" ? "warning" : "danger"}
                title={entry.code}
                titleMono
                sub={entry.status === "duplicate" ? copy.duplicate : entry.status === "error" ? copy.failedScan : actionName(entry.action)}
                right={
                  <View style={{ alignItems: "flex-end", rowGap: MOBILE_V2_SPACING.xs }}>
                    <Text style={{ color: theme.muted, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS }}>
                      {entry.time}
                    </Text>
                    {isMobileV2LoaderReadbackScanEntry(entry) ? <FxChip theme={theme} tone="success" dense>{copy.confirmed}</FxChip> : null}
                  </View>
                }
              />
            ))}
          </FxListCard>
        )}
      </ScrollView>

      <FxStickyAction
        theme={theme}
        sub={willConfirmBulk ? copy.stickyConfirmAbove.replace("{threshold}", () => formatMobileV2Number(policy.confirmThreshold, props.locale)) : undefined}
      >
        <FxRow gap={MOBILE_V2_SPACING.lg}>
          <FxButton
            theme={theme}
            variant="ghost"
            size="lg"
            icon="undo"
            onPress={props.onUndoLast}
            disabled={props.onUndoLast === undefined || scanCount === 0 || allVisibleScansConfirmed}
            accessibilityLabel={copy.undoLast}
          >
            {copy.undo}
          </FxButton>
          <FxButton
            theme={theme}
            variant="primary"
            size="lg"
            icon="check"
            disabled={submitDisabled}
            onPress={handleSubmitPress}
            accessibilityLabel={submitLabel}
            testID={submitControl.stickyTestId}
            style={{ flex: 1 }}
          >
            {submitLabel}
          </FxButton>
        </FxRow>
      </FxStickyAction>
    </View>
  );
}
