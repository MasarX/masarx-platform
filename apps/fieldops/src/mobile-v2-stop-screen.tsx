// Mobile V2 Stop detail screen — single delivery / pickup stop view.
// Source: design bundle screens/flow-route.jsx ScrStopDetail. Renders
// hero (avatar + name + tracking) + ETA/distance/window stat strip +
// address card + parcel scan list + proof checklist + event timeline
// + sticky action footer.
//
// All variant text + behavior comes from the typed Stop input (see
// MobileV2StopDetail). No hardcoded customer / address / chip text in
// the renderer; it's a pure function of theme + stop.

import * as React from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text as NativeText, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import Svg, { Circle, Defs, G, Path, Pattern, Rect, Text as SvgText } from "react-native-svg";

import { EN_STRINGS, createFieldOpsTimeFormatter, getStrings, resolveDirectionForLocale, resolveLocaleCode, selectFieldOpsPluralForm, type FieldOpsStrings } from "./i18n";
import { formatMobileV2Amount, formatMobileV2ClockTimes, formatMobileV2CurrencyCompact, formatMobileV2Number, isolateFieldOpsValue } from "./mobile-v2-ops-helpers";
import type { MobileV2PodFailReason } from "./mobile-v2-pod-policy";
import type { MobileV2DamageSeverity } from "./mobile-v2-sheet-damage-hold";
import { localizeMobileV2ServerText, resolveMobileV2StopActivity } from "./mobile-v2-server-text";
import { StatusText } from "./mobile-status-announcement";
import { MobileV2ScanPolicyFeedback, type MobileV2ScanPolicyNotice } from "./mobile-v2-scan-policy-feedback";
import { FxIcon } from "./mobile-v2-icon";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import {
  FxAvatar,
  FxButton,
  FxCard,
  FxChip,
  FxCol,
  FxIconButton,
  FxListCard,
  FxListRow,
  FxRow,
  FxSectionHead,
  FxStickyAction,
} from "./mobile-v2-primitives";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_LETTER_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";
import {
  countMobileV2ResolvedScannedParcels,
  resolveMobileV2StopParcelDisplayState,
  resolveMobileV2StopParcelHoldReasonLabel,
  type MobileV2StopParcelDisplayState,
} from "./mobile-v2-stop-parcel-status";
import {
  formatMobileV2StopClosedAt,
  getMobileV2StopCloseoutStateLabel,
  isMobileV2StopClosedState,
  resolveMobileV2StopAllowedActions,
  resolveMobileV2StopCloseoutReasonLabel,
  resolveMobileV2StopCloseoutState,
  type MobileV2StopAllowedAction,
  type MobileV2StopCloseout,
  type MobileV2StopCloseoutState,
} from "./mobile-v2-tasks-types";
import type { MobileV2StopLocationReadback } from "./mobile-v2-route-map-location";
import type { MobileV2StopIncidentHistoryState } from "./mobile-v2-incident-evidence";
import { MobileV2StopIncidentHistorySection } from "./mobile-v2-stop-incident-history";

const Text = createFieldOpsText(NativeText);

export type MobileV2StopChipTone =
  | "neutral"
  | "accent"
  | "warning"
  | "danger"
  | "success"
  | "info";

export interface MobileV2StopHazardChip {
  readonly key?: string;
  readonly label: string;
  readonly tone: MobileV2StopChipTone;
  readonly icon?: "alert" | "shield" | "info" | "flame" | "wifi-off";
}

export interface MobileV2StopParcel {
  readonly id: string;
  readonly code: string;
  readonly status: "pending" | "scanned" | "missing" | "damaged";
  readonly state?: string;
  readonly reason_code?: string | null;
  readonly closed_at?: string | null;
  readonly hold_id?: string | null;
  readonly hold_status?: string | null;
  /**
   * Optional human-readable description / service-class line, e.g.
   * "Standard · ~1.2 kg". Renders as a muted sub-line beneath the parcel
   * code. Aligned to design canvas ScrStopDetail parcel rows.
   */
  readonly description?: string;
}

export interface MobileV2StopProofCheckpoint {
  readonly key: string;
  readonly label: string;
  readonly status: "pending" | "done";
}

export interface MobileV2StopTimelineEntry {
  readonly id: string;
  /** The event's decision point and outcome, and its instant. An older server sends none of them. */
  readonly key?: string;
  readonly outcome?: string;
  readonly at?: string;
  readonly label: string;
  readonly time: string; // formatted
  readonly tone?: MobileV2StopChipTone;
  readonly icon?: "phone" | "message" | "whatsapp" | "navigate" | "alert" | "check" | "scan";
}

export interface MobileV2StopPaymentCollection {
  readonly outcome: string | null;
  readonly method: string | null;
  readonly expectedAmount: number;
  readonly collectedAmount: number | null;
  readonly tenderedAmount: number | null;
  readonly changeDueAmount: number | null;
  readonly currency: string | null;
  readonly source: string;
  readonly shipmentActionId?: string | null;
}

export interface MobileV2StopDetail {
  readonly id: string;
  /** 1-based stop number in the route. Surfaces in the mini-map disk. */
  readonly seq?: number;
  /** Total stops in the stop's owning route run, when supplied by resolve_fieldops_stop_detail_v1. */
  readonly stopCount?: number;
  readonly customerInitials: string;
  readonly customerName: string;
  readonly customerPhone?: string;
  readonly trackingCode: string;
  readonly stopType: "delivery" | "pickup" | "rto";
  /** The resolver's raw `stop_kind`; `stopType` folds kinds without their own layout (such as `swap`) into `delivery`. */
  readonly stopKind?: string;
  readonly hazards: ReadonlyArray<MobileV2StopHazardChip>;
  readonly etaMinutes: number;
  readonly distanceKm: number;
  readonly window: string;
  readonly addressLines: ReadonlyArray<string>;
  readonly addressNote?: string;
  readonly parcels: ReadonlyArray<MobileV2StopParcel>;
  /**
   * Optional total-weight summary rendered in the Parcels section
   * header right side, e.g. "2× · 2.1 kg". Aligned to design canvas
   * ScrStopDetail. When omitted, the header renders count-only.
   */
  readonly parcelsTotalLabel?: string;
  readonly proofChecklist: ReadonlyArray<MobileV2StopProofCheckpoint>;
  readonly timeline: ReadonlyArray<MobileV2StopTimelineEntry>;
  readonly cod?: { readonly amount: number; readonly currency: string | null };
  readonly paymentCollection?: MobileV2StopPaymentCollection | null;
  readonly closeout?: MobileV2StopCloseout;
}

export interface MobileV2StopScreenProps {
  readonly theme: MobileV2Theme;
  readonly stop: MobileV2StopDetail;
  /** Display locale for stop text and accessibility labels; defaults to English. */
  readonly locale?: string;
  /** Organization time zone (`me.timezone`) for closing timestamps; UTC when null. */
  readonly timeZone?: string | null;
  /** Policy fail reasons so tenant-defined reason codes render with their configured labels. */
  readonly failReasons?: ReadonlyArray<MobileV2PodFailReason>;
  /** Policy damage-hold severities so tenant-configured severity and hold reason codes render with their policy labels. */
  readonly damageSeverities?: ReadonlyArray<MobileV2DamageSeverity>;
  readonly locationReadback?: MobileV2StopLocationReadback | null;
  readonly terminalState?: "done" | "failed" | "partial" | null;
  readonly intentReadback?: {
    readonly status: string;
    readonly eventType: string | null;
    readonly eventCount: number;
  } | null;
  readonly onCall?: () => void;
  readonly onWhatsApp?: () => void;
  readonly onNavigate?: () => void;
  readonly onCopyAddress?: () => void;
  readonly onShareAddress?: () => void;
  readonly onScanParcel?: () => void;
  readonly scanPolicyNotice?: MobileV2ScanPolicyNotice;
  /** Tap a parcel to select it for parcel actions such as Damage hold; the caller passes it back as `selectedParcelId`. Parcel status renders only from the stop read-back. */
  readonly onParcelPress?: (parcelId: string) => void;
  /** Persisted id of the parcel the driver tapped; its row renders as selected and parcel actions such as Damage hold act on it. */
  readonly selectedParcelId?: string | null;
  /** Open the damaged-parcel hold sheet for this stop. */
  readonly onDamageHold?: () => void;
  /** Open the delivery reschedule sheet for this stop. */
  readonly onReschedule?: () => void;
  /** Ask dispatch to move this stop to another driver; omit when the person may not ask. */
  readonly onReassign?: () => void;
  /** Open the stop-scoped incident report sheet for this stop (#991). */
  readonly onReportIncident?: () => void;
  /** Actor-scoped stop incident history and confirmation state (#991). */
  readonly stopIncidentHistory?: MobileV2StopIncidentHistoryState | null;
  /** Refresh server confirmation for saved stop incident reports (#991). */
  readonly onRefreshStopIncidents?: () => void;
  /** Record that a failed/returned stop was received back at the hub. */
  readonly onMarkReturnReceived?: () => void;
  /** Localized reasons for allowed actions that are briefly unavailable (rendered focusable with aria-disabled + aria-describedby). */
  readonly unavailableActions?: Readonly<Partial<Record<MobileV2StopAllowedAction, string>>>;
  /** Tap a proof checklist item to open proof capture. Done state renders only from the stop read-back. */
  readonly onProofPress?: (key: string) => void;
  readonly onPodSubmit?: () => void;
  readonly onFail?: () => void;
}

function chipToneToTokens(theme: MobileV2Theme, tone: MobileV2StopChipTone): {
  readonly bg: string;
  readonly fg: string;
  readonly border: string;
} {
  switch (tone) {
    case "accent":
      return { bg: theme.accentSoft, fg: theme.accent, border: theme.accent };
    case "warning":
      return { bg: theme.warningSoft, fg: theme.warning, border: theme.warning };
    case "danger":
      return { bg: theme.dangerSoft, fg: theme.danger, border: theme.danger };
    case "success":
      return { bg: theme.successSoft, fg: theme.success, border: theme.success };
    case "info":
      return { bg: theme.infoSoft, fg: theme.info, border: theme.info };
    case "neutral":
    default:
      return { bg: theme.surfaceAlt, fg: theme.inkSoft, border: theme.border };
  }
}

/**
 * Proof-type glyph for a "Required proof" checklist row. Mirrors the
 * design ScrStopDetail proof config (`flow-route.jsx:402`):
 * `photo→camera, sig→sig, otp→shield, id→id, cod→cash`. `scan` is the
 * impl's parcel-scan checkpoint (design `proofReq` never includes it).
 * Any unknown key degrades to a neutral `shield` glyph so the row still
 * renders a sensible icon disk.
 */
function resolveProofIcon(key: string): MobileV2IconName {
  switch (key) {
    case "photo":
      return "camera";
    case "sig":
      return "sig";
    case "otp":
      return "shield";
    case "id":
      return "id";
    case "cod":
      return "cash";
    case "scan":
      return "scan";
    default:
      return "shield";
  }
}

function formatPaymentMethod(value: string | null, strings: FieldOpsStrings = EN_STRINGS): string {
  if (!value) return strings.stop.paymentMethodPending;
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function resolveCloseoutPresentation(
  state: MobileV2StopCloseoutState,
  strings: FieldOpsStrings,
): {
  readonly label: string;
  readonly icon: MobileV2IconName;
  readonly tone: MobileV2StopChipTone;
  readonly footerVariant: "outline-accent" | "outline-danger" | "soft";
} {
  const label = getMobileV2StopCloseoutStateLabel(state, strings);
  switch (state) {
    case "delivered":
      return { label, icon: "check", tone: "success", footerVariant: "outline-accent" };
    case "failed":
      return { label, icon: "alert", tone: "danger", footerVariant: "outline-danger" };
    case "partial":
    case "held":
      return { label, icon: "alert", tone: "warning", footerVariant: "outline-danger" };
    case "returned":
      return { label, icon: "package", tone: "info", footerVariant: "outline-accent" };
    case "cancelled":
      return { label, icon: "x", tone: "danger", footerVariant: "outline-danger" };
    case "skipped":
    case "unknown":
    case "open":
    default:
      return { label, icon: "alert", tone: "neutral", footerVariant: "soft" };
  }
}

const PARCEL_DISPLAY_STYLES: Readonly<
  Record<Exclude<MobileV2StopParcelDisplayState, "pending">, {
    readonly tone: MobileV2StopChipTone;
    readonly icon: MobileV2IconName;
    readonly doneStyle: boolean;
  }>
> = Object.freeze({
  scanned: { tone: "success", icon: "check", doneStyle: true },
  delivered: { tone: "success", icon: "check", doneStyle: true },
  failed: { tone: "danger", icon: "alert", doneStyle: false },
  missing: { tone: "danger", icon: "alert", doneStyle: false },
  damaged: { tone: "warning", icon: "alert", doneStyle: false },
  held: { tone: "warning", icon: "alert", doneStyle: false },
  returned: { tone: "info", icon: "package", doneStyle: false },
  skipped: { tone: "neutral", icon: "package", doneStyle: false },
  cancelled: { tone: "danger", icon: "x", doneStyle: false },
});

function resolveParcelDisplayMeta(
  state: MobileV2StopParcelDisplayState,
  isClosed: boolean,
  strings: FieldOpsStrings,
): {
  readonly label: string;
  readonly chipText: string;
  readonly tone: MobileV2StopChipTone;
  readonly icon: MobileV2IconName;
  readonly doneStyle: boolean;
} {
  if (state === "pending") {
    return {
      label: strings.stop.parcelStatus.pending,
      chipText: isClosed ? strings.stop.parcelStatus.pending : strings.stop.scanToVerify,
      tone: isClosed ? "neutral" : "info",
      icon: "package",
      doneStyle: false,
    };
  }
  const label =
    state === "scanned" || state === "missing" || state === "damaged"
      ? strings.stop.parcelStatus[state]
      : strings.stop.parcelState[state];
  return { label, chipText: label, ...PARCEL_DISPLAY_STYLES[state] };
}

/**
 * App-bar title and subtitle of the stop tab (#1758, #2065), from the catalog.
 * Numbers follow the display locale.
 * Prefers the stop envelope's own `stopCount` when available and never lets
 * the displayed total drop below the active stop's 1-based sequence (or 0).
 */
export function formatMobileV2StopHeader(
  stop: Pick<MobileV2StopDetail, "seq" | "stopCount" | "etaMinutes">,
  totalStops: number,
  locale?: string,
): { readonly title: string; readonly sub: string } {
  const header = getStrings(resolveLocaleCode(locale)).header;
  const n = (value: number): string => formatMobileV2Number(value, locale);
  const eta = stop.etaMinutes > 0 ? header.arrivesIn.replace("{minutes}", () => n(stop.etaMinutes)) : header.arrivingNow;
  const seq =
    typeof stop.seq === "number" && Number.isFinite(stop.seq) && stop.seq > 0
      ? Math.floor(stop.seq)
      : 1;
  const resolvedTotal =
    typeof stop.stopCount === "number" && Number.isFinite(stop.stopCount) && stop.stopCount > 0
      ? Math.floor(stop.stopCount)
      : Number.isFinite(totalStops) && totalStops > 0
        ? Math.floor(totalStops)
        : 0;
  const safeTotal = Math.max(resolvedTotal, seq);
  return {
    title: header.stopTitle.replace("{seq}", () => n(seq)).replace("{total}", () => n(safeTotal)),
    sub: eta,
  };
}

const PARCELS_TOTAL_LABEL_PATTERN = /^\s*(\d+)\s*[x×](?:\s*[·•]\s*(\d+(?:\.\d+)?)\s*kg)?\s*$/i;

/**
 * Format a stop's parcel summary label (`"1x"`, `"2× · 2.1 kg"`) through
 * `formatMobileV2Number` for the full display locale (`ar-SA` -> Arabic-Indic
 * digits, `ar-AE` / `en` -> Latin digits) and localized weight unit (`kg` / `كغ`).
 * Isolates the count+multiplier token in RTL so `×` stays attached to its count
 * without bidirectional flipping (#2065).
 */
export function formatMobileV2StopParcelsTotalLabel(
  rawLabel: string,
  locale?: string,
): string {
  const trimmed = rawLabel.trim();
  const match = PARCELS_TOTAL_LABEL_PATTERN.exec(trimmed);
  if (match === null) return trimmed;
  const count = Number(match[1]);
  if (!Number.isFinite(count)) return trimmed;
  const localeCode = resolveLocaleCode(locale);
  const displayLocale = locale ?? localeCode;
  const countToken = `${formatMobileV2Number(count, displayLocale)}×`;
  const formattedCount = localeCode === "ar" ? isolateFieldOpsValue(countToken) : countToken;
  const weightRaw = match[2];
  if (weightRaw === undefined) return formattedCount;
  const weight = Number(weightRaw);
  if (!Number.isFinite(weight)) return formattedCount;
  const decimalIdx = weightRaw.indexOf(".");
  const fractionDigits = decimalIdx === -1 ? 0 : weightRaw.length - decimalIdx - 1;
  const formattedWeight = formatMobileV2Number(weight, displayLocale, {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  });
  const unit = getStrings(localeCode).routeStopDetail.kg;
  // A comma, because the middle dot reads as the Arabic-Indic zero beside digits.
  return `${formattedCount}${localeCode === "ar" ? "،" : ","} ${formattedWeight} ${unit}`;
}

// resolve_fieldops_stop_detail_v1 sends hazard chips as fixed English labels with no key (#1758).
// shortcut: matches the resolver's labels; read a hazard key instead once the resolver sends one.
const HAZARD_LABEL_KEYS: Readonly<Record<string, "otpRequired" | "fragile" | "hazmat">> = {
  "OTP required": "otpRequired",
  Fragile: "fragile",
  Hazmat: "hazmat",
};

function formatStopCod(stop: MobileV2StopDetail, locale?: string): string | null {
  return stop.cod && stop.cod.currency !== null
    ? formatMobileV2CurrencyCompact(stop.cod.amount, stop.cod.currency, { locale })
    : null;
}

function formatStopHazardLabel(hazard: MobileV2StopHazardChip, stop: MobileV2StopDetail, strings: FieldOpsStrings, locale?: string): string {
  const cod = formatStopCod(stop, locale);
  if (hazard.key === "cod" || hazard.label.startsWith("Collect ")) {
    return cod !== null ? strings.stop.hazard.collect.replace("{amount}", () => cod) : strings.stop.codCollection;
  }
  const key = Object.hasOwn(HAZARD_LABEL_KEYS, hazard.label) ? HAZARD_LABEL_KEYS[hazard.label] : undefined;
  return key === undefined ? hazard.label : strings.stop.hazard[key];
}

// Proof rows are named by their key. An unknown key keeps the resolver's label: it is still a required step.
function formatStopProofLabel(item: MobileV2StopProofCheckpoint, stop: MobileV2StopDetail, strings: FieldOpsStrings, locale?: string): string {
  const labels = strings.stop.proofItem;
  if (item.key === "cod") {
    const cod = formatStopCod(stop, locale);
    return cod === null ? strings.stop.codCollection : labels.cod.replace("{amount}", () => cod);
  }
  return item.key === "scan" || item.key === "photo" || item.key === "sig" || item.key === "otp" ? labels[item.key] : item.label;
}

/**
 * Stylized mini-map for the address card header: a street grid, the route line
 * and the stop number. It is a drawing, not a map of the real address.
 */
function StopAddressMiniMap({
  theme,
  stopSeq,
  locale,
}: {
  readonly theme: MobileV2Theme;
  readonly stopSeq: number;
  readonly locale?: string;
}): React.ReactElement {
  const stroke = theme.border;
  return (
    <Svg viewBox="0 0 380 200" preserveAspectRatio="xMidYMid slice" width="100%" height="100%">
      <Defs>
        <Pattern id="gridmini" width="32" height="32" patternUnits="userSpaceOnUse">
          <Path d="M32 0H0V32" fill="none" stroke={stroke} strokeWidth={0.5} opacity={0.5} />
        </Pattern>
      </Defs>
      <Rect width={380} height={200} fill="url(#gridmini)" />
      <Path d="M0 70 Q 120 60 380 130" stroke={stroke} strokeWidth={12} fill="none" opacity={0.7} />
      <Path d="M0 70 Q 120 60 380 130" stroke={theme.surface} strokeWidth={8} fill="none" />
      <Path d="M40 0 Q 80 100 200 160 Q 300 200 380 180" stroke={stroke} strokeWidth={9} fill="none" opacity={0.6} />
      <Path d="M40 0 Q 80 100 200 160 Q 300 200 380 180" stroke={theme.surface} strokeWidth={5} fill="none" />
      {/* Dark casing keeps the yellow line readable on the light map too. */}
      <Path d="M20 200 Q 170 180 262 72" stroke={theme.chrome} strokeWidth={9} fill="none" strokeLinecap="round" />
      <Path d="M20 200 Q 170 180 262 72" stroke={theme.mapRoute} strokeWidth={5} fill="none" strokeLinecap="round" />
      <G>
        <Circle cx={262} cy={72} r={19} fill={theme.mapRoute} stroke={theme.chrome} strokeWidth={3} />
        <SvgText
          x={262}
          y={77}
          textAnchor="middle"
          fontSize={14}
          fontWeight="700"
          fill={theme.chrome}
          fontFamily={MOBILE_V2_FONT_MONO}
        >
          {formatMobileV2Number(stopSeq, locale)}
        </SvgText>
      </G>
    </Svg>
  );
}

function StopStat({
  theme,
  label,
  value,
  icon,
  tone = "ink",
}: {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly value: string;
  readonly icon: MobileV2IconName;
  readonly tone?: "ink" | "warning" | "success";
}): React.ReactElement {
  return (
    <View
      style={{
        flex: 1,
        minWidth: 0,
        backgroundColor: theme.surface,
        borderColor: theme.borderStrong,
        borderWidth: 1,
        borderRadius: MOBILE_V2_RADII.button,
        paddingVertical: MOBILE_V2_SPACING["2xl"],
        paddingHorizontal: MOBILE_V2_SPACING.xl,
        rowGap: MOBILE_V2_SPACING.md,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", columnGap: MOBILE_V2_SPACING.md }}>
        <FxIcon name={icon} size={14} color={theme.muted} />
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 1,
            fontSize: MOBILE_V2_TYPE_SIZES.label,
            color: theme.muted,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
            letterSpacing: 0.6,
            textTransform: "uppercase",
            fontFamily: MOBILE_V2_FONT_MONO,
          }}
        >
          {label}
        </Text>
      </View>
      <Text
        style={{
          fontSize: MOBILE_V2_TYPE_SIZES.metricInline,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
          fontFamily: MOBILE_V2_FONT_MONO,
          color: theme[tone],
        }}
      >
        {value}
      </Text>
    </View>
  );
}

export function MobileV2StopScreen(props: MobileV2StopScreenProps): React.ReactElement {
  const { theme, stop, onProofPress, onParcelPress } = props;
  const localeCode = resolveLocaleCode(props.locale);
  const displayLocale = props.locale ?? localeCode;
  const writingDirection = resolveDirectionForLocale(localeCode);
  const strings = getStrings(localeCode);
  const locationReadback = props.locationReadback ?? null;
  const closeoutState = resolveMobileV2StopCloseoutState(stop.closeout, props.terminalState ?? null);
  const isClosed = isMobileV2StopClosedState(closeoutState);
  const allowedActions = resolveMobileV2StopAllowedActions(stop.closeout, props.terminalState ?? null);
  const canFlagDamageHold = allowedActions.has("flag_damage_hold") && props.onDamageHold !== undefined;
  const canReschedule = allowedActions.has("reschedule_stop") && props.onReschedule !== undefined;
  const canMarkReturnReceived = allowedActions.has("mark_return_received") && props.onMarkReturnReceived !== undefined;
  const canSelectParcel = !isClosed || (canFlagDamageHold && props.onParcelPress !== undefined);
  const scanDisabled = isClosed || props.scanPolicyNotice !== undefined;
  const backendCustomerPhone =
    typeof stop.customerPhone === "string" && stop.customerPhone.trim().length > 0
      ? stop.customerPhone.trim()
      : null;
  const sansSemibold = {
    fontFamily: MOBILE_V2_FONT_SANS,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
  } as const;
  const monoBold = {
    fontFamily: MOBILE_V2_FONT_MONO,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
  } as const;

  const timeline = resolveMobileV2StopActivity(
    stop.timeline,
    displayLocale,
    createFieldOpsTimeFormatter(displayLocale, props.timeZone ?? null),
  );
  const podDoneCount = stop.proofChecklist.filter((c) => c.status === "done").length;
  const capturedProof = stop.proofChecklist.filter((c) => c.status === "done");
  const parcelDoneCount = countMobileV2ResolvedScannedParcels(stop.parcels, stop.proofChecklist);
  const paymentCollection = stop.paymentCollection ?? null;
  const paymentCurrency = paymentCollection?.currency ? ` ${paymentCollection.currency}` : "";
  const formatCashAmount = (amount: number) => formatMobileV2Amount(amount, displayLocale);
  const closeoutPresentation = isClosed ? resolveCloseoutPresentation(closeoutState, strings) : null;
  const closeoutReasonLabel = isClosed && closeoutState !== "unknown"
    ? resolveMobileV2StopCloseoutReasonLabel(
        stop.closeout?.reason_code,
        strings,
        props.failReasons,
        props.damageSeverities,
      )
    : null;
  const closedAtFormatted = isClosed
    ? formatMobileV2StopClosedAt(stop.closeout?.closed_at, displayLocale, props.timeZone ?? null)
    : null;
  const closedAtLine = closedAtFormatted !== null
    ? strings.stop.closedAt.replace("{time}", () => closedAtFormatted)
    : null;
  const closeoutStatusLine = closeoutPresentation === null
    ? ""
    : closeoutReasonLabel !== null
      ? strings.stop.closeoutReason.replace("{reason}", () => closeoutReasonLabel)
      : strings.stop.closeoutRecorded.replace("{state}", () => closeoutPresentation.label);
  const closeoutAnnouncement = closeoutPresentation === null
    ? ""
    : [closeoutPresentation.label, closeoutReasonLabel, closedAtLine]
        .filter((part): part is string => part !== null && part.length > 0)
        .join(" · ");
  const intentReadback = props.intentReadback ?? null;
  const actionStatus: Readonly<Record<string, string>> = strings.stop.actionStatus;
  const actionLoggedText =
    intentReadback === null
      ? ""
      : selectFieldOpsPluralForm(strings.stop, "actionLogged", localeCode, intentReadback.eventCount)
          // An unknown server status shows the review label, never the raw value.
          .replace("{status}", () => (Object.hasOwn(actionStatus, intentReadback.status) ? actionStatus[intentReadback.status] : strings.stop.actionStatus.readback_mismatch))
          .replace("{count}", () => formatMobileV2Number(intentReadback.eventCount, props.locale));
  const resolveParcelMeta = (parcel: MobileV2StopParcel) =>
    resolveParcelDisplayMeta(
      resolveMobileV2StopParcelDisplayState(parcel, stop.proofChecklist, stop.parcels, closeoutState),
      isClosed,
      strings,
    );
  const renderProofRow = (c: MobileV2StopProofCheckpoint, readOnly: boolean): React.ReactElement => {
    const done = c.status === "done";
    const proofIcon = done ? "check" : resolveProofIcon(c.key);
    const proofLabel = formatStopProofLabel(c, stop, strings, props.locale);
    const proofA11y = `${proofLabel}, ${done ? strings.home.counter_done : strings.home.counter_pending}`;
    const row = {
      theme,
      icon: proofIcon,
      tone: done ? ("success" as const) : ("neutral" as const),
      title: proofLabel,
      right: (
        <FxChip theme={theme} tone={done ? "success" : "neutral"} dense>
          {done ? strings.stop.proofCaptured : strings.stop.proofRequired}
        </FxChip>
      ),
    };
    if (readOnly) {
      return (
        <View key={c.key} accessibilityLabel={proofA11y}>
          <FxListRow {...row} />
        </View>
      );
    }
    if (typeof Platform !== "undefined" && Platform?.OS === "web") {
      return (
        <View key={c.key} style={{ position: "relative" }}>
          <View pointerEvents="none">
            <FxListRow {...row} />
          </View>
          <Pressable
            onPress={() => onProofPress?.(c.key)}
            accessibilityRole="button"
            accessibilityLabel={proofA11y}
            style={StyleSheet.absoluteFillObject}
          />
        </View>
      );
    }
    return (
      <FxListRow
        key={c.key}
        {...row}
        accessibilityLabel={proofA11y}
        onPress={() => onProofPress?.(c.key)}
      />
    );
  };
  const codAmount = isClosed ? null : formatStopCod(stop, props.locale);
  // The amount has its own line below, so its chip would only repeat it.
  const hazards = codAmount === null
    ? stop.hazards
    : stop.hazards.filter((h) => h.key !== "cod" && !h.label.startsWith("Collect "));
  const secondaryActions = [
    canFlagDamageHold ? (
      <FxListRow
        key="damage"
        theme={theme}
        icon="package"
        tone="danger"
        title={strings.stop.reportDamagedParcel}
        chevron
        accessibilityLabel={strings.stop.reportDamagedParcel}
        onPress={props.onDamageHold}
        unavailableReason={
          props.unavailableActions?.flag_damage_hold
          ?? (stop.parcels.length === 0 ? strings.stop.noParcelToHold : undefined)
        }
        testID="mobile-v2-stop-action-flag-damage-hold"
      />
    ) : null,
    canReschedule ? (
      <FxListRow
        key="reschedule"
        theme={theme}
        icon="calendar"
        title={strings.stop.rescheduleDelivery}
        chevron
        accessibilityLabel={strings.stop.rescheduleDelivery}
        onPress={props.onReschedule}
        unavailableReason={props.unavailableActions?.reschedule_stop}
        testID="mobile-v2-stop-action-reschedule"
      />
    ) : null,
    canMarkReturnReceived ? (
      <FxListRow
        key="return"
        theme={theme}
        icon="package"
        title={strings.stop.markReturnReceived}
        chevron
        accessibilityLabel={strings.stop.markReturnReceived}
        onPress={props.onMarkReturnReceived}
        unavailableReason={props.unavailableActions?.mark_return_received}
        testID="mobile-v2-stop-action-mark-return"
      />
    ) : null,
    !isClosed && props.onReassign !== undefined ? (
      <FxListRow
        key="reassign"
        theme={theme}
        icon="user"
        title={strings.stop.requestReassign}
        chevron
        accessibilityLabel={strings.stop.requestReassign}
        onPress={props.onReassign}
        testID="mobile-v2-stop-action-reassign"
      />
    ) : null,
    !isClosed && props.onReportIncident !== undefined ? (
      <FxListRow
        key="incident"
        theme={theme}
        icon="alert"
        tone="danger"
        title={strings.stop.reportIncident}
        chevron
        accessibilityLabel={strings.stop.reportIncident}
        disabled={props.stopIncidentHistory?.canReport === false}
        onPress={props.stopIncidentHistory?.canReport === false ? () => undefined : props.onReportIncident}
        testID="mobile-v2-stop-action-incident"
      />
    ) : null,
  ].filter((row) => row !== null);

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
          rowGap: MOBILE_V2_SPACING.xl,
          paddingBottom: 120,
        }}
      >
        <FxCard theme={theme} accent>
          <FxCol gap={MOBILE_V2_SPACING["2xl"]}>
            <FxRow gap={MOBILE_V2_SPACING.xl} align="center">
              <FxAvatar theme={theme} name={stop.customerName} tone="accent" size={48} style={{ borderRadius: MOBILE_V2_RADII.button }} />
              <View style={{ flex: 1, minWidth: 0, rowGap: MOBILE_V2_SPACING.xs }}>
                <Text style={{ ...sansSemibold, color: theme.ink, fontSize: 17 }}>{stop.customerName}</Text>
                {backendCustomerPhone !== null ? (
                  <Text style={{ fontFamily: MOBILE_V2_FONT_MONO, color: theme.muted, fontSize: MOBILE_V2_TYPE_SIZES.body }}>
                    {backendCustomerPhone}
                  </Text>
                ) : null}
              </View>
              {backendCustomerPhone !== null ? (
                <FxRow gap={MOBILE_V2_SPACING.xl}>
                  <FxIconButton
                    icon="phone"
                    iconSize={20}
                    slot={48}
                    tile={{ backgroundColor: theme.successSoft, borderRadius: MOBILE_V2_RADII.button }}
                    color={theme.success}
                    accessibilityLabel={strings.detail.call}
                    onPress={props.onCall}
                  />
                  <FxIconButton
                    icon="whatsapp"
                    iconSize={20}
                    slot={48}
                    tile={{ backgroundColor: theme.infoSoft, borderRadius: MOBILE_V2_RADII.button }}
                    color={theme.info}
                    accessibilityLabel={strings.stop.whatsapp}
                    onPress={props.onWhatsApp}
                  />
                </FxRow>
              ) : null}
            </FxRow>

            {codAmount !== null || hazards.length > 0 ? (
              <FxRow gap={MOBILE_V2_SPACING.lg} align="center" justify="space-between" wrap>
                {codAmount !== null ? (
                  <View style={{ rowGap: MOBILE_V2_SPACING.xs }}>
                    <Text
                      style={{
                        color: theme.accent,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        fontSize: MOBILE_V2_TYPE_SIZES.label,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
                        letterSpacing: 0.6,
                        textTransform: "uppercase",
                      }}
                    >
                      {strings.stop.collectCash}
                    </Text>
                    <Text
                      style={{
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        fontSize: 22,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      }}
                    >
                      {codAmount}
                    </Text>
                  </View>
                ) : null}
                <FxRow gap={MOBILE_V2_SPACING.md} wrap>
                  {hazards.map((h) => (
                    <FxChip key={h.key ?? h.label} theme={theme} tone={h.tone} icon={h.icon}>
                      {formatStopHazardLabel(h, stop, strings, props.locale)}
                    </FxChip>
                  ))}
                </FxRow>
              </FxRow>
            ) : null}
          </FxCol>
        </FxCard>

        {props.intentReadback ? (
          <FxCard theme={theme}>
            <StatusText
              politeness="polite"
              style={{
                ...sansSemibold,
                color: props.intentReadback.status === "synced" ? theme.success : theme.warning,
                fontSize: MOBILE_V2_TYPE_SIZES.body,
              }}
            >
              {actionLoggedText}
            </StatusText>
          </FxCard>
        ) : null}

        <FxRow gap={MOBILE_V2_SPACING.lg} align="stretch">
          <StopStat
            theme={theme}
            label={strings.stop.eta}
            value={stop.etaMinutes > 0 ? strings.stop.etaMinutes.replace("{n}", () => formatMobileV2Number(stop.etaMinutes, props.locale)) : strings.stop.etaNow}
            icon="clock"
            tone={stop.etaMinutes > 0 && stop.window < "12:00" ? "warning" : "ink"}
          />
          <StopStat
            theme={theme}
            label={strings.stop.distance}
            value={strings.stop.distanceKm.replace("{km}", () => formatMobileV2Number(stop.distanceKm, props.locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }))}
            icon="route"
          />
          <StopStat
            theme={theme}
            label={strings.stop.window}
            value={formatMobileV2ClockTimes(stop.window, props.locale).trim() || "—"}
            icon="calendar"
          />
        </FxRow>

        <FxCard theme={theme} padding={0} style={{ overflow: "hidden" } as never}>
          <View
            style={{
              height: 104,
              backgroundColor: theme.mapBg,
              borderTopLeftRadius: MOBILE_V2_RADII.card,
              borderTopRightRadius: MOBILE_V2_RADII.card,
              overflow: "hidden",
              position: "relative",
            }}
          >
            <StopAddressMiniMap theme={theme} stopSeq={stop.seq ?? 1} locale={props.locale} />
          </View>
          <FxCol
            gap={MOBILE_V2_SPACING.lg}
            style={{
              paddingTop: MOBILE_V2_SPACING.xl,
              paddingHorizontal: MOBILE_V2_SPACING["3xl"],
              paddingBottom: MOBILE_V2_SPACING["3xl"],
            }}
          >
            <View>
              {stop.addressLines.map((line, idx) => (
                <Text
                  key={idx}
                  style={{
                    color: idx === 0 ? theme.ink : theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontSize: idx === 0 ? 15 : MOBILE_V2_TYPE_SIZES.body,
                    fontWeight: idx === 0 ? MOBILE_V2_TYPE_WEIGHTS.semibold : MOBILE_V2_TYPE_WEIGHTS.medium,
                  }}
                >
                  {line}
                </Text>
              ))}
              {stop.addressNote !== undefined ? (
                <Text
                  style={{
                    marginTop: MOBILE_V2_SPACING.sm,
                    color: theme.warning,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontSize: MOBILE_V2_TYPE_SIZES.body,
                  }}
                >
                  {stop.addressNote}
                </Text>
              ) : null}
              {locationReadback !== null ? (
                <View
                  style={{
                    marginTop: MOBILE_V2_SPACING.md,
                    paddingVertical: MOBILE_V2_SPACING.lg,
                    paddingHorizontal: MOBILE_V2_SPACING.xl,
                    backgroundColor: theme.infoSoft,
                    borderColor: theme.info,
                    borderWidth: 1,
                    borderRadius: 8,
                    rowGap: MOBILE_V2_SPACING.sm,
                  }}
                  accessibilityLabel={strings.stop.locationDetails}
                >
                  <FxRow gap={MOBILE_V2_SPACING.md} align="center">
                    <FxIcon name="pin" size={12} color={theme.info} />
                    <Text
                      style={{
                        color: theme.info,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        fontSize: 11,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        letterSpacing: 0.6,
                        textTransform: "uppercase",
                      }}
                    >
                      {strings.stop.verifiedLocation}
                    </Text>
                  </FxRow>
                  {locationReadback.shortAddress !== null ? (
                    <Text
                      style={{
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      }}
                    >
                      {locationReadback.shortAddress}
                    </Text>
                  ) : null}
                  {locationReadback.coordinateLine !== null ? (
                    <Text
                      style={{
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      }}
                    >
                      {locationReadback.coordinateLine}
                    </Text>
                  ) : null}
                  {locationReadback.geocodeLine !== null ? (
                    <Text
                      style={{
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      }}
                    >
                      {locationReadback.geocodeLine}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
            <FxRow gap={MOBILE_V2_SPACING.lg}>
              {([
                ["soft", "navigate", strings.detail.navigate, props.onNavigate],
                ["ghost", "copy", strings.stop.copy, props.onCopyAddress],
                ["ghost", "share", strings.stop.share, props.onShareAddress],
              ] as const).map(([variant, icon, label, onPress]) => (
                <FxButton key={icon} theme={theme} variant={variant} icon={icon} size="sm" onPress={onPress} style={{ flex: 1, paddingHorizontal: MOBILE_V2_SPACING.sm }}>
                  {label}
                </FxButton>
              ))}
            </FxRow>
          </FxCol>
        </FxCard>

        <FxCol gap={MOBILE_V2_SPACING.lg}>
          <FxSectionHead
            theme={theme}
            label={strings.stop.parcels}
            right={
              <FxRow gap={MOBILE_V2_SPACING.lg} align="center">
                <Text
                  testID="mobile-v2-stop-parcels-total"
                  style={{
                    fontFamily: MOBILE_V2_FONT_MONO,
                    color: theme.muted,
                    fontSize: 11,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  }}
                >
                  {stop.parcelsTotalLabel !== undefined && stop.parcelsTotalLabel.trim().length > 0
                    ? formatMobileV2StopParcelsTotalLabel(stop.parcelsTotalLabel, displayLocale)
                    : isClosed
                      ? formatMobileV2Number(stop.parcels.length, displayLocale)
                      : `${formatMobileV2Number(parcelDoneCount, displayLocale)}/${formatMobileV2Number(stop.parcels.length, displayLocale)}`}
                </Text>
                {!isClosed ? (
                  <Pressable
                    onPress={scanDisabled ? undefined : props.onScanParcel}
                    accessibilityRole="button"
                    accessibilityLabel={strings.detail.scanParcel}
                    accessibilityState={{ disabled: scanDisabled }}
                    testID="mobile-v2-stop-scan-parcel"
                    disabled={scanDisabled}
                    // #2177: a full 44x44 box with the glyph centred.
                    style={{
                      minWidth: MIN_TOUCH_TARGET_PX,
                      minHeight: MIN_TOUCH_TARGET_PX,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FxIcon name="scan" size={18} color={scanDisabled ? theme.muted : theme.accent} />
                  </Pressable>
                ) : null}
              </FxRow>
            }
          />
          {!isClosed && props.scanPolicyNotice !== undefined ? (
            <MobileV2ScanPolicyFeedback theme={theme} locale={props.locale} notice={props.scanPolicyNotice} />
          ) : null}
          <FxListCard theme={theme}>
            {stop.parcels.map((p) => {
              const parcelMeta = resolveParcelMeta(p);
              const holdReasonLabel = resolveMobileV2StopParcelHoldReasonLabel(
                p,
                strings,
                props.damageSeverities,
              );
              const parcelA11y = holdReasonLabel !== null
                ? strings.stop.parcelA11yWithReason
                    .replace("{code}", () => isolateFieldOpsValue(p.code, resolveLocaleCode(props.locale)))
                    .replace("{status}", () => parcelMeta.label)
                    .replace("{reason}", () => holdReasonLabel)
                : strings.stop.parcelA11y
                    .replace("{code}", () => isolateFieldOpsValue(p.code, resolveLocaleCode(props.locale)))
                    .replace("{status}", () => parcelMeta.label);
              const selected = canSelectParcel && p.id === props.selectedParcelId;
              const row = {
                theme,
                icon: parcelMeta.icon,
                tone: parcelMeta.doneStyle
                  ? ("success" as const)
                  : parcelMeta.tone === "danger" || parcelMeta.tone === "warning"
                    ? parcelMeta.tone
                    : ("neutral" as const),
                title: p.code,
                titleMono: true,
                sub: p.description === undefined ? undefined : localizeMobileV2ServerText(p.description, displayLocale),
                right: (
                  <FxChip theme={theme} tone={parcelMeta.tone} dense>
                    {parcelMeta.chipText}
                  </FxChip>
                ),
                children: holdReasonLabel !== null ? (
                  <Text
                    testID={`mobile-v2-stop-parcel-hold-reason-${p.id}`}
                    style={{
                      fontFamily: MOBILE_V2_FONT_SANS,
                      color: theme.warning,
                      fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      writingDirection,
                    }}
                  >
                    {strings.stop.parcelHoldReason.replace("{reason}", () => holdReasonLabel)}
                  </Text>
                ) : undefined,
              };
              if (!canSelectParcel) {
                return (
                  <View key={p.id} accessibilityLabel={parcelA11y}>
                    <FxListRow {...row} />
                  </View>
                );
              }
              if (typeof Platform !== "undefined" && Platform?.OS === "web") {
                return (
                  <View key={p.id} style={{ position: "relative" }}>
                    <View pointerEvents="none">
                      <FxListRow {...row} selected={selected} />
                    </View>
                    <Pressable
                      onPress={() => onParcelPress?.(p.id)}
                      accessibilityRole="button"
                      accessibilityLabel={parcelA11y}
                      style={StyleSheet.absoluteFillObject}
                    />
                  </View>
                );
              }
              return (
                <FxListRow
                  key={p.id}
                  {...row}
                  selected={selected}
                  accessibilityLabel={parcelA11y}
                  onPress={() => onParcelPress?.(p.id)}
                />
              );
            })}
          </FxListCard>
          {secondaryActions.length > 0 ? <FxListCard theme={theme}>{secondaryActions}</FxListCard> : null}
        </FxCol>

        {paymentCollection !== null ? (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            <FxSectionHead theme={theme} label={strings.stop.codCollection} />
            <FxCard theme={theme} padding={14}>
              <FxCol gap={MOBILE_V2_SPACING.md}>
                <FxRow justify="space-between" align="flex-start" gap={MOBILE_V2_SPACING.lg}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        ...sansSemibold,
                        color: theme.ink,
                        fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
                      }}
                    >
                      {paymentCollection.outcome === "collected"
                        ? strings.stop.collectionConfirmed
                        : strings.stop.collectionPending}
                    </Text>
                    <Text
                      style={{
                        color: theme.muted,
                        fontSize: MOBILE_V2_TYPE_SIZES.caption,
                        fontFamily: MOBILE_V2_FONT_SANS,
                      }}
                    >
                      {formatPaymentMethod(paymentCollection.method, strings)} · {paymentCollection.source}
                      {paymentCollection.currency === null ? ` · ${strings.eor.cashUnassigned}` : null}
                    </Text>
                  </View>
                  <FxChip
                    theme={theme}
                    tone={paymentCollection.outcome === "collected" ? "success" : "warning"}
                    dense
                  >
                    {paymentCollection.outcome === "collected" ? strings.stop.codStatus.collected : strings.stop.codStatus.pending}
                  </FxChip>
                </FxRow>
                {paymentCollection.currency === null ? (
                  <Text style={{ color: theme.ink, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS }}>
                    {strings.stop.collectionCurrencyRecovery}
                  </Text>
                ) : null}
                <FxRow gap={MOBILE_V2_SPACING.md} align="stretch">
                  <StopStat
                    theme={theme}
                    label={strings.stop.expected}
                    value={`${formatCashAmount(paymentCollection.expectedAmount)}${paymentCurrency}`}
                    icon="cash"
                  />
                  <StopStat
                    theme={theme}
                    label={strings.stop.collected}
                    value={`${formatCashAmount(paymentCollection.collectedAmount ?? 0)}${paymentCurrency}`}
                    icon="check"
                    tone={paymentCollection.outcome === "collected" ? "success" : "warning"}
                  />
                </FxRow>
                {paymentCollection.tenderedAmount !== null || paymentCollection.changeDueAmount !== null ? (
                  <Text
                    style={{
                      color: theme.muted,
                      fontSize: MOBILE_V2_TYPE_SIZES.caption,
                      fontFamily: MOBILE_V2_FONT_SANS,
                    }}
                  >
                    {strings.stop.tendered
                      .replace("{amount}", () => formatCashAmount(paymentCollection.tenderedAmount ?? paymentCollection.collectedAmount ?? 0))
                      .replace("{currency}", () => paymentCollection.currency ?? "").trim()}
                    {" · "}
                    {strings.stop.change
                      .replace("{amount}", () => formatCashAmount(paymentCollection.changeDueAmount ?? 0))
                      .replace("{currency}", () => paymentCollection.currency ?? "").trim()}
                  </Text>
                ) : null}
              </FxCol>
            </FxCard>
          </FxCol>
        ) : null}

        {/* Closed-stop outcome panel replaces the open-work Required proof checklist. */}
        {closeoutPresentation !== null ? (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            <FxSectionHead theme={theme} label={strings.stop.outcomeHeading} />
            <FxCard theme={theme} padding={14} testID="mobile-v2-stop-closeout-panel">
              <FxCol gap={MOBILE_V2_SPACING.md}>
                <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.lg} wrap>
                  <FxChip
                    theme={theme}
                    tone={closeoutPresentation.tone}
                    icon={closeoutPresentation.icon}
                  >
                    {closeoutPresentation.label}
                  </FxChip>
                  {closedAtLine !== null ? (
                    <Text
                      testID="mobile-v2-stop-closeout-time"
                      style={{
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_MONO,
                        fontSize: MOBILE_V2_TYPE_SIZES.caption,
                        writingDirection,
                      }}
                    >
                      {closedAtLine}
                    </Text>
                  ) : null}
                </FxRow>
                <StatusText
                  politeness="polite"
                  announcement={closeoutAnnouncement}
                  testID="mobile-v2-stop-closeout-status"
                  style={{
                    ...sansSemibold,
                    color: theme.ink,
                    fontSize: MOBILE_V2_TYPE_SIZES.body,
                    writingDirection,
                  }}
                >
                  {closeoutStatusLine}
                </StatusText>
              </FxCol>
            </FxCard>
            {capturedProof.length > 0 ? (
              <FxCol gap={MOBILE_V2_SPACING.md}>
                <FxSectionHead theme={theme} label={strings.stop.capturedProof} />
                <FxListCard theme={theme}>{capturedProof.map((c) => renderProofRow(c, true))}</FxListCard>
              </FxCol>
            ) : null}
          </FxCol>
        ) : (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            <FxSectionHead
              theme={theme}
              label={strings.stop.requiredProof}
              right={
                <Text
                  style={{
                    fontFamily: MOBILE_V2_FONT_MONO,
                    color: theme.muted,
                    fontSize: 11,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  }}
                >
                  {`${formatMobileV2Number(podDoneCount, props.locale)}/${formatMobileV2Number(stop.proofChecklist.length, props.locale)}`}
                </Text>
              }
            />
            <FxListCard theme={theme}>{stop.proofChecklist.map((c) => renderProofRow(c, false))}</FxListCard>
          </FxCol>
        )}

        {/* Stop incident history (#991) */}
        {props.stopIncidentHistory !== null && props.stopIncidentHistory !== undefined ? (
          <MobileV2StopIncidentHistorySection
            theme={theme}
            locale={props.locale}
            history={props.stopIncidentHistory}
            onRefresh={props.onRefreshStopIncidents}
          />
        ) : null}

        {/* Timeline */}
        {timeline.length > 0 ? (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            <FxSectionHead theme={theme} label={strings.stop.activity} />
            <View
              style={{
                backgroundColor: theme.surface,
                borderColor: theme.borderStrong,
                borderWidth: 1,
                borderRadius: MOBILE_V2_RADII.card,
                padding: MOBILE_V2_SPACING["2xl"],
                rowGap: MOBILE_V2_SPACING["2xl"],
              }}
            >
              {timeline.map((t, idx) => {
                const tokens = chipToneToTokens(theme, t.tone ?? "neutral");
                return (
                  <FxRow key={t.id} gap={MOBILE_V2_SPACING.xl} align="center">
                    <View
                      style={{
                        width: 26,
                        height: 26,
                        borderRadius: 999,
                        backgroundColor: tokens.bg,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {t.icon !== undefined ? (
                        <FxIcon name={t.icon} size={14} color={tokens.fg} />
                      ) : (
                        <Text
                          style={{
                            color: tokens.fg,
                            fontFamily: MOBILE_V2_FONT_MONO,
                            fontSize: 11,
                            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                          }}
                        >
                          {formatMobileV2Number(idx + 1, props.locale, { minimumIntegerDigits: 2 })}
                        </Text>
                      )}
                    </View>
                    <Text style={{ ...sansSemibold, color: theme.ink, fontSize: MOBILE_V2_TYPE_SIZES.body, flex: 1 }}>
                      {t.label}
                    </Text>
                    <Text
                      style={{
                        fontFamily: MOBILE_V2_FONT_MONO,
                        color: theme.muted,
                        fontSize: MOBILE_V2_TYPE_SIZES.chip,
                      }}
                    >
                      {t.time}
                    </Text>
                  </FxRow>
                );
              })}
            </View>
          </FxCol>
        ) : null}
      </ScrollView>

      <FxStickyAction theme={theme}>
        {closeoutPresentation !== null ? (
          <FxButton
            theme={theme}
            variant={closeoutPresentation.footerVariant}
            icon={closeoutPresentation.icon}
            size="md"
            disabled
            full
          >
            {closeoutPresentation.label}
          </FxButton>
        ) : (
          <FxRow gap={MOBILE_V2_SPACING.lg}>
          <FxButton theme={theme} variant="ghost" size="lg" onPress={props.onFail} style={{ flexGrow: 1, flexBasis: 140 }}>
            {strings.stop.cantDeliver}
          </FxButton>
          <FxButton
            theme={theme}
            variant="primary"
            iconRight="arrow-right"
            size="lg"
            onPress={props.onPodSubmit}
            style={{ flexGrow: 2, flexBasis: 180 }}
          >
            {podDoneCount > 0
              ? strings.stop.resumeDelivery
                  .replace("{done}", () => formatMobileV2Number(podDoneCount, props.locale))
                  .replace("{total}", () => formatMobileV2Number(stop.proofChecklist.length, props.locale))
              : strings.stop.startDelivery}
          </FxButton>
          </FxRow>
        )}
      </FxStickyAction>
    </View>
  );
}
