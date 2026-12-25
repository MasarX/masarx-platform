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
import { Pressable, ScrollView, StyleSheet, Text as NativeText, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import Svg, { Circle, Defs, G, Path, Pattern, Rect, Text as SvgText } from "react-native-svg";

import { EN_STRINGS, createFieldOpsTimeFormatter, getStrings, resolveDirectionForLocale, resolveLocaleCode, selectFieldOpsPluralForm, type FieldOpsStrings } from "./i18n";
import { formatMobileV2Amount, formatMobileV2CurrencyCompact, formatMobileV2Number, isolateFieldOpsValue } from "./mobile-v2-ops-helpers";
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
 * Numbers follow the display locale; the window is the resolver's clock text.
 * Prefers the stop envelope's own `stopCount` when available and never lets
 * the displayed total drop below the active stop's 1-based sequence (or 0).
 */
export function formatMobileV2StopHeader(
  stop: Pick<MobileV2StopDetail, "seq" | "stopCount" | "window" | "etaMinutes">,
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
    sub: header.stopSub.replace("{window}", () => stop.window).replace("{eta}", () => eta),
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
  return `${formattedCount} · ${formattedWeight} ${unit}`;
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
 * Stylized mini-map for the address card header. Pixel-faithful port of
 * the design canvas `FxMap mini` SVG (see _kit.jsx): grid background +
 * two thick road strokes + a dashed route line ending in a labelled
 * stop disk. Pure render — no real geocoding, no per-tenant branching.
 * The label number comes from props so the visible stop sequence stays
 * synced with whatever stop is shown above.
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
      <Path
        d="M260 30 Q 200 90 190 150"
        stroke={theme.mapRoute}
        strokeWidth={3.5}
        fill="none"
        strokeDasharray="6 4"
        strokeLinecap="round"
      />
      <Circle cx={260} cy={30} r={20} fill={theme.accent} opacity={0.18} />
      <Circle cx={260} cy={30} r={6} fill={theme.accent} />
      <G>
        <Circle cx={190} cy={150} r={12} fill={theme.surface} stroke={theme.mapRoute} strokeWidth={2.5} />
        <SvgText
          x={190}
          y={155}
          textAnchor="middle"
          fontSize={11}
          fontWeight="700"
          fill={theme.ink}
          fontFamily={MOBILE_V2_FONT_MONO}
        >
          {formatMobileV2Number(stopSeq, locale)}
        </SvgText>
      </G>
    </Svg>
  );
}

/**
 * ETA / Distance / Window stat tile — local port of the design SSOT
 * `FxStat` (flow-route.jsx lines 461-473, used by ScrStopDetail's
 * summary strip). The design renders each metric as its own bordered
 * surface (radius 12, `10px 12px` padding) with an 18px tinted icon
 * box (10px glyph) + 9px caps label on a row above a 16px bold mono
 * value. Earlier impl wrapped `FxMetric` (label + 22px value, no icon)
 * in an `FxCard`, which produced a different layout and a ~22px
 * horizontal drift on every label. Kept local to this screen file per
 * scope — not promoted to the shared kit.
 */
type StopStatTone = "accent" | "warning" | "info" | "success" | "muted";

function StopStat({
  theme,
  label,
  value,
  icon,
  tone = "muted",
}: {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly value: string;
  readonly icon: "clock" | "route" | "calendar";
  readonly tone?: StopStatTone;
}): React.ReactElement {
  const toneMap: Record<StopStatTone, { readonly fg: string; readonly bg: string }> = {
    accent: { fg: theme.accent, bg: theme.accentSoft },
    warning: { fg: theme.warning, bg: theme.warningSoft },
    info: { fg: theme.info, bg: theme.infoSoft },
    success: { fg: theme.success, bg: theme.successSoft },
    muted: { fg: theme.muted, bg: theme.surfaceAlt },
  };
  const t = toneMap[tone];
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: theme.surface,
        borderColor: theme.border,
        borderWidth: 1,
        // design FxStat uses borderRadius:12 (== RADII.button), not the
        // 14px card radius.
        borderRadius: MOBILE_V2_RADII.button,
        // design FxStat padding:'10px 12px' → xl vertical, 2xl horizontal.
        paddingVertical: MOBILE_V2_SPACING.xl,
        paddingHorizontal: MOBILE_V2_SPACING["2xl"],
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          columnGap: MOBILE_V2_SPACING.md,
          // design FxStat icon-row marginBottom:4.
          marginBottom: MOBILE_V2_SPACING.sm,
        }}
      >
        <View
          style={{
            width: 18,
            height: 18,
            borderRadius: 6,
            backgroundColor: t.bg,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <FxIcon name={icon} size={10} color={t.fg} />
        </View>
        <Text
          style={{
            fontSize: 11,
            color: theme.muted,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
            letterSpacing: 0.5,
            textTransform: "uppercase",
            fontFamily: MOBILE_V2_FONT_SANS,
          }}
        >
          {label}
        </Text>
      </View>
      <Text
        style={{
          fontSize: MOBILE_V2_TYPE_SIZES.metricInline,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
          fontFamily: MOBILE_V2_FONT_MONO,
          color: t.fg,
        }}
      >
        {value}
      </Text>
    </View>
  );
}

export function MobileV2StopScreen(props: MobileV2StopScreenProps): React.ReactElement {
  const { theme, stop } = props;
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
    const rowStyle = {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      columnGap: MOBILE_V2_SPACING.xl,
    };
    const rowContent = (
      <>
        <View
          style={{
            width: 32,
            height: 32,
            borderRadius: 9,
            backgroundColor: done ? theme.successSoft : theme.accentSoft,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <FxIcon name={proofIcon} size={16} color={done ? theme.success : theme.accent} />
        </View>
        <Text
          style={{
            ...sansSemibold,
            color: done ? theme.muted : theme.ink,
            fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
            flex: 1,
            textDecorationLine: done ? "line-through" : "none",
          }}
        >
          {proofLabel}
        </Text>
        <FxChip theme={theme} tone={done ? "success" : "neutral"} dense>
          {done ? strings.stop.proofCaptured : strings.stop.proofRequired}
        </FxChip>
      </>
    );
    return (
      <FxCard theme={theme} padding={12} key={c.key}>
        {readOnly ? (
          <View accessibilityLabel={proofA11y} style={rowStyle}>
            {rowContent}
          </View>
        ) : (
          <Pressable
            onPress={props.onProofPress !== undefined ? () => props.onProofPress!(c.key) : undefined}
            accessibilityRole="button"
            accessibilityLabel={proofA11y}
            style={rowStyle}
          >
            {rowContent}
          </Pressable>
        )}
      </FxCard>
    );
  };
  const renderGatedAction = (input: {
    readonly key: MobileV2StopAllowedAction;
    readonly variant: "outline-danger" | "outline-accent";
    readonly icon: MobileV2IconName;
    readonly label: string;
    readonly onPress: () => void;
    readonly unavailableReason?: string;
    readonly testID: string;
  }): React.ReactElement => {
    const reason = input.unavailableReason?.trim();
    const isUnavailable = reason !== undefined && reason.length > 0;
    const reasonId = isUnavailable ? `mobile-v2-stop-action-reason-${stop.id}-${input.key}` : undefined;
    return (
      <FxCol gap={MOBILE_V2_SPACING.sm}>
        <FxButton
          theme={theme}
          variant={input.variant}
          icon={input.icon}
          size="md"
          full
          ariaDisabled={isUnavailable}
          describedById={reasonId}
          accessibilityHint={isUnavailable ? reason : undefined}
          onPress={isUnavailable ? undefined : input.onPress}
          accessibilityLabel={input.label}
          testID={input.testID}
        >
          {input.label}
        </FxButton>
        {isUnavailable ? (
          <Text
            nativeID={reasonId}
            testID={`${input.testID}-reason`}
            style={{
              color: theme.muted,
              fontFamily: MOBILE_V2_FONT_SANS,
              fontSize: MOBILE_V2_TYPE_SIZES.caption,
              writingDirection,
            }}
          >
            {reason}
          </Text>
        ) : null}
      </FxCol>
    );
  };

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <ScrollView
        contentContainerStyle={{
          padding: MOBILE_V2_SPACING["4xl"],
          rowGap: MOBILE_V2_SPACING.xl,
          paddingBottom: 120,
        }}
      >
        {/* Hero — design canvas ScrStopDetail uses:
             - Avatar (48px) + center column with `STOP X · STP-XXX`
               chip-row in 9px caps above the customer name (17px),
               plus phone in 12px mono below.
             - Right column = two stacked 38x38 soft-tinted square
               buttons (phone in successSoft / whatsapp in infoSoft).
             Earlier impl used 52px avatar + horizontal pill buttons
             which read as a different visual hierarchy. */}
        <FxCard theme={theme} accent>
          <FxCol gap={MOBILE_V2_SPACING["2xl"]}>
            <FxRow gap={MOBILE_V2_SPACING.xl} align="flex-start">
              <FxAvatar theme={theme} name={stop.customerName} tone="accent" size={48} />
              <View style={{ flex: 1 }}>
                {stop.seq !== undefined ? (
                  <FxRow gap={MOBILE_V2_SPACING.md} align="center">
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.accent,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                        letterSpacing: 0.6,
                        textTransform: "uppercase",
                        fontFamily: MOBILE_V2_FONT_SANS,
                      }}
                    >
                      {strings.stop.stopSeq.replace("{seq}", formatMobileV2Number(stop.seq, props.locale))}
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.muted,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                      }}
                    >
                      ·
                    </Text>
                    <Text
                      style={{
                        fontSize: 11,
                        color: theme.muted,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        fontFamily: MOBILE_V2_FONT_MONO,
                      }}
                    >
                      {stop.id}
                    </Text>
                  </FxRow>
                ) : null}
                <Text
                  style={{
                    ...sansSemibold,
                    color: theme.ink,
                    fontSize: 17,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    lineHeight: 20,
                    marginTop: stop.seq !== undefined ? 2 : 0,
                  }}
                >
                  {stop.customerName}
                </Text>
                {backendCustomerPhone !== null ? (
                  <Text
                    style={{
                      fontFamily: MOBILE_V2_FONT_MONO,
                      color: theme.muted,
                      fontSize: 12,
                      marginTop: 2,
                    }}
                  >
                    {backendCustomerPhone}
                  </Text>
                ) : null}
              </View>
              {backendCustomerPhone !== null ? (
                <View style={{ flexDirection: "column", rowGap: MOBILE_V2_SPACING.sm, alignItems: "flex-end" }}>
                  {/* #2177: the 38px tiles sit in 44x44 tap boxes. */}
                  <FxIconButton
                    icon="phone"
                    iconSize={16}
                    slot={38}
                    tile={{ backgroundColor: theme.successSoft, borderRadius: 11 }}
                    color={theme.success}
                    accessibilityLabel={strings.detail.call}
                    onPress={props.onCall}
                  />
                  <FxIconButton
                    icon="whatsapp"
                    iconSize={16}
                    slot={38}
                    tile={{ backgroundColor: theme.infoSoft, borderRadius: 11 }}
                    color={theme.info}
                    accessibilityLabel={strings.stop.whatsapp}
                    onPress={props.onWhatsApp}
                  />
                </View>
              ) : null}
            </FxRow>

            {stop.hazards.length > 0 ? (
              <FxRow gap={MOBILE_V2_SPACING.md} wrap>
                {stop.hazards.map((h) => {
                  const tokens = chipToneToTokens(theme, h.tone);
                  return (
                    <View
                      key={h.key ?? h.label}
                      style={{
                        backgroundColor: tokens.bg,
                        borderColor: tokens.border,
                        borderWidth: 1,
                        borderRadius: 999,
                        paddingHorizontal: MOBILE_V2_SPACING.lg,
                        paddingVertical: MOBILE_V2_SPACING.xs,
                        flexDirection: "row",
                        alignItems: "center",
                        columnGap: MOBILE_V2_SPACING.sm,
                      }}
                    >
                      {h.icon !== undefined ? <FxIcon name={h.icon} size={12} color={tokens.fg} /> : null}
                      <Text
                        style={{
                          color: tokens.fg,
                          fontFamily: MOBILE_V2_FONT_SANS,
                          fontSize: MOBILE_V2_TYPE_SIZES.chip,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                          letterSpacing: MOBILE_V2_TYPE_LETTER_SPACING.chip,
                        }}
                      >
                        {formatStopHazardLabel(h, stop, strings, props.locale)}
                      </Text>
                    </View>
                  );
                })}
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

        {/* Stat strip — 3 discrete stat tiles per design SSOT
            ScrStopDetail (flow-route.jsx lines 360-364): each metric
            is its own bordered surface built by `FxStat` (icon box +
            caps label + 16px mono value), not an `FxMetric` inside an
            `FxCard`. COD intentionally not rendered here; it surfaces
            above in the hazard ribbon so the driver
            sees a single canonical COD affordance. Tone mirrors the
            design: ETA = warning when running late into the morning
            window (etaMin>0 && window<'12:00') else accent; Distance
            and Window stay muted. ETA value: "0 min" reads as "now".
            Distance value is a single "<n> km" string (design renders
            the unit inline, not as a split run). */}
        <FxRow gap={MOBILE_V2_SPACING.lg}>
          <StopStat
            theme={theme}
            label={strings.stop.eta}
            value={stop.etaMinutes > 0 ? strings.stop.etaMinutes.replace("{n}", () => formatMobileV2Number(stop.etaMinutes, props.locale)) : strings.stop.etaNow}
            icon="clock"
            tone={stop.etaMinutes > 0 && stop.window < "12:00" ? "warning" : "accent"}
          />
          <StopStat
            theme={theme}
            label={strings.stop.distance}
            value={strings.stop.distanceKm.replace("{km}", () => formatMobileV2Number(stop.distanceKm, props.locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }))}
            icon="route"
            tone="muted"
          />
          <StopStat theme={theme} label={strings.stop.window} value={stop.window} icon="calendar" tone="muted" />
        </FxRow>

        {/* Address card — design canvas ScrStopDetail puts a 120px
            stylized mini-map at the top with a route line ending at the
            current stop disk, fading into the card surface via a
            bottom-aligned gradient. Address + buttons render below
            inside padding. We render the full card with padding={0} and
            handle inner padding manually so the map is full-bleed
            inside the rounded card edge. */}
        <FxCard theme={theme} padding={0} style={{ overflow: "hidden" } as never}>
          <View
            style={{
              height: 120,
              backgroundColor: theme.mapBg,
              borderTopLeftRadius: MOBILE_V2_RADII.card,
              borderTopRightRadius: MOBILE_V2_RADII.card,
              overflow: "hidden",
              position: "relative",
            }}
          >
            <StopAddressMiniMap theme={theme} stopSeq={stop.seq ?? 1} locale={props.locale} />
            {/* Gradient overlay: in RN web this needs an explicit gradient
                layer; for now we fake the fade with a faded surface band
                at the bottom 30px so the address text reads cleanly. */}
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: 0,
                height: 40,
                backgroundColor: theme.surface,
                opacity: 0.45,
              }}
            />
          </View>
          <FxCol
            gap={MOBILE_V2_SPACING.lg}
            style={{
              paddingTop: MOBILE_V2_SPACING.xl,
              paddingHorizontal: MOBILE_V2_SPACING["3xl"],
              paddingBottom: MOBILE_V2_SPACING["3xl"],
            }}
          >
            {/* U-r: design ScrStopDetail (flow-route.jsx:373) renders the
                address as plain text in the card — no leading pin icon. */}
            <View>
              {stop.addressLines.map((line, idx) => (
                <Text
                  key={idx}
                  style={{
                    color: idx === 0 ? theme.ink : theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontSize: MOBILE_V2_TYPE_SIZES.body,
                    fontWeight: idx === 0 ? MOBILE_V2_TYPE_WEIGHTS.semibold : MOBILE_V2_TYPE_WEIGHTS.medium,
                  }}
                >
                  {line}
                </Text>
              ))}
              {/* Address note — design ScrStopDetail (flow-route.jsx:374)
                  renders this inside a boxed note: surfaceAlt fill,
                  borderRadius 8, 8px/10px padding, leading `info` icon. */}
              {stop.addressNote !== undefined ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    columnGap: MOBILE_V2_SPACING.md,
                    marginTop: MOBILE_V2_SPACING.md,
                    paddingVertical: MOBILE_V2_SPACING.lg,
                    paddingHorizontal: MOBILE_V2_SPACING.xl,
                    backgroundColor: theme.surfaceAlt,
                    borderRadius: 8,
                  }}
                >
                  <FxIcon name="info" size={12} color={theme.muted} />
                  <Text
                    style={{
                      flex: 1,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      fontSize: MOBILE_V2_TYPE_SIZES.caption,
                    }}
                  >
                    {stop.addressNote}
                  </Text>
                </View>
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
            {/* Address action row — design SSOT `flow-route.jsx` ScrStopDetail
                lines 376-378 renders all three as `variant="ghost"` size="sm".
                Earlier impl had Navigate filled yellow (primary) which drifted
                the visual hierarchy: the design intentionally keeps these
                three as equal-emphasis ghost affordances and reserves the
                primary CTA for the bottom "Start delivery" button. */}
            <FxRow gap={MOBILE_V2_SPACING.md}>
              <FxButton theme={theme} variant="ghost" icon="navigate" size="sm" onPress={props.onNavigate}>
                {strings.detail.navigate}
              </FxButton>
              <FxButton theme={theme} variant="ghost" icon="copy" size="sm" onPress={props.onCopyAddress}>
                {strings.stop.copy}
              </FxButton>
              <FxButton theme={theme} variant="ghost" icon="share" size="sm" onPress={props.onShareAddress}>
                {strings.stop.share}
              </FxButton>
            </FxRow>
          </FxCol>
        </FxCard>

        {/* Parcels — section header right side prefers a total-weight
            label per design canvas ScrStopDetail ("2× · 2.1 kg") when
            provided by the caller; falls back to the legacy
            "done/total" counter otherwise. Pending parcels show the
            design canvas "scan to verify" affordance instead of a raw
            status word so the row reads as a call-to-action. */}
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
          <FxCol gap={MOBILE_V2_SPACING.md}>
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
              const rowStyle = {
                backgroundColor: theme.surface,
                borderColor: selected ? theme.accent : theme.border,
                // A thicker edge marks the selected parcel without relying on colour alone.
                borderWidth: selected ? 2 : 1,
                borderRadius: MOBILE_V2_RADII.tile,
                paddingVertical: MOBILE_V2_SPACING.xl,
                paddingHorizontal: MOBILE_V2_SPACING["2xl"],
                flexDirection: "row" as const,
                alignItems: "center" as const,
                columnGap: MOBILE_V2_SPACING.xl,
              };
              const iconTokens = parcelMeta.doneStyle
                ? { bg: theme.successSoft, fg: theme.success }
                : parcelMeta.tone === "danger"
                  ? { bg: theme.dangerSoft, fg: theme.danger }
                  : parcelMeta.tone === "warning"
                    ? { bg: theme.warningSoft, fg: theme.warning }
                    : { bg: theme.surfaceAlt, fg: theme.muted };
              const rowContent = (
                <>
                  {/* Parcel-row leading element — design ScrStopDetail
                      (flow-route.jsx:388) uses a 28×28 surfaceAlt rounded
                      tile holding a `package` glyph, not a status dot. */}
                  <View
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 7,
                      backgroundColor: iconTokens.bg,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FxIcon name={parcelMeta.icon} size={14} color={iconTokens.fg} />
                  </View>
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text style={{ ...monoBold, color: theme.ink, fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong }}>
                      {p.code}
                    </Text>
                    {p.description !== undefined ? (
                      <Text
                        style={{
                          fontFamily: MOBILE_V2_FONT_SANS,
                          color: theme.muted,
                          fontSize: 11,
                        }}
                      >
                        {localizeMobileV2ServerText(p.description, displayLocale)}
                      </Text>
                    ) : null}
                    {holdReasonLabel !== null ? (
                      <Text
                        testID={`mobile-v2-stop-parcel-hold-reason-${p.id}`}
                        style={{
                          fontFamily: MOBILE_V2_FONT_SANS,
                          color: theme.warning,
                          fontSize: 11,
                          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                          writingDirection,
                        }}
                      >
                        {strings.stop.parcelHoldReason.replace("{reason}", () => holdReasonLabel)}
                      </Text>
                    ) : null}
                  </FxCol>
                  <FxChip theme={theme} tone={parcelMeta.tone} dense>
                    {parcelMeta.chipText}
                  </FxChip>
                </>
              );
              if (!canSelectParcel) {
                return (
                  <View key={p.id} accessibilityLabel={parcelA11y} style={rowStyle}>
                    {rowContent}
                  </View>
                );
              }
              return (
                <Pressable
                  key={p.id}
                  onPress={props.onParcelPress !== undefined ? () => props.onParcelPress!(p.id) : undefined}
                  accessibilityRole="button"
                  accessibilityLabel={parcelA11y}
                  accessibilityState={{ disabled: false, selected }}
                  style={rowStyle}
                >
                  {rowContent}
                </Pressable>
              );
            })}
          </FxCol>
          {canFlagDamageHold
            ? renderGatedAction({
                key: "flag_damage_hold",
                variant: "outline-danger",
                icon: "alert",
                label: strings.stop.reportDamagedParcel,
                onPress: props.onDamageHold!,
                unavailableReason:
                  props.unavailableActions?.flag_damage_hold
                  ?? (stop.parcels.length === 0 ? strings.stop.noParcelToHold : undefined),
                testID: "mobile-v2-stop-action-flag-damage-hold",
              })
            : null}
          {canReschedule
            ? renderGatedAction({
                key: "reschedule_stop",
                variant: "outline-accent",
                icon: "calendar",
                label: strings.stop.rescheduleDelivery,
                onPress: props.onReschedule!,
                unavailableReason: props.unavailableActions?.reschedule_stop,
                testID: "mobile-v2-stop-action-reschedule",
              })
            : null}
          {canMarkReturnReceived
            ? renderGatedAction({
                key: "mark_return_received",
                variant: "outline-accent",
                icon: "package",
                label: strings.stop.markReturnReceived,
                onPress: props.onMarkReturnReceived!,
                unavailableReason: props.unavailableActions?.mark_return_received,
                testID: "mobile-v2-stop-action-mark-return",
              })
            : null}
          {!isClosed && props.onReassign !== undefined ? (
            <FxButton
              theme={theme}
              variant="outline-accent"
              icon="user"
              size="md"
              full
              onPress={props.onReassign}
              accessibilityLabel={strings.stop.requestReassign}
              testID="mobile-v2-stop-action-reassign"
            >
              {strings.stop.requestReassign}
            </FxButton>
          ) : null}
          {!isClosed && props.onReportIncident !== undefined ? (
            <FxButton
              theme={theme}
              variant="outline-danger"
              icon="alert"
              size="md"
              full
              disabled={props.stopIncidentHistory?.canReport === false}
              onPress={
                props.stopIncidentHistory?.canReport === false
                  ? undefined
                  : props.onReportIncident
              }
              accessibilityLabel={strings.stop.reportIncident}
            >
              {strings.stop.reportIncident}
            </FxButton>
          ) : null}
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
                    icon="calendar"
                    tone="muted"
                  />
                  <StopStat
                    theme={theme}
                    label={strings.stop.collected}
                    value={`${formatCashAmount(paymentCollection.collectedAmount ?? 0)}${paymentCurrency}`}
                    icon="clock"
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
                {capturedProof.map((c) => renderProofRow(c, true))}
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
            <FxCol gap={MOBILE_V2_SPACING.lg}>
              {stop.proofChecklist.map((c) => renderProofRow(c, false))}
            </FxCol>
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
                borderColor: theme.border,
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
          {/* Match design canvas ScrStopDetail bottom CTA contract:
              ghost "Can't deliver" (with alert icon) + primary
              "Start delivery →" (with arrow-right). Earlier impl used
              "Fail" / "Submit POD" which framed the screen as a
              mid-flow POD compose step; the design treats stop-detail
              as the *entry* into the POD flow, so the primary CTA is
              the forward-progress verb. */}
          <FxButton theme={theme} variant="ghost" icon="alert" size="md" onPress={props.onFail}>
            {strings.stop.cantDeliver}
          </FxButton>
          <FxButton
            theme={theme}
            variant="primary"
            iconRight="arrow-right"
            size="md"
            onPress={props.onPodSubmit}
            style={{ flexGrow: 1 } as never}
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
