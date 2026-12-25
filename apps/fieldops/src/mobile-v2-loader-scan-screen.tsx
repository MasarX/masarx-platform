// Scan parcels: what to do with each parcel, the scanner field, and the scans
// of this session until they are saved.

import * as React from "react";
import { Pressable, TextInput, View, type StyleProp, type ViewStyle } from "react-native";

import { selectFieldOpsPluralForm } from "./i18n";
import {
  HkLabel,
  HkList,
  HkNote,
  HkPair,
  HkPills,
  HkRow,
  HkScreen,
  HkSegments,
  HkText as Text,
  HkTile,
  hkInput,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { FxIcon } from "./mobile-v2-icon";
import {
  getEnabledLoaderActions,
  loaderActionLabel,
  resolveEffectiveLoaderAction,
  type MobileV2LoaderPolicy,
  type MobileV2LoaderScanMode,
} from "./mobile-v2-loader-policy";
import { isMobileV2LoaderReadbackScanEntry } from "./mobile-v2-loader-readback";
import { normalizeMobileV2LoaderBarcodeInput } from "./mobile-v2-loader-scan-input";
import { buildMobileV2LoaderSubmitControlState } from "./mobile-v2-loader-submit-control";
import { formatMobileV2WallClock } from "./mobile-v2-ops-helpers";
import { FxButton, FxChip } from "./mobile-v2-primitives";
import { resolveFieldOpsInputStyle } from "./mobile-v2-text";
import { MOBILE_V2_RADII, type MobileV2Theme } from "./mobile-v2-themes";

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
  readonly recentScans: ReadonlyArray<MobileV2LoaderScanEntry>;
  readonly onUndoLast?: () => void;
  readonly onSimulateScan: () => void;
  readonly onBarcodeEntry?: (code: string) => void;
  readonly onSubmit: () => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

const BARCODE_BARS = [3, 1, 2, 1, 1, 3, 1, 2, 2, 1, 3, 1, 1, 2, 1, 3, 2, 1, 1, 2, 3, 1, 2, 1] as const;

/** A label inside the aiming frame, so the loader knows what to scan. */
function LabelFrame(props: { readonly theme: MobileV2Theme }): React.ReactElement {
  return (
    <View style={{ width: 230, maxWidth: "80%", height: 96, padding: 16, borderWidth: 2, borderColor: props.theme.accent, borderRadius: MOBILE_V2_RADII.button }}>
      {/* A printed label is black on white in every theme. */}
      <View style={{ flex: 1, flexDirection: "row", justifyContent: "center", columnGap: 3, padding: 8, borderRadius: 5, backgroundColor: "#FFFFFF" }}>
        {BARCODE_BARS.map((width, index) => <View key={index} style={{ width, backgroundColor: "#000000" }} />)}
      </View>
    </View>
  );
}

export function MobileV2LoaderScanScreen(props: MobileV2LoaderScanScreenProps): React.ReactElement {
  const { theme, policy } = props;
  const { locale, strings, num, fill, direction } = useHkLocale(props.locale);
  const copy = strings.loaderScan;
  const text = hkText(theme);
  const enabledActions = React.useMemo(() => getEnabledLoaderActions(policy), [policy]);
  const effectiveAction = resolveEffectiveLoaderAction(policy, props.activeActionKey);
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
  const submitLabel = allVisibleScansConfirmed
    ? copy.scansConfirmed
    : fill(
        selectFieldOpsPluralForm(copy, willConfirmBulk ? "confirmScans" : "submitScan", locale, pendingScanCount),
        { count: num(pendingScanCount) },
      );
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

  const actionItems = enabledActions.map((action) => ({
    key: action.key,
    icon: action.icon,
    label: loaderActionLabel(action, strings),
    active: action.key === effectiveAction,
    onPress: () => props.onChangeActionKey(action.key),
  }));
  const actionName = (key: string): string => {
    const action = policy.actions.find((a) => a.key === key);
    return action === undefined ? key : loaderActionLabel(action, strings);
  };
  const lastScan = props.recentScans[props.recentScans.length - 1];
  const canUndo = props.onUndoLast !== undefined && scanCount > 0 && !allVisibleScansConfirmed;

  return (
    <HkScreen
      theme={theme}
      locale={props.locale}
      style={props.style}
      keyboardShouldPersistTaps="always"
      footer={(
        <>
          {willConfirmBulk ? (
            <Text style={text.sub}>{fill(copy.stickyConfirmAbove, { threshold: num(policy.confirmThreshold) })}</Text>
          ) : null}
          <HkPair
            side={canUndo ? (
              <FxButton theme={theme} variant="soft" size="lg" full icon="undo" onPress={props.onUndoLast} accessibilityLabel={copy.undoLast}>
                {copy.undo}
              </FxButton>
            ) : null}
            main={(
              <FxButton
                theme={theme}
                variant="primary"
                size="lg"
                icon="check"
                full
                disabled={submitDisabled}
                onPress={handleSubmitPress}
                testID={submitControl.stickyTestId}
              >
                {scanCount === 0 ? copy.empty : submitLabel}
              </FxButton>
            )}
          />
        </>
      )}
    >
      {actionItems.length < 2 ? null : actionItems.length <= 4 ? (
        <HkSegments theme={theme} label={copy.actionsA11y} items={actionItems} />
      ) : (
        <HkPills theme={theme} role="radio" items={actionItems} />
      )}

      <Pressable
        onPress={() => {
          barcodeInputRef.current?.focus();
          props.onSimulateScan();
        }}
        accessibilityRole="button"
        accessibilityLabel={copy.simulateScan}
        style={{
          minHeight: 180,
          alignItems: "center",
          justifyContent: "center",
          rowGap: 12,
          borderWidth: 1,
          borderColor: theme.borderStrong,
          borderRadius: MOBILE_V2_RADII.card,
          backgroundColor: theme.surfaceAlt,
        }}
      >
        <LabelFrame theme={theme} />
        <Text style={text.title}>{copy.tapToScan}</Text>
      </Pressable>

      <View style={{ flexDirection: "row", columnGap: 8 }}>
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
          style={resolveFieldOpsInputStyle({ ...hkInput(theme, direction), flex: 1 }, barcodeValue, copy.barcodePlaceholder)}
        />
        <FxButton
          theme={theme}
          variant={barcodeReady ? "primary" : "soft"}
          icon="plus"
          onPress={() => submitBarcode()}
          disabled={!barcodeReady}
          accessibilityLabel={copy.addScanLabel}
          testID="mobile-v2-loader-add-barcode"
        >
          {copy.addScan}
        </FxButton>
      </View>

      {lastScan === undefined ? null : (
        <HkNote
          theme={theme}
          tone={lastScan.status === "ok" ? "success" : lastScan.status === "duplicate" ? "warning" : "danger"}
          icon={lastScan.status === "ok" ? "check" : "alert"}
        >
          {lastScan.status === "ok"
            ? fill(copy.added, { code: lastScan.code })
            : `${lastScan.code}: ${lastScan.status === "duplicate" ? copy.duplicate : copy.failedScan}`}
        </HkNote>
      )}

      {policy.scanModes.length < 2 ? null : (
        <HkSegments
          theme={theme}
          label={copy.modeHeading}
          items={policy.scanModes.map((mode) => ({
            key: mode,
            label: mode === "bulk" ? copy.modeBulk : copy.modeSingle,
            active: mode === props.mode,
            onPress: () => props.onChangeMode(mode),
          }))}
        />
      )}

      <HkLabel theme={theme}>
        {confirmedScanCount > 0
          ? fill(copy.confirmedHeading, { confirmed: num(confirmedScanCount), total: num(scanCount) })
          : copy.recentHeading}
      </HkLabel>
      <HkList theme={theme}>
        {scanCount === 0 ? <HkRow theme={theme} title={copy.empty} titleTone="muted" /> : [...props.recentScans].reverse().map((entry) => (
          <HkRow
            key={entry.id}
            theme={theme}
            lead={(
              <HkTile
                theme={theme}
                icon={entry.status === "ok" ? "check" : "alert"}
                tone={entry.status === "ok" ? "success" : entry.status === "duplicate" ? "warning" : "danger"}
              />
            )}
            title={entry.code}
            code
            badge={isMobileV2LoaderReadbackScanEntry(entry)
              ? <FxChip theme={theme} tone="success" dense>{copy.confirmed}</FxChip>
              : undefined}
            sub={entry.status === "duplicate" ? copy.duplicate : entry.status === "error" ? copy.failedScan : actionName(entry.action)}
            right={<Text style={text.sub}>{formatMobileV2WallClock(entry.time, locale)}</Text>}
          />
        ))}
      </HkList>
    </HkScreen>
  );
}
