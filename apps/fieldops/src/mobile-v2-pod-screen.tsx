// Proof of delivery, one step per screen: a header with the step's title, a
// progress bar, the step, and one main button. The step list comes from
// policy.methods, plus the signature step a handover mode may require.
// "Can't deliver" (mobile-v2-pod-fail-view.tsx) replaces the steps while open.

import * as React from "react";
import { StatusText } from "./mobile-status-announcement";
import { formatMobileV2UserError } from "./mobile-display-error";
import {
  ActivityIndicator,
  Image,
  LayoutChangeEvent,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text as NativeText,
  TextInput,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import { CameraView, useCameraPermissions } from "expo-camera";
import Svg, { Path } from "react-native-svg";

import { ContactlessPodQR } from "./components/ContactlessPodQR";
import {
  formatFieldOpsList,
  formatFieldOpsTemplate,
  getStrings,
  isolateFieldOpsValue,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { MOBILE_SCAN_CAMERA_BARCODE_TYPES, normalizeScanBarcode } from "./mobile-shell-scan-input";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { MobileV2PodFailView } from "./mobile-v2-pod-fail-view";
import { MobileV2PodHandoverCard, MobileV2PodHandoverSheet } from "./mobile-v2-pod-handover-card";
import { FxIcon } from "./mobile-v2-icon";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { formatMobileV2Amount, formatMobileV2CurrencyCompact, formatMobileV2Number, resolveMobileV2CurrencySymbol } from "./mobile-v2-ops-helpers";
import {
  buildMobileV2SignatureArtifactCaptureInput,
  listMissingMobileV2PodArtifactMethods,
  type MobileV2PodArtifactCaptureInput,
  type MobileV2PodArtifactKind,
  type MobileV2PodArtifactLocation,
  type MobileV2PodCapturedArtifact,
  type MobileV2SignaturePoint,
} from "./mobile-v2-pod-artifacts";
import {
  FxButton,
  FxCard,
  FxChip,
  FxCol,
  FxIconButton,
  FxIconTile,
  FxListCard,
  FxListRow,
  FxNumberPad,
  FxRow,
  FxSectionHead,
} from "./mobile-v2-primitives";
import {
  filterPodFailReasons,
  type MobileV2PodFailReason,
  type MobileV2PodMethod,
  type MobileV2PodPolicy,
} from "./mobile-v2-pod-policy";
import { localizeMobileV2HandoverModes, resolveMobileV2HandoverMode, resolveMobileV2PodSteps } from "./mobile-v2-pod-handover";
import type { MobileV2LookupValue } from "./mobile-v2-rpc-hooks";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_LETTER_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  MOBILE_V2_THEMES,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

type PodStringKey = keyof FieldOpsStrings["pod"];

const POD_STEP_TITLE_KEY: Readonly<Record<MobileV2PodMethod, PodStringKey>> = Object.freeze({
  scan: "stepScan",
  photo: "stepPhoto",
  sig: "stepSig",
  otp: "stepOtp",
  id: "stepId",
  cod: "stepCod",
});

const POD_METHOD_LABEL_KEY: Readonly<Record<MobileV2PodMethod, PodStringKey>> = Object.freeze({
  scan: "methodScan",
  photo: "methodPhoto",
  sig: "methodSig",
  otp: "methodOtp",
  id: "methodId",
  cod: "methodCod",
});

interface PodWizardContext {
  readonly customer: string;
  readonly codAmount: number;
  readonly codCurrency: string | null;
}

export interface MobileV2PodScanParcel {
  readonly id: string;
  readonly code: string;
  readonly boxNumber?: number | null;
}

export interface MobileV2PodCommitContext {
  readonly outcome: "delivered" | "partial";
  readonly artifactIds: ReadonlyArray<string>;
  readonly artifacts: ReadonlyArray<MobileV2PodCapturedArtifact>;
  readonly scanCodes: ReadonlyArray<string>;
  readonly deliveredBoxIds: ReadonlyArray<string>;
  readonly deliveredBoxNumbers: ReadonlyArray<number>;
  readonly otpCode: string | null;
  readonly codTenderedAmount: number | null;
  /** #984: the steps the driver completed, policy steps plus any mode-required signature. */
  readonly methods: ReadonlyArray<MobileV2PodMethod>;
  readonly handoverMode: string | null;
  readonly signatureArtifactId: string | null;
}

export interface MobileV2PodFailSubmitContext {
  readonly note: string | null;
  readonly photoCaptured: boolean;
  readonly escalateAcknowledged: boolean;
  readonly artifactIds: ReadonlyArray<string>;
}

export interface MobileV2PodContactlessSigningProps {
  /** True only when the server availability contract confirmed this delivery is eligible. */
  readonly available: boolean;
  /** Active minted signing URL for this delivery, or null before minting / after expiry. */
  readonly signingUrl: string | null;
  /** True once the server confirms the customer's signature was submitted. */
  readonly received: boolean;
  /** True while minting or opening the share sheet. */
  readonly pending?: boolean;
  /** Safe translated error copy (never raw server codes or signing tokens). */
  readonly error?: string | null;
  readonly onShowQr: () => void;
  readonly onShareLink: () => void;
}

// ---------------------------------------------------------------------------
// Component contract
// ---------------------------------------------------------------------------

export interface MobileV2PodScreenProps {
  readonly theme: MobileV2Theme;
  readonly policy: MobileV2PodPolicy;
  readonly hasCod?: boolean;
  readonly contextKey?: string;
  readonly scanExpectedCodes?: ReadonlyArray<string>;
  readonly scanExpectedParcels?: ReadonlyArray<MobileV2PodScanParcel>;
  readonly initialArtifacts?: ReadonlyArray<MobileV2PodCapturedArtifact>;
  /** Recipient name shown in the app-bar sub + sig/cod/id step bodies. */
  readonly customerName?: string;
  /** Dials the customer from the OTP step. */
  readonly onCallCustomer?: () => void;
  /** COD amount due, rendered in the COD step. */
  readonly codAmount?: number;
  readonly codCurrency?: string | null;
  /** Display locale for wizard text and accessibility labels; defaults to English. */
  readonly locale?: string;
  /** True while the final write + same-context confirmation is pending. */
  readonly submitting?: boolean;
  /** #984: `delivery_handover_mode` lookup rows; the choice renders on the first and final steps. */
  readonly handoverModes?: ReadonlyArray<MobileV2LookupValue>;
  readonly handoverModesLoading?: boolean;
  /** #1030: offline with no stored mode list, so a reload cannot help until the device connects. */
  readonly handoverModesOffline?: boolean;
  readonly onRetryHandoverModes?: () => void;
  /**
   * The resolver's raw `stop_kind`. Only `delivery` requires a handover mode,
   * the same check the server makes (#996). Defaults to `delivery`.
   */
  readonly stopKind?: string;
  /** #985: contactless customer signing state and actions when this delivery is eligible. */
  readonly contactlessSigning?: MobileV2PodContactlessSigningProps | null;
  /** "Can't deliver" is open; it is entered from the stop screen. */
  readonly failSheetOpen: boolean;
  readonly onCloseFailSheet: () => void;
  /** Fired by the final-step "Finish delivery" button. */
  readonly onCommit: (context: MobileV2PodCommitContext) => void;
  /** Registers a captured POD artifact through the native shell/backend bridge. */
  readonly onCaptureArtifact?: (
    input: MobileV2PodArtifactCaptureInput,
  ) => Promise<MobileV2PodCapturedArtifact>;
  readonly onArtifactsChange?: (artifacts: ReadonlyArray<MobileV2PodCapturedArtifact>) => void;
  /**
   * Fired by the app-bar back affordance — exits the POD wizard (design
   * ScrPOD `onBack` pops the screen; steps are forward-only via the CTA).
   */
  readonly onExit: () => void;
  readonly onSubmitFail: (
    reason: MobileV2PodFailReason,
    context: MobileV2PodFailSubmitContext,
  ) => void;
  readonly style?: StyleProp<ViewStyle>;
}

const EMPTY_MOBILE_V2_POD_ARTIFACTS: ReadonlyArray<MobileV2PodCapturedArtifact> = Object.freeze([]);
const EMPTY_MOBILE_V2_HANDOVER_MODES: ReadonlyArray<MobileV2LookupValue> = Object.freeze([]);

export function MobileV2PodScreen(props: MobileV2PodScreenProps): React.ReactElement {
  const { theme, policy } = props;
  const t = theme;
  const strings = getStrings(resolveLocaleCode(props.locale));
  const hasCod = props.hasCod ?? false;
  const customer = props.customerName ?? strings.pod.theRecipient;
  const codAmount = props.codAmount ?? 0;
  const scanParcels = React.useMemo(() => {
    const source: ReadonlyArray<MobileV2PodScanParcel> =
      props.scanExpectedParcels !== undefined
        ? props.scanExpectedParcels
        : (props.scanExpectedCodes ?? []).map((code) => ({ id: code, code, boxNumber: null }));
    const seen = new Set<string>();
    const rows: MobileV2PodScanParcel[] = [];
    for (const parcel of source) {
      const code = parcel.code.trim();
      if (code === "" || seen.has(code)) continue;
      seen.add(code);
      rows.push(Object.freeze({
        id: parcel.id.trim() !== "" ? parcel.id.trim() : code,
        code,
        boxNumber: parcel.boxNumber ?? null,
      }));
    }
    return Object.freeze(rows);
  }, [props.scanExpectedCodes, props.scanExpectedParcels]);
  const scanExpectedCodes = React.useMemo(
    () => Object.freeze(scanParcels.map((parcel) => parcel.code)),
    [scanParcels],
  );
  const wizardCtx: PodWizardContext = {
    customer,
    codAmount,
    codCurrency: props.codCurrency === undefined ? policy.codCurrency : props.codCurrency,
  };

  // Wizard step sequence is the policy.methods order (config-driven), plus
  // the signature step when the chosen handover mode requires one (#984).
  const rawHandoverModes = props.handoverModes ?? EMPTY_MOBILE_V2_HANDOVER_MODES;
  const handoverModes = React.useMemo(
    () => localizeMobileV2HandoverModes(rawHandoverModes, strings.pod),
    [rawHandoverModes, strings],
  );
  const [handoverOpen, setHandoverOpen] = React.useState(false);
  const [pickedHandoverMode, setPickedHandoverMode] = React.useState<string | null>(null);
  const handoverMode = resolveMobileV2HandoverMode(handoverModes, pickedHandoverMode);
  const steps = React.useMemo(
    () => resolveMobileV2PodSteps({ methods: policy.methods, handoverMode, handoverModes }),
    [policy.methods, handoverMode, handoverModes],
  );
  const stepCount = Math.max(steps.length, 1);
  const [stepIndex, setStepIndex] = React.useState(0);
  const safeIndex = Math.min(stepIndex, stepCount - 1);
  const activeStep: MobileV2PodMethod = steps[safeIndex] ?? "scan";
  const isFinalStep = safeIndex >= stepCount - 1;
  // Steps are forward-only, so the choice also shows on the final step,
  // where a refused mode is chosen again after the list refreshes.
  const showHandover = safeIndex === 0 || isFinalStep;
  const showContactlessSigning =
    props.contactlessSigning?.available === true &&
    (activeStep === "sig" || (isFinalStep && !steps.includes("sig")));
  const stepTitle = strings.pod[POD_STEP_TITLE_KEY[activeStep]];
  const stepSubtitle = formatFieldOpsTemplate(
    strings.pod.stepOf,
    {
      step: formatMobileV2Number(safeIndex + 1, props.locale),
      count: formatMobileV2Number(stepCount, props.locale),
      customer,
    },
    props.locale,
  );

  const [hasPhoto, setHasPhoto] = React.useState(false);
  const [scannedCodes, setScannedCodes] = React.useState<ReadonlyArray<string>>([]);
  const [otpCode, setOtpCode] = React.useState("");
  const [codTenderedAmount, setCodTenderedAmount] = React.useState(codAmount);
  const initialArtifacts = props.initialArtifacts ?? EMPTY_MOBILE_V2_POD_ARTIFACTS;
  const initialArtifactsKey = React.useMemo(
    () => initialArtifacts.map((artifact) => artifact.artifactId).join("|"),
    [initialArtifacts],
  );
  const [artifacts, setArtifacts] = React.useState<ReadonlyArray<MobileV2PodCapturedArtifact>>(
    () => initialArtifacts,
  );
  const [captureError, setCaptureError] = React.useState<string | null>(null);
  const [artifactGateMessage, setArtifactGateMessage] = React.useState<string | null>(null);
  const [capturingKind, setCapturingKind] = React.useState<MobileV2PodArtifactKind | null>(null);
  const [cameraCapture, setCameraCapture] = React.useState<{
    readonly method: MobileV2PodMethod;
    readonly kind: MobileV2PodArtifactKind;
    readonly usage: "pod" | "fail";
  } | null>(null);
  // Shown back to the driver on this visit only; the saved photo itself lives in storage.
  const [previews, setPreviews] = React.useState<Partial<Record<MobileV2PodMethod, string>>>({});
  const [scanning, setScanning] = React.useState(false);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = React.useRef<{ takePictureAsync?: (options?: Record<string, unknown>) => Promise<unknown> } | null>(null);

  const visibleReasons = React.useMemo(
    () => filterPodFailReasons(policy, { hasCod }),
    [policy, hasCod],
  );
  React.useEffect(() => {
    setArtifacts(initialArtifacts);
  }, [initialArtifacts, initialArtifactsKey]);
  React.useEffect(() => {
    setScannedCodes([]);
    setOtpCode("");
    setCodTenderedAmount(codAmount);
    setHasPhoto(false);
    setPreviews({});
    setScanning(false);
    setPickedHandoverMode(null);
  }, [props.contextKey, codAmount]);

  const replaceArtifact = React.useCallback((artifact: MobileV2PodCapturedArtifact): void => {
    setArtifacts((current) => {
      const next = Object.freeze([
        ...current.filter((entry) => !(entry.kind === artifact.kind && entry.method === artifact.method)),
        artifact,
      ]);
      props.onArtifactsChange?.(next);
      return next;
    });
  }, [props.onArtifactsChange]);

  const registerArtifact = React.useCallback(async (
    input: MobileV2PodArtifactCaptureInput,
  ): Promise<MobileV2PodCapturedArtifact> => {
    setCaptureError(null);
    setCapturingKind(input.kind);
    try {
      let artifact: MobileV2PodCapturedArtifact;
      if (props.onCaptureArtifact !== undefined) {
        artifact = await props.onCaptureArtifact(input);
      } else {
        artifact = {
          artifactId: `preview-${input.kind}-${input.capturedAt}`,
          kind: input.kind,
          method: input.method,
          capturedAt: input.capturedAt,
          storageKey: null,
        };
      }
      replaceArtifact(artifact);
      return artifact;
    } catch (error) {
      const message = formatMobileV2UserError(error, strings.pod.registerFailed, strings.routeReadAccess.title);
      setCaptureError(message);
      throw error;
    } finally {
      setCapturingKind(null);
    }
  }, [props.onCaptureArtifact, replaceArtifact, strings]);

  const allowCamera = React.useCallback(async (): Promise<boolean> => {
    setCaptureError(null);
    if (cameraPermission?.granted === true || (await requestCameraPermission()).granted === true) return true;
    setCaptureError(strings.pod.cameraPermissionRequired);
    return false;
  }, [cameraPermission?.granted, requestCameraPermission, strings]);

  const openCameraCapture = React.useCallback(async (
    method: MobileV2PodMethod,
    kind: MobileV2PodArtifactKind,
    usage: "pod" | "fail" = "pod",
  ): Promise<void> => {
    if (await allowCamera()) setCameraCapture({ method, kind, usage });
  }, [allowCamera]);

  const captureCameraArtifact = React.useCallback(async (): Promise<void> => {
    if (cameraCapture === null || capturingKind !== null) return;
    const camera = cameraRef.current;
    if (camera?.takePictureAsync === undefined) {
      setCaptureError(strings.pod.cameraNotReady);
      return;
    }
    try {
      const photo = await camera.takePictureAsync({
        quality: 0.55,
        base64: true,
        skipProcessing: true,
      }) as Record<string, unknown>;
      const base64 = typeof photo.base64 === "string" ? photo.base64 : null;
      if (base64 === null || base64.trim() === "") {
        setCaptureError(strings.pod.cameraNoImage);
        return;
      }
      const artifact = await registerArtifact({
        kind: cameraCapture.kind,
        method: cameraCapture.method,
        mimeType: "image/jpeg",
        extension: "jpg",
        capturedAt: new Date().toISOString(),
        base64,
        metadata: {
          proof_type: cameraCapture.method,
          artifact_kind: cameraCapture.kind,
          capture_usage: cameraCapture.usage,
        },
      }).catch(() => null);
      // Registration already set the specific error. Keep the camera open for retry.
      if (!artifact) return;
      if (cameraCapture.usage === "fail") {
        setHasPhoto(true);
      } else {
        setPreviews((current) => ({ ...current, [cameraCapture.method]: base64.startsWith("data:") ? base64 : `data:image/jpeg;base64,${base64}` }));
      }
      setCameraCapture(null);
    } catch (error) {
      setCaptureError(formatMobileV2UserError(error, strings.pod.captureFailed, strings.routeReadAccess.title));
    }
  }, [cameraCapture, capturingKind, registerArtifact, strings]);

  const captureSignatureArtifact = React.useCallback(async (input: {
    readonly strokes: ReadonlyArray<ReadonlyArray<MobileV2SignaturePoint>>;
    readonly width: number;
    readonly height: number;
  }): Promise<void> => {
    const capturedAt = new Date().toISOString();
    await registerArtifact(buildMobileV2SignatureArtifactCaptureInput({ ...input, capturedAt }));
  }, [registerArtifact]);

  const artifactIds = React.useMemo(
    () => Object.freeze(artifacts.map((artifact) => artifact.artifactId)),
    [artifacts],
  );
  const activeMissingArtifactMethods = React.useMemo(
    () => listMissingMobileV2PodArtifactMethods([activeStep], artifacts),
    [activeStep, artifacts],
  );
  const allMissingArtifactMethods = React.useMemo(
    () => listMissingMobileV2PodArtifactMethods(steps, artifacts),
    [steps, artifacts],
  );
  const artifactGateHint = React.useMemo(() => {
    const missing = isFinalStep ? allMissingArtifactMethods : activeMissingArtifactMethods;
    if (missing.length === 0) return null;
    const missingList = formatFieldOpsList(missing.map((method) => strings.pod[POD_METHOD_LABEL_KEY[method]]), strings);
    return (isFinalStep ? strings.pod.gateFinal : strings.pod.gateStep).replace("{list}", () => missingList);
  }, [activeMissingArtifactMethods, allMissingArtifactMethods, isFinalStep, strings]);
  const scanGateHint = React.useMemo(() => {
    if (activeStep !== "scan") return null;
    if (scanExpectedCodes.length === 0) return strings.pod.noBarcodeForScan;
    return scannedCodes.length > 0
      ? null
      : strings.pod.scanGate.replace("{count}", () => formatMobileV2Number(scanExpectedCodes.length, props.locale));
  }, [activeStep, props.locale, scanExpectedCodes, scannedCodes.length, strings]);
  const otpGateHint = React.useMemo(() => {
    if (activeStep !== "otp") return null;
    return otpCode.length >= 4 ? null : strings.pod.otpGate;
  }, [activeStep, otpCode.length, strings]);
  // The server refuses a full or partial delivery of a delivery stop without a
  // handover mode (#996), and a queued refusal is dead-lettered, so an empty or
  // failed mode list blocks a delivery stop here and the card offers the
  // reload. Other stop kinds go on without a mode, as the server allows.
  const handoverRequired = (props.stopKind ?? "delivery") === "delivery";
  const handoverModesLoading = props.handoverModesLoading === true;
  const handoverListBlocks = showHandover
    && (handoverModesLoading || (handoverRequired && handoverModes.length === 0));
  // While the modes load or did not load, the card's status line is the one
  // announcement (DESIGN.md: one live region per state change), so the
  // footer adds no hint of its own.
  const handoverGateHint = showHandover && !handoverModesLoading && handoverModes.length > 0 && handoverMode === null
    ? strings.pod.handoverGate
    : null;
  const stepGateHint = handoverGateHint ?? artifactGateHint ?? scanGateHint ?? otpGateHint;

  React.useEffect(() => {
    if (artifactGateHint === null) {
      setArtifactGateMessage(null);
    }
  }, [artifactGateHint]);

  const goNext = (): void => {
    if (stepGateHint !== null) {
      setArtifactGateMessage(stepGateHint);
      return;
    }
    if (handoverListBlocks) return;
    if (isFinalStep) {
      if (props.submitting === true) return;
      const scannedSet = new Set(scannedCodes);
      const deliveredParcels = scanParcels.filter((parcel) => scannedSet.has(parcel.code));
      const deliveredBoxNumbers = Object.freeze(
        deliveredParcels
          .map((parcel) => parcel.boxNumber)
          .filter((boxNumber): boxNumber is number =>
            typeof boxNumber === "number" && Number.isSafeInteger(boxNumber) && boxNumber > 0,
          ),
      );
      props.onCommit({
        outcome:
          scanExpectedCodes.length > 1
          && scannedCodes.length > 0
          && scannedCodes.length < scanExpectedCodes.length
            ? "partial"
            : "delivered",
        artifactIds,
        artifacts,
        scanCodes: scannedCodes,
        deliveredBoxIds: Object.freeze(deliveredParcels.map((parcel) => parcel.id)),
        deliveredBoxNumbers,
        otpCode: otpCode.length > 0 ? otpCode : null,
        codTenderedAmount: hasCod ? codTenderedAmount : null,
        methods: steps,
        handoverMode,
        signatureArtifactId: steps.includes("sig")
          ? artifacts.find((artifact) => artifact.kind === "signature")?.artifactId ?? null
          : null,
      });
      return;
    }
    setCaptureError(null);
    setScanning(false);
    setStepIndex((i) => Math.min(stepCount - 1, i + 1));
  };

  const localeCode = resolveLocaleCode(props.locale);
  const count = (prefix: "scanMore" | "deliverOnly" | "digitsLeft", n: number): string =>
    selectFieldOpsPluralForm(strings.pod, prefix, localeCode, n)
      .replace("{count}", () => formatMobileV2Number(n, props.locale));
  const leftToScan = scanExpectedCodes.length - scannedCodes.length;
  const partial = scannedCodes.length > 0 && leftToScan > 0;
  const nextLabel = isFinalStep
    ? props.submitting === true
      ? strings.pod.committing
      : partial ? strings.pod.commitPartial : strings.pod.commit
    : activeStep === "otp" && otpCode.length < 4
      ? count("digitsLeft", 4 - otpCode.length)
      : strings.pod.captureContinue.replace("{step}", () => strings.pod[POD_METHOD_LABEL_KEY[steps[safeIndex + 1] ?? activeStep]]);
  const nextButton = (
    <FxButton
      theme={theme}
      variant={isFinalStep ? "success" : "primary"}
      full
      size="lg"
      icon={isFinalStep ? "check" : undefined}
      iconRight={isFinalStep || otpGateHint !== null ? undefined : "chevron-right"}
      onPress={goNext}
      disabled={props.submitting === true || capturingKind !== null || stepGateHint !== null || handoverListBlocks}
    >
      {nextLabel}
    </FxButton>
  );
  const camera = cameraCapture === null ? null : (
    <PodCameraCapturePanel
      theme={t}
      strings={strings}
      cameraRef={cameraRef}
      busy={capturingKind !== null}
      onCapture={captureCameraArtifact}
      onCancel={() => setCameraCapture(null)}
    />
  );

  return (
    <View style={[{ flex: 1, backgroundColor: t.bg }, props.style]}>
      {/* This screen owns its header because the title changes per step. */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          columnGap: MOBILE_V2_SPACING.xl,
          minHeight: 64,
          paddingHorizontal: MOBILE_V2_SPACING["4xl"],
          paddingVertical: MOBILE_V2_SPACING.md,
          borderBottomColor: t.border,
          borderBottomWidth: 1,
          backgroundColor: t.surface,
        }}
      >
        {/* #2177: a 44x44 Back in the header's old 28px start slot (a
            36px box less its 8px start overhang), so the title keeps its
            place. Growing 4px toward the title and 12px into the 16px
            padding keeps the glyph 10px from the slot start, as before. */}
        <FxIconButton
          icon="arrow-left"
          iconSize={22}
          slot={28}
          endRoom={MOBILE_V2_SPACING.sm}
          color={t.ink}
          accessibilityLabel={strings.shell.back}
          onPress={props.failSheetOpen ? props.onCloseFailSheet : props.onExit}
        />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text
            style={{
              fontSize: MOBILE_V2_TYPE_SIZES.appBarTitle,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
              letterSpacing: MOBILE_V2_TYPE_LETTER_SPACING.appBarTitle,
              color: t.ink,
              fontFamily: MOBILE_V2_FONT_SANS,
            }}
          >
            {props.failSheetOpen ? strings.stop.cantDeliver : stepTitle}
          </Text>
          <Text
            style={{
              fontSize: MOBILE_V2_TYPE_SIZES.appBarSubtitle,
              color: t.muted,
              marginTop: 2,
              fontFamily: MOBILE_V2_FONT_SANS,
            }}
          >
            {props.failSheetOpen ? customer : stepSubtitle}
          </Text>
        </View>
      </View>

      {props.failSheetOpen ? (
        <MobileV2PodFailView
          theme={theme}
          strings={strings}
          reasons={visibleReasons}
          hasPhoto={hasPhoto}
          onTakePhoto={() => { void openCameraCapture("photo", "photo", "fail"); }}
          camera={
            <>
              {camera}
              {captureError !== null ? <PodCaptureError theme={t} message={captureError} /> : null}
            </>
          }
          submitting={props.submitting === true}
          onClose={props.onCloseFailSheet}
          onSubmit={(reason, input) => props.onSubmitFail(reason, { ...input, photoCaptured: hasPhoto, artifactIds })}
        />
      ) : (
      <>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          flexGrow: 1,
          paddingHorizontal: MOBILE_V2_SPACING["4xl"],
          paddingVertical: MOBILE_V2_SPACING["3xl"],
          rowGap: MOBILE_V2_SPACING["2xl"],
        }}
      >
        <FxRow gap={MOBILE_V2_SPACING.sm}>
          {steps.map((stepKey, i) => (
            <View
              key={stepKey}
              style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: i <= safeIndex ? t.accent : t.borderStrong }}
            />
          ))}
        </FxRow>

          {/* A non-delivery stop needs no mode, so the "reload to finish the delivery" card would not be true there. */}
          {showHandover && (handoverRequired || handoverModes.length > 0 || handoverModesLoading) ? (
            <MobileV2PodHandoverCard
              theme={theme}
              strings={strings}
              modes={handoverModes}
              selected={handoverMode}
              loading={handoverModesLoading}
              offline={props.handoverModesOffline === true}
              onOpen={() => setHandoverOpen(true)}
              onRetry={props.onRetryHandoverModes}
            />
          ) : null}
          <PodStepBody
            step={activeStep}
            theme={theme}
            strings={strings}
            locale={props.locale ?? "en"}
            ctx={wizardCtx}
            onCallCustomer={props.onCallCustomer}
            artifacts={artifacts}
            captureError={captureError}
            capturingKind={capturingKind}
            camera={camera}
            previews={previews}
            scanning={scanning}
            onStopScanning={() => setScanning(false)}
            scanParcels={scanParcels}
            scanExpectedCodes={scanExpectedCodes}
            scannedCodes={scannedCodes}
            onToggleScanCode={(code) => {
              setScannedCodes((current) => {
                const next = new Set(current);
                if (next.has(code)) {
                  next.delete(code);
                } else {
                  next.add(code);
                }
                return Object.freeze([...next].filter((entry) => scanExpectedCodes.includes(entry)));
              });
            }}
            onConfirmAllScans={() => setScannedCodes(scanExpectedCodes)}
            onClearScans={() => setScannedCodes(Object.freeze([]))}
            otpCode={otpCode}
            onOtpCodeChange={setOtpCode}
            codTenderedAmount={codTenderedAmount}
            onCodTenderedAmountChange={setCodTenderedAmount}
            onOpenCameraCapture={openCameraCapture}
            onCaptureSignatureArtifact={captureSignatureArtifact}
          />
          {showContactlessSigning && props.contactlessSigning != null ? (
            <PodContactlessSigningCard
              theme={theme}
              strings={strings}
              signing={props.contactlessSigning}
              submitting={props.submitting === true}
            />
          ) : null}
      </ScrollView>

      <View
        style={{
          paddingHorizontal: MOBILE_V2_SPACING["4xl"],
          paddingVertical: MOBILE_V2_SPACING["2xl"],
          rowGap: MOBILE_V2_SPACING.md,
          borderTopWidth: 1,
          borderTopColor: t.border,
          backgroundColor: t.surface,
        }}
      >
        {activeStep === "scan" && scanExpectedCodes.length > 0 && leftToScan > 0 ? (
          <>
            <FxButton
              theme={theme}
              variant={scanning ? "soft" : "primary"}
              full
              size="lg"
              icon={scanning ? "x" : "scan"}
              onPress={() => {
                if (scanning) setScanning(false);
                else void allowCamera().then((allowed) => { if (allowed) setScanning(true); });
              }}
            >
              {scanning
                ? strings.pod.stopScanning
                : scannedCodes.length === 0 ? strings.pod.scanMoreZero : count("scanMore", leftToScan)}
            </FxButton>
            {partial ? (
              <FxButton
                theme={theme}
                variant="ghost"
                full
                size="md"
                disabled={props.submitting === true || handoverListBlocks || stepGateHint !== null}
                onPress={goNext}
              >
                {isFinalStep ? strings.pod.commitPartial : count("deliverOnly", scannedCodes.length)}
              </FxButton>
            ) : null}
          </>
        ) : activeStep === "id" && !artifacts.some((artifact) => artifact.method === "id") && cameraCapture === null ? (
          <FxButton
            theme={theme}
            variant="primary"
            full
            size="lg"
            icon="scan"
            disabled={props.submitting === true}
            onPress={() => { void openCameraCapture("id", "identity"); }}
          >
            {strings.pod.scanId}
          </FxButton>
        ) : nextButton}
        <PodArtifactGateMessage theme={theme} message={artifactGateMessage ?? stepGateHint} />
      </View>
      </>
      )}
      <MobileV2PodHandoverSheet
        theme={theme}
        strings={strings}
        visible={handoverOpen}
        modes={handoverModes}
        selected={handoverMode}
        stepsFor={(mode) => resolveMobileV2PodSteps({ methods: policy.methods, handoverMode: mode, handoverModes })}
        methodName={(method) => strings.pod[POD_METHOD_LABEL_KEY[method]]}
        onSelect={setPickedHandoverMode}
        onClose={() => setHandoverOpen(false)}
      />
    </View>
  );
}

// #985: contactless customer signing card shown on eligible deliveries.
function PodContactlessSigningCard(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly signing: MobileV2PodContactlessSigningProps;
  readonly submitting: boolean;
}): React.ReactElement {
  const t = props.theme;
  const copy = props.strings.customerSigning;
  const { signing } = props;
  const busy = signing.pending === true || props.submitting;
  const hasSigningUrl = typeof signing.signingUrl === "string" && signing.signingUrl.trim() !== "";

  return (
    <FxCard theme={t} testID="mobile-customer-signing-card">
      <FxCol gap={MOBILE_V2_SPACING.lg}>
        <FxRow gap={MOBILE_V2_SPACING["2xl"]} align="center">
          <FxIconTile theme={t} icon="grid" tone="info" />
          <View style={{ flex: 1, minWidth: 0, rowGap: 2 }}>
            <Text style={{ color: t.ink, fontSize: 15, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
              {copy.sectionTitle}
            </Text>
            {signing.received ? null : (
              <Text style={{ color: t.muted, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS }}>
                {hasSigningUrl ? copy.qrReadyHint : copy.hint}
              </Text>
            )}
          </View>
        </FxRow>
        {signing.received ? (
          <FxRow gap={MOBILE_V2_SPACING.md} align="center">
            <FxIcon name="check" size={18} color={t.success} />
            <StatusText
              testID="mobile-customer-signing-received"
              politeness="polite"
              style={{
                flex: 1,
                color: t.success,
                fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
              }}
            >
              {copy.received}
            </StatusText>
          </FxRow>
        ) : (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            {hasSigningUrl && signing.signingUrl !== null ? (
              <View
                style={{
                  alignItems: "center",
                  padding: MOBILE_V2_SPACING.lg,
                  borderRadius: MOBILE_V2_RADII.card,
                  borderWidth: 1,
                  borderColor: t.border,
                  backgroundColor: t.surface,
                }}
              >
                <ContactlessPodQR
                  signingUrl={signing.signingUrl}
                  accessibilityLabel={copy.qrLabel}
                  testID="mobile-customer-signing-qr"
                />
              </View>
            ) : (
              <FxButton
                theme={t}
                variant="soft"
                full
                size="md"
                icon="qr"
                testID="mobile-show-customer-signing-qr"
                disabled={busy}
                onPress={signing.onShowQr}
              >
                {copy.showQr}
              </FxButton>
            )}
            <FxButton
              theme={t}
              variant="ghost"
              full
              size="md"
              icon="share"
              testID="mobile-share-customer-signing-link"
              disabled={busy}
              onPress={signing.onShareLink}
            >
              {copy.shareLink}
            </FxButton>
            {signing.pending === true ? (
              <PodBusyIndicator theme={t} label={copy.preparing} />
            ) : null}
            {typeof signing.error === "string" && signing.error.trim() !== "" ? (
              <StatusText
                testID="mobile-customer-signing-error"
                politeness="assertive"
                style={{
                  color: t.danger,
                  fontSize: MOBILE_V2_TYPE_SIZES.body,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                }}
              >
                {signing.error}
              </StatusText>
            ) : null}
          </FxCol>
        )}
      </FxCol>
    </FxCard>
  );
}

function PodStepBody(props: {
  readonly step: MobileV2PodMethod;
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly ctx: PodWizardContext;
  readonly locale: string;
  readonly artifacts: ReadonlyArray<MobileV2PodCapturedArtifact>;
  readonly captureError: string | null;
  readonly capturingKind: MobileV2PodArtifactKind | null;
  /** The open camera with its shutter, or null. */
  readonly camera: React.ReactNode;
  readonly previews: Partial<Record<MobileV2PodMethod, string>>;
  readonly scanning: boolean;
  readonly onStopScanning: () => void;
  readonly scanParcels: ReadonlyArray<MobileV2PodScanParcel>;
  readonly scanExpectedCodes: ReadonlyArray<string>;
  readonly scannedCodes: ReadonlyArray<string>;
  readonly onToggleScanCode: (code: string) => void;
  readonly onConfirmAllScans: () => void;
  readonly onClearScans: () => void;
  readonly otpCode: string;
  readonly onOtpCodeChange: (code: string) => void;
  readonly onCallCustomer?: () => void;
  readonly codTenderedAmount: number;
  readonly onCodTenderedAmountChange: (amount: number) => void;
  readonly onOpenCameraCapture: (method: MobileV2PodMethod, kind: MobileV2PodArtifactKind) => Promise<void>;
  readonly onCaptureSignatureArtifact: (input: {
    readonly strokes: ReadonlyArray<ReadonlyArray<MobileV2SignaturePoint>>;
    readonly width: number;
    readonly height: number;
  }) => Promise<void>;
}): React.ReactElement {
  const hasArtifact = (method: MobileV2PodMethod, kind?: MobileV2PodArtifactKind): boolean =>
    props.artifacts.some((artifact) => artifact.method === method && (kind === undefined || artifact.kind === kind));
  switch (props.step) {
    case "scan":
      return (
        <PodScanBody
          theme={props.theme}
          strings={props.strings}
          locale={props.locale}
          parcels={props.scanParcels}
          expectedCodes={props.scanExpectedCodes}
          scannedCodes={props.scannedCodes}
          onToggleScanCode={props.onToggleScanCode}
          onConfirmAllScans={props.onConfirmAllScans}
          onClearScans={props.onClearScans}
          scanning={props.scanning}
          onStopScanning={props.onStopScanning}
          captureError={props.captureError}
        />
      );
    case "photo":
      return (
        <PodPhotoBody
          theme={props.theme}
          strings={props.strings}
          taken={hasArtifact("photo", "photo")}
          location={props.artifacts.find((artifact) => artifact.method === "photo" && artifact.kind === "photo")?.location ?? null}
          captureError={props.captureError}
          preview={props.previews.photo}
          camera={props.camera}
          onOpenCamera={() => props.onOpenCameraCapture("photo", "photo")}
        />
      );
    case "sig":
      return (
        <PodSigBody
          theme={props.theme}
          strings={props.strings}
          customer={props.ctx.customer}
          captured={hasArtifact("sig", "signature")}
          busy={props.capturingKind === "signature"}
          captureError={props.captureError}
          onCaptureSignatureArtifact={props.onCaptureSignatureArtifact}
        />
      );
    case "otp":
      return <PodOtpBody theme={props.theme} strings={props.strings} code={props.otpCode} onChangeCode={props.onOtpCodeChange} onCallCustomer={props.onCallCustomer} />;
    case "id":
      return (
        <PodIdBody
          theme={props.theme}
          strings={props.strings}
          customer={props.ctx.customer}
          captured={hasArtifact("id", "identity")}
          captureError={props.captureError}
          preview={props.previews.id}
          camera={props.camera}
          onOpenCamera={() => props.onOpenCameraCapture("id", "identity")}
        />
      );
    case "cod":
      return (
        <PodCodBody
          theme={props.theme}
          strings={props.strings}
          locale={props.locale}
          amount={props.ctx.codAmount}
          currency={props.ctx.codCurrency}
          tendered={props.codTenderedAmount}
          onTenderedChange={props.onCodTenderedAmountChange}
        />
      );
    default:
      return (
        <PodScanBody
          theme={props.theme}
          strings={props.strings}
          locale={props.locale}
          parcels={props.scanParcels}
          expectedCodes={props.scanExpectedCodes}
          scannedCodes={props.scannedCodes}
          onToggleScanCode={props.onToggleScanCode}
          onConfirmAllScans={props.onConfirmAllScans}
          onClearScans={props.onClearScans}
          scanning={props.scanning}
          onStopScanning={props.onStopScanning}
          captureError={props.captureError}
        />
      );
  }
}

function PodArtifactGateMessage(props: {
  readonly theme: MobileV2Theme;
  readonly message: string | null;
}): React.ReactElement | null {
  if (props.message === null) return null;
  const t = props.theme;
  return (
    <FxRow gap={MOBILE_V2_SPACING.sm} align="center">
      <FxIcon name="alert" size={15} color={t.warning} />
      <StatusText
        politeness="assertive"
        style={{
          flex: 1,
          color: t.warning,
          fontSize: MOBILE_V2_TYPE_SIZES.caption,
          fontFamily: MOBILE_V2_FONT_SANS,
        }}
      >
        {props.message}
      </StatusText>
    </FxRow>
  );
}

/** A framed picture of what to point the camera at, or the live camera in its place. */
function PodViewfinder(props: {
  readonly theme: MobileV2Theme;
  readonly hint: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const t = props.theme;
  return (
    <View
      style={{
        minHeight: 200,
        paddingVertical: MOBILE_V2_SPACING["5xl"],
        alignItems: "center",
        justifyContent: "center",
        rowGap: MOBILE_V2_SPACING["2xl"],
        borderRadius: MOBILE_V2_RADII.card,
        borderWidth: 1,
        borderColor: t.border,
        backgroundColor: t.surfaceAlt,
      }}
    >
      <View
        aria-hidden
        style={{
          paddingVertical: 18,
          paddingHorizontal: 22,
          borderRadius: MOBILE_V2_RADII.card,
          borderWidth: 2,
          borderColor: t.accent,
        }}
      >
        {props.children}
      </View>
      <Text
        style={{
          color: t.ink,
          fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
          fontFamily: MOBILE_V2_FONT_SANS,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
        }}
      >
        {props.hint}
      </Text>
    </View>
  );
}

const BARCODE_BARS = [3, 1, 2, 4, 1, 3, 1, 2, 1, 4, 2, 1, 3, 2, 1, 1, 4, 2, 3, 1, 2, 1, 3, 4, 1, 2, 3, 1];
// Labels, ID cards and the signature pad are paper, whatever the theme.
const PAPER = MOBILE_V2_THEMES.light;

function PodScanBody(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly locale?: string;
  readonly parcels: ReadonlyArray<MobileV2PodScanParcel>;
  readonly expectedCodes: ReadonlyArray<string>;
  readonly scannedCodes: ReadonlyArray<string>;
  readonly onToggleScanCode: (code: string) => void;
  readonly onConfirmAllScans: () => void;
  readonly onClearScans: () => void;
  readonly scanning: boolean;
  readonly onStopScanning: () => void;
  readonly captureError: string | null;
}): React.ReactElement {
  const t = props.theme;
  const pod = props.strings.pod;
  const expectedCount = props.expectedCodes.length;
  const scannedCount = props.scannedCodes.length;
  const allScanned = expectedCount > 0 && scannedCount >= expectedCount;
  const scannedSet = new Set(props.scannedCodes);
  const partialScanned = scannedCount > 0 && scannedCount < expectedCount;
  const [wrongCode, setWrongCode] = React.useState<string | null>(null);
  const { scanning, onStopScanning } = props;
  React.useEffect(() => {
    if (allScanned && scanning) onStopScanning();
  }, [allScanned, scanning, onStopScanning]);
  const onBarcode = (raw: string): void => {
    const code = normalizeScanBarcode(raw);
    if (code === "") return;
    const match = props.expectedCodes.find((expected) => normalizeScanBarcode(expected) === code);
    setWrongCode(match === undefined ? code : null);
    if (match !== undefined && !scannedSet.has(match)) props.onToggleScanCode(match);
  };
  return (
    <>
      {scanning ? (
        <View style={{ height: 240, borderRadius: MOBILE_V2_RADII.card, overflow: "hidden", backgroundColor: t.chrome }}>
          <CameraView
            style={{ flex: 1 }}
            facing="back"
            onBarcodeScanned={(result) => onBarcode(String(result.data ?? ""))}
            barcodeScannerSettings={{ barcodeTypes: MOBILE_SCAN_CAMERA_BARCODE_TYPES }}
          />
        </View>
      ) : allScanned ? null : (
        <PodViewfinder theme={t} hint={pod.pointAtLabel}>
          <View style={{ flexDirection: "row", columnGap: 3, padding: 12, borderRadius: 6, backgroundColor: PAPER.surface }}>
            {BARCODE_BARS.map((width, index) => (
              <View key={index} style={{ width, height: 46, backgroundColor: PAPER.ink }} />
            ))}
          </View>
        </PodViewfinder>
      )}
      {wrongCode !== null ? (
        <PodCaptureError theme={t} message={pod.wrongParcel.replace("{code}", () => isolateFieldOpsValue(wrongCode))} />
      ) : null}
      {props.captureError !== null ? <PodCaptureError theme={t} message={props.captureError} /> : null}
      <FxSectionHead
        theme={t}
        label={pod.parcels}
        style={{ paddingVertical: 0 }}
        right={
          <FxChip theme={t} tone={allScanned ? "success" : "warning"}>
            {pod.scanCount
              .replace("{scanned}", () => formatMobileV2Number(scannedCount, props.locale))
              .replace("{expected}", () => formatMobileV2Number(expectedCount, props.locale))}
          </FxChip>
        }
      />
      {props.parcels.length > 0 ? (
        <FxListCard theme={t}>
          {props.parcels.map((parcel, index) => {
            const scanned = scannedSet.has(parcel.code);
            return (
              <FxListRow
                key={parcel.code}
                theme={t}
                icon={scanned ? "check" : "package"}
                tone={scanned ? "success" : "neutral"}
                title={parcel.code}
                titleMono
                sub={scanned ? pod.scanned : pod.notScanned}
                accessibilityLabel={formatFieldOpsTemplate(
                  pod.parcelA11y,
                  { index: formatMobileV2Number(index + 1, props.locale), code: parcel.code },
                  props.locale,
                )}
                accessibilityHint={scanned ? pod.scanned : pod.notScanned}
                onPress={() => props.onToggleScanCode(parcel.code)}
                right={scanned ? undefined : (
                  <Text style={{ color: t.ink, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
                    {pod.tapToScan}
                  </Text>
                )}
              />
            );
          })}
        </FxListCard>
      ) : null}
      {partialScanned ? (
        <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: t.warning, fontFamily: MOBILE_V2_FONT_SANS }}>
          {pod.partialWarning}
        </Text>
      ) : null}
      {expectedCount > 0 ? (
        <FxRow gap={MOBILE_V2_SPACING.lg} wrap>
          {allScanned ? null : (
            <FxButton theme={t} variant="ghost" size="sm" icon="check" onPress={props.onConfirmAllScans}>
              {pod.confirmAllParcels}
            </FxButton>
          )}
          {scannedCount > 0 ? (
            <FxButton theme={t} variant="ghost" size="sm" icon="undo" onPress={props.onClearScans}>
              {pod.clearPartialScan}
            </FxButton>
          ) : null}
        </FxRow>
      ) : null}
    </>
  );
}

function PodPhotoBody(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly taken: boolean;
  /** Where the registered photo was taken; null when the device gave no position. */
  readonly location: MobileV2PodArtifactLocation | null;
  readonly captureError: string | null;
  readonly preview: string | undefined;
  readonly camera: React.ReactNode;
  readonly onOpenCamera: () => void;
}): React.ReactElement {
  const t = props.theme;
  const pod = props.strings.pod;
  return (
    <>
      {props.camera ?? (
        <Pressable
          onPress={props.onOpenCamera}
          accessibilityRole="button"
          accessibilityLabel={props.taken ? pod.photoRetakeA11y : pod.capturePhotoA11y}
          style={{
            height: 300,
            alignItems: "center",
            justifyContent: "center",
            rowGap: MOBILE_V2_SPACING.lg,
            borderRadius: MOBILE_V2_RADII.card,
            borderWidth: 1,
            borderColor: t.borderStrong,
            backgroundColor: t.surfaceAlt,
            overflow: "hidden",
          }}
        >
          {props.preview !== undefined ? (
            <Image source={{ uri: props.preview }} resizeMode="cover" style={StyleSheet.absoluteFill} />
          ) : (
            <>
              <FxIcon name={props.taken ? "check" : "camera"} size={40} color={props.taken ? t.success : t.ink} />
              <Text
                style={{
                  color: t.ink,
                  fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                }}
              >
                {props.taken ? pod.registered : pod.photoTileLabel}
              </Text>
            </>
          )}
        </Pressable>
      )}
      {props.taken ? (
        <FxRow gap={MOBILE_V2_SPACING.md} wrap>
          <FxChip theme={t} tone="success" icon="check">{pod.registered}</FxChip>
          {props.location != null ? <FxChip theme={t} tone="info" icon="pin">{pod.geoTagged}</FxChip> : null}
        </FxRow>
      ) : null}
      {props.taken && props.camera === null ? (
        <FxButton theme={t} variant="ghost" full size="md" icon="camera" onPress={props.onOpenCamera}>
          {pod.takeAgain}
        </FxButton>
      ) : null}
      {props.captureError !== null ? <PodCaptureError theme={t} message={props.captureError} /> : null}
      <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: t.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
        {pod.photoHelp}
      </Text>
    </>
  );
}

function PodCameraCapturePanel(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly cameraRef: React.MutableRefObject<{ takePictureAsync?: (options?: Record<string, unknown>) => Promise<unknown> } | null>;
  readonly busy: boolean;
  readonly onCapture: () => Promise<void>;
  readonly onCancel: () => void;
}): React.ReactElement {
  const t = props.theme;
  return (
    <FxCard theme={t} padding={0} style={{ overflow: "hidden" }}>
      <View style={{ height: 260, backgroundColor: t.chrome }}>
        <CameraView
          ref={props.cameraRef as unknown as React.Ref<CameraView>}
          style={{ flex: 1 }}
        />
      </View>
      <View style={{ padding: 12 }}>
        <FxRow gap={MOBILE_V2_SPACING.md}>
          <FxButton
            theme={t}
            variant="primary"
            size="md"
            icon="camera"
            onPress={() => { void props.onCapture(); }}
            disabled={props.busy}
          >
            {props.busy ? props.strings.pod.registering : props.strings.pod.captureEvidence}
          </FxButton>
          <FxButton
            theme={t}
            variant="ghost"
            size="md"
            icon="x"
            onPress={props.onCancel}
            disabled={props.busy}
          >
            {props.strings.confirm.cancelButton}
          </FxButton>
          {props.busy ? <PodBusyIndicator theme={t} label={props.strings.pod.registering} /> : null}
        </FxRow>
      </View>
    </FxCard>
  );
}

/** Busy spinner with a translated name, so screen readers say what is running (WCAG 4.1.3). */
function PodBusyIndicator(props: { readonly theme: MobileV2Theme; readonly label: string }): React.ReactElement {
  return <ActivityIndicator color={props.theme.accent} accessibilityLabel={props.label} accessibilityState={{ busy: true }} />;
}

function PodCaptureError(props: {
  readonly theme: MobileV2Theme;
  readonly message: string;
}): React.ReactElement {
  return (
    <StatusText
      politeness="assertive"
      style={{
        color: props.theme.danger,
        fontSize: MOBILE_V2_TYPE_SIZES.body,
        fontFamily: MOBILE_V2_FONT_SANS,
        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
      }}
    >
      {props.message}
    </StatusText>
  );
}

/** PodSig — signature pad surface + recipient chip and clear action. */
function PodSigBody(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly customer: string;
  readonly captured: boolean;
  readonly busy: boolean;
  readonly captureError: string | null;
  readonly onCaptureSignatureArtifact: (input: {
    readonly strokes: ReadonlyArray<ReadonlyArray<MobileV2SignaturePoint>>;
    readonly width: number;
    readonly height: number;
  }) => Promise<void>;
}): React.ReactElement {
  const t = props.theme;
  const [strokes, setStrokes] = React.useState<ReadonlyArray<ReadonlyArray<MobileV2SignaturePoint>>>([]);
  const [savedStrokes, setSavedStrokes] = React.useState<typeof strokes | null>(null);
  const [activeStroke, setActiveStroke] = React.useState<ReadonlyArray<MobileV2SignaturePoint>>([]);
  const [layout, setLayout] = React.useState({ width: 320, height: 200 });
  const allStrokes = activeStroke.length > 0 ? [...strokes, activeStroke] : strokes;
  const signed = allStrokes.some((stroke) => stroke.length > 0);
  const appendPoint = React.useCallback((point: MobileV2SignaturePoint, start?: boolean): void => {
    if (start) {
      setActiveStroke([point]);
      return;
    }
    setActiveStroke((current) => [...current, point]);
  }, []);
  const responder = React.useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (event) => {
          appendPoint(
            {
              x: Number(event.nativeEvent.locationX ?? 0),
              y: Number(event.nativeEvent.locationY ?? 0),
            },
            true,
          );
        },
        onPanResponderMove: (event) => {
          appendPoint({
            x: Number(event.nativeEvent.locationX ?? 0),
            y: Number(event.nativeEvent.locationY ?? 0),
          });
        },
        onPanResponderRelease: () => {
          setActiveStroke((current) => {
            if (current.length > 0) setStrokes((prev) => [...prev, current]);
            return [];
          });
        },
        onPanResponderTerminate: () => {
          setActiveStroke((current) => {
            if (current.length > 0) setStrokes((prev) => [...prev, current]);
            return [];
          });
        },
      }),
    [appendPoint],
  );
  const clear = (): void => {
    setStrokes([]);
    setActiveStroke([]);
  };
  const onLayout = (event: LayoutChangeEvent): void => {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) setLayout({ width, height });
  };
  return (
    <View style={{ rowGap: MOBILE_V2_SPACING["2xl"] }}>
      <FxRow gap={MOBILE_V2_SPACING.lg} align="center">
        <Text style={{ flex: 1, color: t.ink, fontSize: 17, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
          {isolateFieldOpsValue(props.customer)}
        </Text>
        <FxButton theme={t} variant="ghost" size="sm" icon="undo" onPress={clear} disabled={props.busy}>
          {props.strings.pod.clear}
        </FxButton>
      </FxRow>
      <FxCard theme={t} padding={0} style={{ overflow: "hidden" }}>
        <View
          onLayout={onLayout}
          style={{
            height: 250,
            backgroundColor: PAPER.surface,
            alignItems: "center",
            justifyContent: "center",
          }}
          {...responder.panHandlers}
        >
          {signed ? (
            <Svg width="100%" height="100%" viewBox={`0 0 ${layout.width} ${layout.height}`}>
              {allStrokes.map((stroke, index) => {
                const [first, ...rest] = stroke;
                if (first === undefined) return null;
                const d = [
                  `M ${Math.round(first.x * 100) / 100} ${Math.round(first.y * 100) / 100}`,
                  ...rest.map((point) => `L ${Math.round(point.x * 100) / 100} ${Math.round(point.y * 100) / 100}`),
                ].join(" ");
                return (
                  <Path
                    key={`${index}-${stroke.length}`}
                    d={d}
                    fill="none"
                    stroke={PAPER.ink}
                    strokeWidth={3}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                );
              })}
            </Svg>
          ) : (
            <FxCol gap={6} style={{ alignItems: "center" }}>
              <FxIcon name="sig" size={32} color={PAPER.muted} />
              <Text
                style={{
                  fontSize: MOBILE_V2_TYPE_SIZES.body,
                  color: PAPER.muted,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  fontFamily: MOBILE_V2_FONT_SANS,
                }}
              >
                {props.strings.pod.signHere}
              </Text>
            </FxCol>
          )}
        </View>
      </FxCard>
      {props.captured ? (
        <FxRow>
          <FxChip theme={t} tone="success" icon="check">{props.strings.pod.signatureRegistered}</FxChip>
        </FxRow>
      ) : null}
      {signed && !(props.captured && savedStrokes === strokes) ? (
        <FxButton
          theme={t}
          variant="soft"
          full
          size="md"
          icon="check"
          disabled={props.busy}
          onPress={() => {
            void props.onCaptureSignatureArtifact({
              strokes: allStrokes,
              width: layout.width,
              height: layout.height,
            }).then(() => setSavedStrokes(strokes), () => undefined);
          }}
        >
          {props.busy ? props.strings.pod.registering : props.strings.pod.registerSignature}
        </FxButton>
      ) : null}
      {props.busy ? <PodBusyIndicator theme={t} label={props.strings.pod.registering} /> : null}
      {props.captureError !== null ? <PodCaptureError theme={t} message={props.captureError} /> : null}
    </View>
  );
}

/**
 * PodOtp — 4-digit OTP entry. A real TextInput lies over the digit boxes, so
 * focus lands on a visible, named field and a ring draws around the boxes.
 */
function PodOtpBody(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly code: string;
  readonly onChangeCode: (code: string) => void;
  /** Dials the customer, who holds the code. Absent when the stop has no phone. */
  readonly onCallCustomer?: () => void;
}): React.ReactElement {
  const t = props.theme;
  const [focused, setFocused] = React.useState(false);
  const code = props.code;
  const setCode = (next: string): void => {
    props.onChangeCode(next.replace(/\D/g, "").slice(0, 4));
  };
  return (
    <>
      <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong, color: t.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
        {props.strings.pod.otpPrompt}
      </Text>
      <View>
        {/* The boxes only mirror the input's value, so screen readers skip them. */}
        <View aria-hidden>
          {/* A code reads left to right in both locales. */}
          <View {...({ dir: "ltr" } as object)} style={{ flexDirection: "row", direction: "ltr", columnGap: MOBILE_V2_SPACING.xl }}>
            {[0, 1, 2, 3].map((i) => (
              <View
                key={i}
                style={{
                  flex: 1,
                  height: 72,
                  borderRadius: MOBILE_V2_RADII.button,
                  borderWidth: 2,
                  borderColor: code.length === i ? t.accent : t.borderStrong,
                  backgroundColor: t.surfaceAlt,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 28,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    fontFamily: MOBILE_V2_FONT_MONO,
                    color: t.ink,
                  }}
                >
                  {code[i] ?? ""}
                </Text>
              </View>
            ))}
          </View>
        </View>
        <TextInput
          value={code}
          onChangeText={setCode}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          accessibilityLabel={props.strings.podOtp.label}
          accessibilityHint={props.strings.podOtp.hint}
          keyboardType="number-pad"
          textContentType="oneTimeCode"
          autoComplete="sms-otp"
          maxLength={4}
          caretHidden
          // The keypad below types the code, so the phone's keyboard stays closed.
          showSoftInputOnFocus={false}
          // The input covers the boxes and paints nothing itself; the boxes show the digits.
          style={[StyleSheet.absoluteFill, { color: "transparent", backgroundColor: "transparent", borderWidth: 0 }]}
        />
        {focused ? (
          <View
            testID="pod-otp-focus-ring"
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, { borderRadius: 16, borderWidth: 2, borderColor: t.accent }]}
          />
        ) : null}
      </View>
      <FxRow gap={MOBILE_V2_SPACING.lg}>
        {props.onCallCustomer !== undefined ? (
          <FxButton theme={t} variant="soft" size="md" icon="phone" onPress={props.onCallCustomer} style={{ flex: 1 }}>
            {props.strings.pod.callCustomer}
          </FxButton>
        ) : null}
        <FxButton theme={t} variant="ghost" size="md" onPress={() => setCode("")} style={{ flex: 1 }}>
          {props.strings.pod.clear}
        </FxButton>
      </FxRow>
      <View {...({ dir: "ltr" } as object)} style={{ marginTop: "auto", direction: "ltr", flexDirection: "row", flexWrap: "wrap", gap: MOBILE_V2_SPACING.md }}>
        {["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"].map((key) =>
          key === "" ? <View key="gap" style={{ flexBasis: "30%", flexGrow: 1 }} /> : (
            <Pressable
              key={key}
              onPress={() => setCode(key === "del" ? code.slice(0, -1) : code + key)}
              accessibilityRole="button"
              accessibilityLabel={key === "del"
                ? props.strings.fxControls.deleteDigit
                : props.strings.fxControls.enterDigit.replace("{digit}", key)}
              style={{
                flexBasis: "30%",
                flexGrow: 1,
                minHeight: 56,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: MOBILE_V2_RADII.button,
                borderWidth: 1,
                borderColor: t.borderStrong,
                backgroundColor: t.surface,
              }}
            >
              {key === "del" ? <FxIcon name="backspace" size={22} color={t.ink} /> : (
                <NativeText style={{ color: t.ink, fontSize: 24, fontFamily: MOBILE_V2_FONT_MONO, fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium }}>
                  {key}
                </NativeText>
              )}
            </Pressable>
          ))}
      </View>
    </>
  );
}

/** The server requires a registered ID photo, so there is no "checked by eye" shortcut. */
function PodIdBody(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly customer: string;
  readonly captured: boolean;
  readonly captureError: string | null;
  readonly preview: string | undefined;
  readonly camera: React.ReactNode;
  readonly onOpenCamera: () => void;
}): React.ReactElement {
  const t = props.theme;
  const pod = props.strings.pod;
  const line = (width: number): React.ReactElement => (
    <View style={{ width, height: 6, borderRadius: 3, backgroundColor: PAPER.mutedSoft }} />
  );
  return (
    <>
      <FxCard theme={t}>
        <FxRow gap={MOBILE_V2_SPACING["2xl"]} align="center">
          <FxIconTile theme={t} icon="id" tone="accent" />
          <View style={{ flex: 1, minWidth: 0, rowGap: 2 }}>
            <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: t.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
              {pod.idMustMatch}
            </Text>
            <Text style={{ fontSize: 18, color: t.ink, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold, fontFamily: MOBILE_V2_FONT_SANS }}>
              {isolateFieldOpsValue(props.customer)}
            </Text>
          </View>
        </FxRow>
      </FxCard>
      {props.camera ?? (props.preview !== undefined ? (
        <Image
          source={{ uri: props.preview }}
          resizeMode="cover"
          style={{ height: 240, borderRadius: MOBILE_V2_RADII.card }}
        />
      ) : props.captured ? null : (
        <PodViewfinder theme={t} hint={pod.pointAtId}>
          <View style={{ width: 200, height: 116, borderRadius: 8, overflow: "hidden", backgroundColor: PAPER.surfaceAlt }}>
            <View style={{ height: 20, backgroundColor: PAPER.success }} />
            <View style={{ flexDirection: "row", columnGap: 14, padding: 14 }}>
              <View style={{ width: 50, height: 62, borderRadius: 4, alignItems: "center", justifyContent: "center", backgroundColor: PAPER.borderStrong }}>
                <FxIcon name="user" size={30} color={PAPER.muted} />
              </View>
              <View style={{ rowGap: 10, paddingTop: 6 }}>{line(96)}{line(72)}{line(86)}</View>
            </View>
          </View>
        </PodViewfinder>
      ))}
      {props.captured ? (
        <>
          <FxRow>
            <FxChip theme={t} tone="success" icon="check">{pod.idRegistered}</FxChip>
          </FxRow>
          {props.camera === null ? (
            <FxButton theme={t} variant="ghost" full size="md" icon="camera" onPress={props.onOpenCamera}>
              {pod.takeAgain}
            </FxButton>
          ) : null}
        </>
      ) : null}
      {props.captureError !== null ? <PodCaptureError theme={t} message={props.captureError} /> : null}
    </>
  );
}

/** The amount, a few likely notes, and the change. */
function PodCodBody(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly amount: number;
  readonly locale: string;
  readonly currency: string | null;
  readonly tendered: number;
  readonly onTenderedChange: (amount: number) => void;
}): React.ReactElement {
  const t = props.theme;
  const pod = props.strings.pod;
  const { amount, tendered } = props;
  const [draft, setDraft] = React.useState<string | null>(null);
  const change = tendered - amount;
  const presets = [...new Set([amount, ...[50, 100, 500].map((note) => Math.ceil(amount / note) * note)])]
    .filter((value) => value > 0)
    .slice(0, 3);
  const money = (n: number): string => props.currency === null
    ? formatMobileV2Amount(n, props.locale)
    : formatMobileV2CurrencyCompact(n, props.currency, { locale: props.locale });
  const amountStyle = {
    color: t.ink,
    fontFamily: MOBILE_V2_FONT_MONO,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
  } as const;
  const draftAmount = Number(draft ?? 0);
  return (
    <>
      <FxCard theme={t} style={{ borderColor: t.accent }}>
        <FxSectionHead theme={t} label={pod.amountDue} style={{ paddingTop: 0 }} />
        <Text style={{ ...amountStyle, fontSize: 38, letterSpacing: -1 }}>{money(amount)}</Text>
        {props.currency === null ? (
          <View style={{ marginTop: MOBILE_V2_SPACING.md, rowGap: 2 }}>
            <Text style={{ color: t.warning, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
              {props.strings.eor.cashUnassigned}
            </Text>
            <Text style={{ color: t.ink, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS }}>
              {pod.currencyRecovery}
            </Text>
          </View>
        ) : null}
      </FxCard>
      <FxCard theme={t}>
        <FxSectionHead theme={t} label={pod.tendered} style={{ paddingTop: 0 }} />
        <FxRow gap={MOBILE_V2_SPACING.lg} align="center">
          <Text style={{ ...amountStyle, flex: 1, fontSize: 28 }}>{money(tendered)}</Text>
          <FxButton theme={t} variant="ghost" size="sm" icon="edit" onPress={() => setDraft("0")}>
            {pod.editAmount}
          </FxButton>
        </FxRow>
        <FxRow gap={MOBILE_V2_SPACING.md} style={{ marginTop: MOBILE_V2_SPACING.lg }}>
          {presets.map((value) => {
            const on = tendered === value;
            return (
              <Pressable
                key={value}
                onPress={() => props.onTenderedChange(value)}
                accessibilityRole="button"
                accessibilityLabel={pod.tenderedA11y.replace("{amount}", () => money(value))}
                accessibilityState={{ selected: on }}
                style={{
                  flex: 1,
                  minHeight: MIN_TOUCH_TARGET_PX,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: MOBILE_V2_RADII.button,
                  borderWidth: 1,
                  borderColor: on ? t.accent : t.borderStrong,
                  backgroundColor: on ? t.accent : t.surfaceAlt,
                }}
              >
                <Text numberOfLines={1} style={{ ...amountStyle, fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong, color: on ? t.accentInk : t.ink }}>
                  {money(value)}
                </Text>
              </Pressable>
            );
          })}
        </FxRow>
      </FxCard>
      <FxCard theme={t}>
        <FxRow gap={MOBILE_V2_SPACING.lg} align="center">
          <Text style={{ flex: 1, fontSize: 16, color: t.ink, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
            {pod.changeToGive}
          </Text>
          <Text style={{ ...amountStyle, fontSize: 24, color: change > 0 ? t.success : t.ink }}>{money(change)}</Text>
        </FxRow>
      </FxCard>
      <MobileV2BottomSheet
        theme={t}
        visible={draft !== null}
        onClose={() => setDraft(null)}
        title={pod.amountTitle}
        subtitle={`${pod.amountDue}: ${isolateFieldOpsValue(money(amount))}`}
        primary={
          <FxButton
            theme={t}
            variant="primary"
            full
            size="lg"
            disabled={draftAmount < amount}
            onPress={() => {
              props.onTenderedChange(draftAmount);
              setDraft(null);
            }}
          >
            {draftAmount < amount ? pod.amountTooLow : pod.useAmount.replace("{amount}", () => isolateFieldOpsValue(money(draftAmount)))}
          </FxButton>
        }
      >
        <View style={{ paddingVertical: MOBILE_V2_SPACING["2xl"] }}>
          <FxNumberPad
            theme={t}
            value={draft ?? "0"}
            onChange={setDraft}
            suffix={props.currency === null ? "" : resolveMobileV2CurrencySymbol(props.currency)}
          />
        </View>
      </MobileV2BottomSheet>
    </>
  );
}
