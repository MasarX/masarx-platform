// Mobile V2 Driving Lock View — focused safety screen rendered ABOVE the
// normal shell when current speed >= driver_safety_policy.lock_threshold_kph.
// Per AGENTS.md Mobile Field Ops Policy Contract: "When driving lock is
// active, the shell collapses to a focused safety view (map + next-stop
// only); list/data screens are suspended until below the threshold or an
// explicit safety bypass is logged via decision_log."

import * as React from "react";
import Svg, { Circle, Path } from "react-native-svg";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { Pressable, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import { FxButton, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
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
  formatMobileV2Number,
  formatMobileV2Speed,
  type MobileV2UnitSystem,
} from "./mobile-v2-ops-helpers";

const Text = createFieldOpsText(NativeText);

export interface MobileV2DrivingLockNextStop {
  readonly tracking: string;
  readonly addressLine1: string;
  readonly etaMinutes: number;
  readonly distanceKm: number;
  readonly window: string;
}

export interface MobileV2DrivingLockProps {
  readonly theme: MobileV2Theme;
  readonly currentSpeedKph: number;
  readonly thresholdKph: number;
  readonly nextStop: MobileV2DrivingLockNextStop;
  /**
   * Unit system resolved upstream from `localization_policy.unit_system`.
   * Defaults to "metric" (kph). Per AGENTS.md zero-hardcoding, the screen
   * never embeds a unit literal — `formatMobileV2Speed` resolves it.
   */
  readonly unitSystem?: MobileV2UnitSystem;
  readonly locale?: string;
  readonly onNavigate?: () => void;
  /** Logs a safety-bypass via decision_log + collapses the lock view. */
  readonly onSafetyBypass?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2DrivingLockScreen(props: MobileV2DrivingLockProps): React.ReactElement {
  const { theme, currentSpeedKph, thresholdKph, nextStop } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const strings = getStrings(locale);
  const copy = strings.drivingLockScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const textAlign = writingDirection === "rtl" ? "right" : "left";

  const lockLabel = formatFieldOpsTemplate(
    copy.speedLockStatus,
    {
      speed: formatMobileV2Speed(currentSpeedKph, props.unitSystem, displayLocale),
      threshold: formatMobileV2Speed(thresholdKph, props.unitSystem, displayLocale),
    },
    displayLocale,
  );
  const formattedDistance = formatMobileV2Number(nextStop.distanceKm, displayLocale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const formattedEta = formatMobileV2Number(nextStop.etaMinutes, displayLocale);

  const sansSemibold = {
    fontFamily: MOBILE_V2_FONT_SANS,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
  } as const;
  const labelStyle = {
    color: theme.muted,
    fontSize: MOBILE_V2_TYPE_SIZES.sectionHead,
    fontFamily: MOBILE_V2_FONT_MONO,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
    letterSpacing: 0.8,
    textTransform: "uppercase",
  } as const;
  const monoBold = {
    fontFamily: MOBILE_V2_FONT_MONO,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
  } as const;

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <View
        style={{
          backgroundColor: theme.danger,
          minHeight: 60,
          paddingHorizontal: MOBILE_V2_SPACING["4xl"],
          paddingVertical: MOBILE_V2_SPACING["2xl"],
          flexDirection: "row",
          alignItems: "center",
          columnGap: MOBILE_V2_SPACING["2xl"],
        }}
        accessibilityRole="alert"
      >
        <FxIcon name="shield" size={26} color={theme.dangerInk} stroke={2.2} />
        <View style={{ flex: 1 }}>
          <Text style={{ ...sansSemibold, color: theme.dangerInk, fontSize: 17 }}>{copy.hazardTitle}</Text>
          <Text style={{ color: theme.dangerInk, fontFamily: MOBILE_V2_FONT_SANS, fontSize: MOBILE_V2_TYPE_SIZES.body }}>
            {lockLabel}
          </Text>
        </View>
      </View>

      {/* A drawing of the way to the next stop, not a live map. */}
      <View
        style={{
          flex: 1,
          backgroundColor: theme.mapBg,
          margin: MOBILE_V2_SPACING["4xl"],
          marginBottom: MOBILE_V2_SPACING["3xl"],
          borderRadius: MOBILE_V2_RADII.card,
          borderColor: theme.borderStrong,
          borderWidth: 1,
          overflow: "hidden",
        }}
        accessibilityRole="image"
        accessibilityLabel={copy.activeRouteMapA11y}
      >
        <Svg width="100%" height="100%" viewBox="0 0 358 480" preserveAspectRatio="xMidYMid slice">
          {["M50 0 L90 480", "M215 0 L235 480", "M330 0 L320 480", "M0 100 L358 50", "M0 260 L358 210", "M0 425 L358 395"].map((d) => (
            <Path key={d} d={d} stroke={theme.border} strokeWidth={14} fill="none" />
          ))}
          {[theme.chrome, theme.mapRoute].map((stroke, index) => (
            <Path
              key={index}
              d="M40 490 C80 360 190 350 195 265 C200 170 280 150 308 66"
              stroke={stroke}
              strokeWidth={index === 0 ? 10 : 5}
              strokeLinecap="round"
              fill="none"
            />
          ))}
          <Circle cx={195} cy={265} r={19} fill={theme.mapRoute} stroke={theme.chrome} strokeWidth={3} />
          <Circle cx={308} cy={66} r={14} fill={theme.chrome} stroke={theme.mapRoute} strokeWidth={4} />
        </Svg>
      </View>

      <View
        style={{
          marginHorizontal: MOBILE_V2_SPACING["4xl"],
          marginBottom: MOBILE_V2_SPACING["4xl"],
          backgroundColor: theme.surface,
          borderColor: theme.accent,
          borderWidth: 1,
          borderRadius: MOBILE_V2_RADII.card,
          padding: MOBILE_V2_SPACING["3xl"],
          rowGap: MOBILE_V2_SPACING.lg,
        }}
      >
        <FxRow gap={MOBILE_V2_SPACING.md} align="center" justify="space-between">
          <Text style={{ ...labelStyle, color: theme.accent }}>{copy.nextStop}</Text>
          <FxLtrText style={{ color: theme.muted, fontFamily: MOBILE_V2_FONT_MONO, fontSize: MOBILE_V2_TYPE_SIZES.body }}>
            {nextStop.tracking}
          </FxLtrText>
        </FxRow>
        <Text style={{ ...sansSemibold, color: theme.ink, fontSize: 24, writingDirection, textAlign }}>
          {nextStop.addressLine1}
        </Text>
        <FxRow gap={MOBILE_V2_SPACING.lg} justify="space-between" align="flex-end">
          {([[copy.etaLabel, formattedEta, copy.minUnit], [copy.distanceLabel, formattedDistance, strings.units.km]] as const).map(([label, value, unit]) => (
            <View key={label}>
              <Text style={labelStyle}>{label}</Text>
              <Text style={{ ...monoBold, color: theme.ink, fontSize: 34, writingDirection }}>
                {value}
                <Text style={{ fontSize: 15, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.regular }}>
                  {` ${unit}`}
                </Text>
              </Text>
            </View>
          ))}
        </FxRow>
        <FxRow gap={MOBILE_V2_SPACING.lg} align="center" justify="space-between">
          <Text style={labelStyle}>{copy.windowLabel}</Text>
          <FxLtrText style={{ color: theme.ink, fontFamily: MOBILE_V2_FONT_MONO, fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong }}>
            {nextStop.window}
          </FxLtrText>
        </FxRow>
        <FxButton theme={theme} variant="primary" full size="lg" icon="navigate" onPress={props.onNavigate}>
          {copy.navigate}
        </FxButton>
        <Pressable
          onPress={props.onSafetyBypass}
          accessibilityRole="button"
          accessibilityLabel={copy.safetyBypassA11y}
          style={{ minHeight: MIN_TOUCH_TARGET_PX, justifyContent: "center" }}
        >
          <Text style={{ textAlign: "center", color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS, fontSize: MOBILE_V2_TYPE_SIZES.body }}>
            {copy.safetyBypassNotice}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
