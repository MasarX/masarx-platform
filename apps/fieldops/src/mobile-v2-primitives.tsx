// Mobile V2 primitives kit — RN ports of the design source FxButton/FxCard/
// FxChip/FxLtrText/FxRow/FxCol/FxAvatar/FxMetric/FxSectionHead/FxStatusDot/
// FxStickyAction. Style mappings live in mobile-v2-primitives-styles so the
// resolver logic is unit-tested without rendering JSX. These components are
// thin renderers that consume the resolvers + theme tokens.

import * as React from "react";
import {
  Platform,
  Pressable,
  type PressableProps,
  StyleSheet,
  Text as NativeText,
  TextInput,
  type TextProps,
  View,
  type StyleProp,
  type ViewStyle,
  type TextStyle,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { getStrings, resolveLocaleCode, type FieldOpsStrings } from "./i18n";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { formatMobileV2Amount, resolveMobileV2CurrencySymbol } from "./mobile-v2-ops-helpers";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_LINE_TIGHT,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";
import { useMobileV2Theme } from "./mobile-v2-theme-context";
import {
  type FxAvatarTone,
  type FxButtonSize,
  type FxButtonVariant,
  type FxChipTone,
  type FxMetricTone,
  type FxStatusDotKind,
  resolveFxAvatarStyle,
  resolveFxButtonColors,
  resolveFxButtonGeometry,
  resolveFxCardStyle,
  resolveFxChipColors,
  resolveFxChipTypography,
  resolveFxColStyle,
  resolveFxMetricStyle,
  resolveFxRowStyle,
  resolveFxSectionHeadStyle,
  resolveFxStatusDotColor,
  resolveFxStickyActionStyle,
} from "./mobile-v2-primitives-styles";

const Text = createFieldOpsText(NativeText);

// ---------------------------------------------------------------------------
// FxLtrText — left-to-right text run for numbers, amounts, fractions and codes
// ---------------------------------------------------------------------------

type FxWebDirTextProps = TextProps & { readonly dir?: "ltr" | "rtl" };
const WebDirText: React.ComponentType<FxWebDirTextProps> = Text;
const LTR_TEXT_STYLE: TextStyle = { writingDirection: "ltr" };
const RTL_TEXT_STYLE: TextStyle = { writingDirection: "rtl" };

// Matches chip labels that begin with an Arabic letter (after optional
// whitespace or bidi control characters) — e.g. "المبلغ المتوقع: ⁨١٬٢٤٠ SAR⁩".
// Numeric/amount-first runs like "١٢٠ د.إ" or "+١٨ SAR" start with a digit or
// sign and stay pinned LTR so trailing symbols never flip ahead of the digits.
const LEADING_ARABIC_LETTER = /^[\s\u200e\u200f\u061c\u2066-\u2069]*[ؠ-ٟٮ-ۓە-ۯۺ-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-ﻼ]/;
const IGNORABLE_BIDI_PREFIX = /^[\s\u200e\u200f\u061c\u2066-\u2069]*$/;

export interface FxLtrTextProps extends TextProps {
  /** Optional explicit LTR marker; web always emits dir="ltr" and native sets writingDirection: "ltr". */
  readonly dir?: "ltr";
}

function resolveFxDirectionalTextStyle(
  style: StyleProp<TextStyle>,
  dirStyle: TextStyle,
): StyleProp<TextStyle> {
  if (!style) return dirStyle;
  if (Array.isArray(style)) return [...style, dirStyle];
  if (typeof style === "object") return { ...(style as TextStyle), ...dirStyle };
  return [style, dirStyle];
}

function isWebPlatform(): boolean {
  // Some unit tests mock react-native without Platform; guard before reading OS.
  return typeof Platform !== "undefined" && Platform !== null && Platform.OS === "web";
}

export function resolveFxChipDirection(
  children: React.ReactNode,
  explicitDir?: "ltr" | "rtl",
): "ltr" | "rtl" {
  if (explicitDir !== undefined) return explicitDir;
  for (const child of React.Children.toArray(children)) {
    if (typeof child === "number") return "ltr";
    if (typeof child !== "string" || IGNORABLE_BIDI_PREFIX.test(child)) continue;
    return LEADING_ARABIC_LETTER.test(child) ? "rtl" : "ltr";
  }
  return "ltr";
}

export function FxLtrText(props: FxLtrTextProps): React.ReactElement {
  const { style, dir, ...rest } = props;
  const ltrStyle = resolveFxDirectionalTextStyle(style, LTR_TEXT_STYLE);
  if (isWebPlatform()) {
    return <WebDirText {...rest} dir={dir ?? "ltr"} style={ltrStyle} />;
  }
  return <Text {...rest} style={ltrStyle} />;
}

// ---------------------------------------------------------------------------
// FxButton
// ---------------------------------------------------------------------------

interface FxButtonBaseProps {
  readonly theme: MobileV2Theme;
  readonly variant?: FxButtonVariant;
  readonly size?: FxButtonSize;
  readonly icon?: MobileV2IconName;
  readonly iconRight?: MobileV2IconName;
  readonly mono?: boolean;
  readonly full?: boolean;
  readonly disabled?: boolean;
  /** Keeps the button focusable with aria-disabled="true" while suppressing activation. */
  readonly ariaDisabled?: boolean;
  /** Links a visible reason element (nativeID) via aria-describedby on web. */
  readonly describedById?: string;
  readonly accessibilityHint?: string;
  readonly onPress?: PressableProps["onPress"];
  /** Optional test handle — forwarded to the underlying Pressable so E2E /
   *  capture harnesses can locate the button by an exact element handle. */
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

// Icons are decorative (#1131), so a button without visible text must carry a
// translated accessibilityLabel; the type makes an unnamed icon-only button a
// compile error.
export type FxButtonProps = FxButtonBaseProps &
  (
    | { readonly children: React.ReactNode; readonly accessibilityLabel?: string }
    | { readonly children?: undefined; readonly accessibilityLabel: string }
  );

export function FxButton(props: FxButtonProps): React.ReactElement {
  const variant: FxButtonVariant = props.variant ?? "primary";
  const size: FxButtonSize = props.size ?? "md";
  const baseColors = resolveFxButtonColors(props.theme, variant);
  const geom = resolveFxButtonGeometry(size);
  const isDisabled = props.disabled === true;
  const isAriaDisabled = props.ariaDisabled === true;
  const isVisuallyDisabled = isDisabled || isAriaDisabled;
  // Disabled remap: swap to explicit muted tokens (surfaceAlt bg +
  // muted fg + hairline border) so a disabled button stays legible
  // across themes instead of relying on opacity-only dimming.
  const colors = isVisuallyDisabled
    ? {
        background: props.theme.surfaceAlt,
        foreground: props.theme.muted,
        border: props.theme.borderStrong,
      }
    : baseColors;

  const containerStyle: ViewStyle = {
    backgroundColor: colors.background,
    borderColor: colors.border,
    borderWidth:
      variant === "ghost" ||
      variant === "soft" ||
      variant === "outline-accent" ||
      variant === "outline-danger" ||
      isVisuallyDisabled
        ? 1
        : 0,
    borderRadius: geom.borderRadius,
    // A long or translated label wraps and grows the button instead of being cut.
    minHeight: geom.height,
    paddingVertical: MOBILE_V2_SPACING.sm,
    paddingHorizontal: geom.paddingHorizontal,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    columnGap: geom.gap,
    alignSelf: props.full === true ? "stretch" : "flex-start",
  };

  const labelStyle: TextStyle = {
    color: colors.foreground,
    fontSize: geom.fontSize,
    fontFamily: props.mono === true ? MOBILE_V2_FONT_MONO : MOBILE_V2_FONT_SANS,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
    flexShrink: 1,
    textAlign: "center",
  };

  const content = (
    <>
      {props.icon !== undefined ? (
        <FxIcon name={props.icon} size={geom.iconSize} color={colors.foreground} />
      ) : null}
      {props.children !== undefined ? <Text style={labelStyle}>{props.children}</Text> : null}
      {props.iconRight !== undefined ? (
        <FxIcon name={props.iconRight} size={geom.iconSize} color={colors.foreground} />
      ) : null}
    </>
  );

  // react-native-web's Pressable maps `disabled={false}` to `aria-disabled={false}`
  // (overriding accessibilityState.disabled) and strips tabIndex when `disabled={true}`.
  // Render a focusable button-role View for temporarily unavailable allowed actions so
  // keyboard users can focus it and hear aria-disabled + aria-describedby.
  if (isAriaDisabled && !isDisabled) {
    return (
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel}
        accessibilityHint={props.accessibilityHint}
        accessibilityState={{ disabled: true }}
        {...({
          "aria-disabled": true,
          tabIndex: 0,
          ...(props.describedById !== undefined ? { "aria-describedby": props.describedById } : {}),
        } as object)}
        testID={props.testID}
        style={[containerStyle, props.style]}
      >
        {content}
      </View>
    );
  }

  return (
    <Pressable
      onPress={isDisabled ? undefined : props.onPress}
      disabled={isDisabled}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled: isDisabled }}
      {...(props.describedById !== undefined ? ({ "aria-describedby": props.describedById } as object) : {})}
      testID={props.testID}
      style={[containerStyle, props.style]}
    >
      {content}
    </Pressable>
  );
}

// ---------------------------------------------------------------------------
// FxCard
// ---------------------------------------------------------------------------

export interface FxCardProps {
  readonly theme: MobileV2Theme;
  readonly soft?: boolean;
  readonly accent?: boolean;
  readonly padding?: number;
  readonly style?: StyleProp<ViewStyle>;
  readonly children?: React.ReactNode;
  /** Optional test handle — forwarded to the underlying View so capture
   *  harnesses can locate the card by an exact element bounding box. */
  readonly testID?: string;
}

// ---------------------------------------------------------------------------
// FxIconButton — icon-only control (#2177). Its pressable box is at least
// MIN_TOUCH_TARGET_PX square with the glyph centred, so the rendered target
// meets the tap-target rule on web and native without hitSlop.
// - Vertically the box takes its full height: a row shorter than the box
//   grows to fit it, so the box stays inside its container.
// - Horizontally the row keeps `slot` px for the control. The box grows past
//   the slot evenly to both sides, but by at most `endRoom` at the end (the
//   gap before the next element), so it never overlaps that element; the
//   rest goes to the start. The margins are logical, so RTL mirrors them.
// - `tile` draws a filled `slot`-square tile, optionally bordered, behind
//   the glyph.
// ---------------------------------------------------------------------------

export interface FxIconButtonProps {
  readonly icon: MobileV2IconName;
  readonly iconSize: number;
  readonly color: string;
  readonly accessibilityLabel: string;
  readonly onPress?: () => void;
  readonly disabled?: boolean;
  readonly testID?: string;
  /** Width (px) the row keeps for the control. Defaults to `iconSize`. */
  readonly slot?: number;
  /** Most (px) the box may grow past the slot's end. Defaults to half the growth. */
  readonly endRoom?: number;
  /** Filled `slot`-square tile drawn behind the glyph; a border colour adds a 1px border. */
  readonly tile?: {
    readonly backgroundColor: string;
    readonly borderRadius: number;
    readonly borderColor?: string;
  };
}

export function FxIconButton(props: FxIconButtonProps): React.ReactElement {
  const slot = props.slot ?? props.iconSize;
  const box = Math.max(slot, MIN_TOUCH_TARGET_PX);
  const grow = box - slot;
  const endBleed = Math.min(grow / 2, Math.max(0, props.endRoom ?? grow));
  const glyph = <FxIcon name={props.icon} size={props.iconSize} color={props.color} />;
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={props.disabled === undefined ? undefined : { disabled: props.disabled }}
      style={{
        minWidth: box,
        minHeight: box,
        marginStart: endBleed - grow,
        marginEnd: 0 - endBleed,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {props.tile === undefined ? glyph : (
        <View
          style={{
            width: slot,
            height: slot,
            borderRadius: props.tile.borderRadius,
            backgroundColor: props.tile.backgroundColor,
            ...(props.tile.borderColor === undefined
              ? {}
              : { borderColor: props.tile.borderColor, borderWidth: 1 }),
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {glyph}
        </View>
      )}
    </Pressable>
  );
}

export function FxCard(props: FxCardProps): React.ReactElement {
  const card = resolveFxCardStyle(props.theme, {
    soft: props.soft,
    accent: props.accent,
    padding: props.padding,
  });
  // U-p: the design `FxCard` (_kit.jsx:310) is a uniform 1px border whose
  // colour is the accent token when `accent` — resolveFxCardStyle folds
  // that into `card.border`, so all four sides paint identically.
  const baseStyle: ViewStyle = {
    backgroundColor: card.background,
    borderColor: card.border,
    borderWidth: 1,
    borderRadius: card.borderRadius,
    padding: card.padding,
  };
  return (
    <View style={[baseStyle, props.style]} testID={props.testID}>
      {props.children}
    </View>
  );
}

// ---------------------------------------------------------------------------
// FxChip
// ---------------------------------------------------------------------------

export interface FxChipProps {
  readonly theme: MobileV2Theme;
  readonly tone?: FxChipTone;
  readonly icon?: MobileV2IconName;
  readonly dense?: boolean;
  readonly mono?: boolean;
  /** Optional explicit text direction for the chip label. When omitted, Arabic-leading prose renders RTL and numeric/amount runs stay LTR. */
  readonly dir?: "ltr" | "rtl";
  readonly children?: React.ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}

export function FxChip(props: FxChipProps): React.ReactElement {
  const tone: FxChipTone = props.tone ?? "neutral";
  const colors = resolveFxChipColors(props.theme, tone);
  const typo = resolveFxChipTypography({ dense: props.dense, mono: props.mono });
  const chipDir = resolveFxChipDirection(props.children, props.dir);
  const containerStyle: ViewStyle = {
    backgroundColor: colors.background,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: typo.paddingHorizontal,
    paddingVertical: typo.paddingVertical,
    minHeight: typo.minHeight,
    flexDirection: "row",
    alignItems: "center",
    columnGap: MOBILE_V2_SPACING.sm,
    alignSelf: "flex-start",
  };
  const textStyle: TextStyle = {
    color: colors.foreground,
    fontSize: typo.fontSize,
    fontWeight: typo.fontWeight,
    letterSpacing: typo.letterSpacing,
    fontFamily: typo.fontFamily,
  };
  const rtlTextStyle = resolveFxDirectionalTextStyle(textStyle, RTL_TEXT_STYLE);
  return (
    <View style={[containerStyle, props.style]}>
      {props.icon !== undefined ? (
        <FxIcon name={props.icon} size={typo.fontSize + 2} color={colors.foreground} />
      ) : null}
      {props.children !== undefined ? (
        chipDir === "rtl" ? (
          // Arabic-leading prose chips (e.g. "المبلغ المتوقع: ⁨١٬٢٤٠ SAR⁩") keep
          // RTL paragraph direction so colons and isolated values stay in order (#2063).
          isWebPlatform() ? (
            <WebDirText dir="rtl" style={rtlTextStyle}>{props.children}</WebDirText>
          ) : (
            <Text style={rtlTextStyle}>{props.children}</Text>
          )
        ) : (
          // Pin numeric/amount-first chip text LTR so a trailing strong-RTL
          // currency glyph (e.g. د.إ) cannot flip the amount to symbol-first.
          <FxLtrText style={textStyle}>{props.children}</FxLtrText>
        )
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// FxChipButton — pressable pill for filter / sort / group toolbars. Port of
// the design `ChipBtn` (flow-route.jsx / flow-tasks.jsx): a rounded-999 pill
// with a leading icon. `active` swaps to the accent fill; `accent` tone uses
// the soft accent fill. Distinct from `FxChip` (a static, non-pressable
// status pill) — this one carries an action.
// ---------------------------------------------------------------------------

export interface FxChipButtonProps {
  readonly theme: MobileV2Theme;
  readonly icon?: MobileV2IconName;
  readonly label: string;
  readonly active?: boolean;
  /** Announce `active` as the selected state of a choice, not only by colour. */
  readonly selectable?: boolean;
  readonly tone?: "accent" | "neutral";
  readonly onPress?: () => void;
  readonly accessibilityLabel: string;
}

export function FxChipButton(props: FxChipButtonProps): React.ReactElement {
  const t = props.theme;
  const isActive = props.active === true;
  const isAccent = props.tone === "accent";
  const on = isActive || isAccent;
  const bg = on ? t.accentSoft : t.surface;
  const fg = on ? t.accent : t.ink;
  const bd = on ? t.accent : t.borderStrong;
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={props.selectable === true ? { selected: isActive } : undefined}
      style={{
        flexDirection: "row",
        alignItems: "center",
        columnGap: MOBILE_V2_SPACING.lg,
        minHeight: MIN_TOUCH_TARGET_PX,
        paddingHorizontal: 13,
        borderRadius: 999,
        backgroundColor: bg,
        borderColor: bd,
        borderWidth: 1,
      }}
    >
      {props.icon !== undefined ? <FxIcon name={props.icon} size={16} color={fg} /> : null}
      <Text
        numberOfLines={1}
        style={{
          color: fg,
          fontSize: MOBILE_V2_TYPE_SIZES.body,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
          fontFamily: MOBILE_V2_FONT_SANS,
        }}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

// ---------------------------------------------------------------------------
// FxField — labelled form field wrapper. Port of the design `FxField`
// (flow-extras.jsx): an uppercase muted label, the control, and an optional
// muted hint line below.
// ---------------------------------------------------------------------------

export interface FxFieldProps {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly hint?: string;
  readonly children: React.ReactNode;
}

export function FxField(props: FxFieldProps): React.ReactElement {
  const t = props.theme;
  return (
    <View style={{ rowGap: 6 }}>
      <Text
        style={{
          fontSize: MOBILE_V2_TYPE_SIZES.label,
          color: t.muted,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
          letterSpacing: 0.8,
          textTransform: "uppercase",
          fontFamily: MOBILE_V2_FONT_MONO,
        }}
      >
        {props.label}
      </Text>
      {props.children}
      {props.hint !== undefined && props.hint.length > 0 ? (
        <Text style={{ fontSize: 11, color: t.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
          {props.hint}
        </Text>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// FxNumberPad — on-screen numeric keypad. Port of the design `FxNumberPad`
// (flow-extras.jsx): a right-aligned mono amount readout above a 3-column
// grid of 1-9 / 00 / 0 / ⌫ keys. `value` is the digit string; `onChange`
// receives the next digit string.
// ---------------------------------------------------------------------------

const FX_NUMBER_PAD_KEYS: ReadonlyArray<string> = Object.freeze([
  "1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0", "del",
]);

export interface FxNumberPadProps {
  readonly theme: MobileV2Theme;
  readonly value: string;
  readonly onChange: (next: string) => void;
  /**
   * Trailing currency/unit label shown after the amount. Defaults to the
   * resolved SAR display symbol (`SAR`) via `resolveMobileV2CurrencySymbol`.
   * Callers pass a policy-resolved symbol.
   */
  readonly suffix?: string;
}

// Labels and digits follow the display locale; outside a theme provider
// (early boot, plain-function test renders) they stay English.
function useFxDisplayLocale(): string {
  try {
    return useMobileV2Theme().locale;
  } catch {
    return "en";
  }
}

function useFxControlStrings(): FieldOpsStrings["fxControls"] {
  return getStrings(resolveLocaleCode(useFxDisplayLocale())).fxControls;
}

export function FxNumberPad(props: FxNumberPadProps): React.ReactElement {
  const t = props.theme;
  const labels = useFxControlStrings();
  const locale = useFxDisplayLocale();
  const value = props.value;
  const suffix = props.suffix ?? resolveMobileV2CurrencySymbol("SAR");
  const tap = (k: string): void => {
    if (k === "del") {
      props.onChange(value.slice(0, -1) || "0");
    } else if (k === "00") {
      props.onChange((value === "0" ? "" : value) + "00");
    } else {
      props.onChange((value === "0" ? "" : value) + k);
    }
  };
  const numeric = Number(value || 0);
  return (
    <View style={{ rowGap: 10 }}>
      <View
        style={{
          backgroundColor: t.surfaceAlt,
          borderColor: t.border,
          borderWidth: 1,
          borderRadius: 12,
          paddingVertical: 14,
          paddingHorizontal: 16,
          flexDirection: "row",
          justifyContent: "flex-end",
          alignItems: "baseline",
        }}
      >
        <Text
          style={{
            fontSize: 30,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
            fontFamily: MOBILE_V2_FONT_MONO,
            color: t.ink,
            letterSpacing: -0.5,
          }}
        >
          {formatMobileV2Amount(Number.isFinite(numeric) ? numeric : 0, locale)}
        </Text>
        <Text style={{ fontSize: 14, color: t.muted, marginLeft: 8, fontFamily: MOBILE_V2_FONT_SANS }}>
          {suffix}
        </Text>
      </View>
      {/* Faithful port of the design `grid` with `gap:6` (flow-extras.jsx
          FxNumberPad): RN has no CSS grid, so a wrapping flex row with
          container `gap:6` + cells `flexBasis:"30%"`/`flexGrow:1` yields the
          same 3-up layout — 6px only BETWEEN cells, no outer inset. The
          earlier per-cell `padding:3` added a 3px outer inset that pushed
          the whole pad down 3px and 3px right of the readout above it. */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {FX_NUMBER_PAD_KEYS.map((k) => (
          <Pressable
            key={k}
            onPress={() => tap(k)}
            accessibilityRole="button"
            accessibilityLabel={k === "del" ? labels.deleteDigit : labels.enterDigit.replace("{digit}", k)}
            style={{
              flexBasis: "30%",
              flexGrow: 1,
              minHeight: 54,
              justifyContent: "center",
              alignItems: "center",
              backgroundColor: t.surface,
              borderColor: t.borderStrong,
              borderWidth: 1,
              borderRadius: MOBILE_V2_RADII.button,
            }}
          >
            {k === "del" ? <FxIcon name="backspace" size={22} color={t.ink} /> : (
              <Text
                style={{
                  fontSize: 22,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  color: t.ink,
                }}
              >
                {k}
              </Text>
            )}
          </Pressable>
        ))}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// FxPhotoCapture — tap-to-capture evidence tile. Port of the design
// `FxPhotoCapture` (flow-extras.jsx): a bordered band that flips to the
// chrome fill once a photo is taken.
// ---------------------------------------------------------------------------

export interface FxPhotoCaptureProps {
  readonly theme: MobileV2Theme;
  readonly taken: boolean;
  readonly onCapture: () => void;
  readonly label?: string;
  readonly height?: number;
  readonly accessibilityLabel?: string;
}

export function FxPhotoCapture(props: FxPhotoCaptureProps): React.ReactElement {
  const t = props.theme;
  const taken = props.taken;
  const labels = useFxControlStrings();
  const label = props.label ?? labels.addPhoto;
  return (
    <Pressable
      onPress={props.onCapture}
      accessibilityRole="button"
      accessibilityLabel={
        props.accessibilityLabel ?? (taken ? labels.photoRetake : label)
      }
    >
      <View
        style={{
          height: props.height ?? 120,
          borderRadius: MOBILE_V2_RADII.card,
          borderWidth: 1,
          borderColor: t.border,
          overflow: "hidden",
          backgroundColor: taken ? t.chrome : t.surfaceAlt,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          columnGap: 8,
        }}
      >
        <FxIcon
          name={taken ? "check-double" : "camera"}
          size={taken ? 26 : 20}
          color={taken ? t.onChrome : t.muted}
        />
        <Text
          style={{
            fontSize: 12,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            color: taken ? t.onChrome : t.muted,
            fontFamily: MOBILE_V2_FONT_SANS,
          }}
        >
          {taken ? labels.photoCaptured : label}
        </Text>
      </View>
    </Pressable>
  );
}

// ---------------------------------------------------------------------------
// FxRow / FxCol — layout primitives
// ---------------------------------------------------------------------------

export interface FxRowProps {
  readonly gap?: number;
  readonly align?: "flex-start" | "center" | "flex-end" | "stretch";
  readonly justify?:
    | "flex-start"
    | "center"
    | "flex-end"
    | "space-between"
    | "space-around"
    | "space-evenly";
  readonly wrap?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly children?: React.ReactNode;
}

export function FxRow(props: FxRowProps): React.ReactElement {
  const flex = resolveFxRowStyle({
    gap: props.gap,
    align: props.align,
    justify: props.justify,
    wrap: props.wrap,
  });
  return (
    <View
      style={[
        {
          flexDirection: "row",
          // Design `_kit.jsx` FxRow uses CSS `gap`, which spaces BOTH
          // axes — so a wrapping row gets the same gap between wrapped
          // lines. Emitting columnGap only collapsed wrapped-row spacing.
          columnGap: flex.gap,
          rowGap: flex.gap,
          alignItems: flex.alignItems,
          justifyContent: flex.justifyContent,
          flexWrap: flex.flexWrap,
        },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}

export interface FxColProps {
  readonly gap?: number;
  readonly style?: StyleProp<ViewStyle>;
  readonly children?: React.ReactNode;
}

export function FxCol(props: FxColProps): React.ReactElement {
  const flex = resolveFxColStyle({ gap: props.gap });
  return (
    <View style={[{ flexDirection: "column", rowGap: flex.gap }, props.style]}>
      {props.children}
    </View>
  );
}

// ---------------------------------------------------------------------------
// FxAvatar
// ---------------------------------------------------------------------------

export interface FxAvatarProps {
  readonly theme: MobileV2Theme;
  readonly name?: string;
  readonly size?: number;
  readonly tone?: FxAvatarTone;
  readonly style?: StyleProp<ViewStyle>;
}

export function FxAvatar(props: FxAvatarProps): React.ReactElement {
  const style = resolveFxAvatarStyle(props.theme, {
    name: props.name,
    size: props.size,
    tone: props.tone,
  });
  // U-o: the design `FxAvatar` (_kit.jsx:432-438) is a flat filled disk
  // with no border ring.
  const containerStyle: ViewStyle = {
    width: style.size,
    height: style.size,
    borderRadius: style.size / 2,
    backgroundColor: style.background,
    alignItems: "center",
    justifyContent: "center",
  };
  const textStyle: TextStyle = {
    color: style.foreground,
    // U-t: design `FxAvatar` (_kit.jsx:436-437) renders the initials at
    // `size * 0.36` in the mono family (FX_MONO), not sans.
    fontSize: Math.round(style.size * 0.36),
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
    fontFamily: MOBILE_V2_FONT_MONO,
  };
  return (
    <View style={[containerStyle, props.style]}>
      <Text style={textStyle}>{style.initials}</Text>
    </View>
  );
}

// ---------------------------------------------------------------------------
// FxMetric
// ---------------------------------------------------------------------------

export interface FxMetricProps {
  readonly theme: MobileV2Theme;
  readonly label: string;
  /** Already formatted with the display locale; a raw number would skip the digit policy. */
  readonly value: string;
  readonly unit?: string;
  readonly tone?: FxMetricTone;
  readonly style?: StyleProp<ViewStyle>;
}

export function FxMetric(props: FxMetricProps): React.ReactElement {
  const tone: FxMetricTone = props.tone ?? "default";
  const styleSet = resolveFxMetricStyle(props.theme, tone);
  const labelStyle: TextStyle = {
    color: styleSet.labelColor,
    fontSize: MOBILE_V2_TYPE_SIZES.chip,
    fontFamily: MOBILE_V2_FONT_SANS,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
  };
  const valueStyle: TextStyle = {
    color: styleSet.valueColor,
    fontSize: styleSet.valueFontSize,
    letterSpacing: styleSet.valueLetterSpacing,
    fontFamily: styleSet.valueFontFamily,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
    // design _kit.jsx FxMetric value sets lineHeight:1.1.
    lineHeight: styleSet.valueFontSize * MOBILE_V2_TYPE_LINE_TIGHT,
  };
  const unitStyle: TextStyle = {
    color: styleSet.unitColor,
    fontSize: MOBILE_V2_TYPE_SIZES.chip,
    fontFamily: MOBILE_V2_FONT_MONO,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
  };
  // Pure numeric fraction denominators (e.g. "/21", "/٢١") stay LTR beside
  // their numerator so RTL mirroring does not flip them into "/21 17" (#1960).
  // Localized word units (e.g. "/١٢ غير مطابق") keep the surrounding direction.
  const isFractionUnit =
    typeof props.unit === "string" && /^\/[\d٠-٩.,٬٫]+$/.test(props.unit);
  return (
    <View style={[{ flexDirection: "column", rowGap: MOBILE_V2_SPACING.xs }, props.style]}>
      <Text style={labelStyle}>{props.label}</Text>
      <View
        {...(isFractionUnit ? ({ dir: "ltr" } as object) : {})}
        style={{
          flexDirection: "row",
          alignItems: "baseline",
          columnGap: MOBILE_V2_SPACING.sm,
          ...(isFractionUnit ? { direction: "ltr", alignSelf: "flex-start" } : {}),
        }}
      >
        <Text style={valueStyle}>{props.value}</Text>
        {props.unit !== undefined ? (
          isFractionUnit ? (
            <FxLtrText style={unitStyle}>{props.unit}</FxLtrText>
          ) : (
            <Text style={unitStyle}>{props.unit}</Text>
          )
        ) : null}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// FxSectionHead
// ---------------------------------------------------------------------------

export interface FxSectionHeadProps {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly right?: React.ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}

export function FxSectionHead(props: FxSectionHeadProps): React.ReactElement {
  const style = resolveFxSectionHeadStyle(props.theme);
  const labelStyle: TextStyle = {
    color: style.color,
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    letterSpacing: style.letterSpacing,
    textTransform: style.textTransform,
    fontFamily: MOBILE_V2_FONT_MONO,
  };
  return (
    <View
      style={[
        {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingVertical: MOBILE_V2_SPACING.sm,
        },
        props.style,
      ]}
    >
      <Text style={labelStyle}>{props.label}</Text>
      {props.right !== undefined ? <View>{props.right}</View> : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// FxStatusDot
// ---------------------------------------------------------------------------

export interface FxStatusDotProps {
  readonly theme: MobileV2Theme;
  readonly kind?: FxStatusDotKind;
  readonly size?: number;
}

export function FxStatusDot(props: FxStatusDotProps): React.ReactElement {
  const kind: FxStatusDotKind = props.kind ?? "pending";
  const color = resolveFxStatusDotColor(props.theme, kind);
  const size = typeof props.size === "number" && props.size > 0 ? props.size : 8;
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: color,
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// FxStickyAction
// ---------------------------------------------------------------------------

export interface FxStickyActionProps {
  readonly theme: MobileV2Theme;
  readonly sub?: string;
  readonly children?: React.ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}

export function FxStickyAction(props: FxStickyActionProps): React.ReactElement {
  const style = resolveFxStickyActionStyle(props.theme);
  const containerStyle: ViewStyle = {
    backgroundColor: style.background,
    borderTopColor: style.borderTop,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: style.paddingHorizontal,
    paddingTop: style.paddingTop,
    paddingBottom: style.paddingBottom,
    rowGap: MOBILE_V2_SPACING.lg,
  };
  const subStyle: TextStyle = {
    color: style.subColor,
    fontSize: MOBILE_V2_TYPE_SIZES.chip,
    fontFamily: MOBILE_V2_FONT_SANS,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
  };
  return (
    <View style={[containerStyle, props.style]}>
      {props.children}
      {props.sub !== undefined ? <Text style={subStyle}>{props.sub}</Text> : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// FxIconTile / FxListCard / FxListRow — one bordered card whose rows share
// hairline dividers, so a list never reads as a stack of equal cards.
// ---------------------------------------------------------------------------

export function FxIconTile(props: {
  readonly theme: MobileV2Theme;
  readonly icon?: MobileV2IconName;
  /** Short mono text, such as a stop number, in place of the icon. */
  readonly text?: string;
  readonly tone?: FxChipTone;
}): React.ReactElement {
  const tone = props.tone ?? "neutral";
  const colors = resolveFxChipColors(props.theme, tone);
  const fg = tone === "neutral" ? props.theme.ink : colors.foreground;
  return (
    <View
      style={{
        width: 40,
        height: 40,
        borderRadius: MOBILE_V2_RADII.tile,
        backgroundColor: colors.background,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {props.text !== undefined ? (
        <Text style={{ color: fg, fontSize: 17, fontFamily: MOBILE_V2_FONT_MONO, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
          {props.text}
        </Text>
      ) : props.icon !== undefined ? (
        <FxIcon name={props.icon} size={20} color={fg} />
      ) : null}
    </View>
  );
}

export function FxListCard(props: {
  readonly theme: MobileV2Theme;
  readonly style?: StyleProp<ViewStyle>;
  readonly children?: React.ReactNode;
}): React.ReactElement {
  const rows = React.Children.toArray(props.children);
  return (
    <FxCard theme={props.theme} padding={0} style={[{ overflow: "hidden" }, props.style]}>
      {rows.map((row, index) => (
        <View
          key={React.isValidElement(row) && row.key !== null ? row.key : index}
          style={index === 0 ? undefined : { borderTopWidth: 1, borderTopColor: props.theme.border }}
        >
          {row}
        </View>
      ))}
    </FxCard>
  );
}

export interface FxListRowProps {
  readonly theme: MobileV2Theme;
  readonly icon?: MobileV2IconName;
  readonly tone?: FxChipTone;
  /** Replaces the icon tile. */
  readonly lead?: React.ReactNode;
  readonly title: string;
  readonly titleTone?: "ink" | "danger";
  readonly titleMono?: boolean;
  readonly sub?: string;
  /** Extra content under the subtitle, such as chips. */
  readonly children?: React.ReactNode;
  readonly right?: React.ReactNode;
  readonly chevron?: boolean;
  readonly selected?: boolean;
  readonly disabled?: boolean;
  /** Why the action cannot run now. The row stays focusable, reads as disabled and shows this text; it needs a `testID`. */
  readonly unavailableReason?: string;
  readonly onPress?: () => void;
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
  readonly testID?: string;
}

export function FxListRow(props: FxListRowProps): React.ReactElement {
  const t = props.theme;
  const unavailable = props.unavailableReason !== undefined && props.unavailableReason.trim() !== "";
  const reasonId = unavailable ? `${props.testID}-reason` : undefined;
  const rowStyle: ViewStyle = {
    minHeight: 56,
    paddingVertical: MOBILE_V2_SPACING["2xl"],
    paddingHorizontal: MOBILE_V2_SPACING["3xl"],
    flexDirection: "row",
    alignItems: "center",
    columnGap: MOBILE_V2_SPACING["2xl"],
    backgroundColor: props.selected === true ? t.accentSoft : undefined,
  };
  const titleStyle: TextStyle = {
    color: unavailable ? t.muted : props.titleTone === "danger" ? t.danger : t.ink,
    fontSize: 15,
    fontFamily: MOBILE_V2_FONT_SANS,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
  };
  const content = (
    <>
      {props.lead ?? (props.icon !== undefined ? <FxIconTile theme={t} icon={props.icon} tone={props.tone} /> : null)}
      <View style={{ flex: 1, minWidth: 0, rowGap: 2 }}>
        {/* A mono title is a code: it reads left to right in both locales. */}
        {props.titleMono === true ? (
          <FxLtrText style={{ ...titleStyle, fontFamily: MOBILE_V2_FONT_MONO, alignSelf: "flex-start" }}>{props.title}</FxLtrText>
        ) : (
          <Text style={titleStyle}>{props.title}</Text>
        )}
        {props.sub !== undefined && props.sub !== "" ? (
          <Text style={{ color: t.muted, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS }}>
            {props.sub}
          </Text>
        ) : null}
        {unavailable ? (
          <Text
            nativeID={reasonId}
            testID={reasonId}
            style={{ color: t.muted, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS }}
          >
            {props.unavailableReason}
          </Text>
        ) : null}
        {props.children}
      </View>
      {props.right !== undefined ? <View>{props.right}</View> : null}
      {props.selected === true ? <FxIcon name="check" size={18} color={t.accent} /> : null}
      {props.chevron === true ? <FxIcon name="chevron-right" size={16} color={t.muted} /> : null}
    </>
  );
  if (props.onPress === undefined) return <View testID={props.testID} style={rowStyle}>{content}</View>;
  // As in FxButton: react-native-web's Pressable drops the disabled state or the focus stop.
  if (unavailable) {
    return (
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel ?? props.title}
        accessibilityHint={props.unavailableReason}
        accessibilityState={{ disabled: true }}
        {...({ "aria-disabled": true, tabIndex: 0, "aria-describedby": reasonId } as object)}
        testID={props.testID}
        style={rowStyle}
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? [props.title, props.sub].filter(Boolean).join(", ")}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled: props.disabled === true, ...(props.selected === undefined ? {} : { selected: props.selected }) }}
      style={rowStyle}
    >
      {content}
    </Pressable>
  );
}

/** Search field with the scan button inside its end edge, as on Tasks, Route and Find a shipment. */
export function FxSearchBar(props: {
  readonly theme: MobileV2Theme;
  readonly value: string;
  readonly onChangeText?: (next: string) => void;
  readonly onSubmit?: () => void;
  readonly placeholder: string;
  readonly accessibilityLabel: string;
  readonly scanLabel: string;
  readonly scanAccessibilityLabel: string;
  readonly onScan?: () => void;
}): React.ReactElement {
  const t = props.theme;
  return (
    <View
      style={{
        minHeight: 50,
        flexDirection: "row",
        alignItems: "center",
        columnGap: MOBILE_V2_SPACING.lg,
        paddingStart: 13,
        paddingEnd: 3,
        backgroundColor: t.surface,
        borderColor: t.borderStrong,
        borderWidth: 1,
        borderRadius: MOBILE_V2_RADII.button,
      }}
    >
      <FxIcon name="search" size={18} color={t.muted} />
      <TextInput
        value={props.value}
        onChangeText={props.onChangeText}
        onSubmitEditing={props.onSubmit}
        placeholder={props.placeholder}
        placeholderTextColor={t.muted}
        autoCorrect={false}
        returnKeyType="search"
        clearButtonMode="while-editing"
        accessibilityLabel={props.accessibilityLabel}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: MIN_TOUCH_TARGET_PX,
          color: t.ink,
          fontFamily: MOBILE_V2_FONT_SANS,
          fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
        }}
      />
      {props.onScan !== undefined ? (
        <FxButton theme={t} size="sm" icon="scan" onPress={props.onScan} accessibilityLabel={props.scanAccessibilityLabel} style={{ alignSelf: "center" }}>
          {props.scanLabel}
        </FxButton>
      ) : null}
    </View>
  );
}

/** Heading over a list group: optional icon and label in the group's tone, then its count. */
export function FxGroupHead(props: {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly count: string;
  readonly icon?: MobileV2IconName;
  readonly tone?: FxChipTone;
}): React.ReactElement {
  const tone = props.tone ?? "neutral";
  const color = tone === "neutral" ? props.theme.muted : resolveFxChipColors(props.theme, tone).foreground;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", columnGap: MOBILE_V2_SPACING.md }}>
      {props.icon !== undefined ? <FxIcon name={props.icon} size={16} color={color} /> : null}
      <Text
        style={{
          flex: 1,
          color,
          fontSize: MOBILE_V2_TYPE_SIZES.sectionHead,
          fontFamily: MOBILE_V2_FONT_MONO,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
          letterSpacing: 0.8,
          textTransform: "uppercase",
        }}
      >
        {props.label}
      </Text>
      <FxChip theme={props.theme} tone={tone} mono>{props.count}</FxChip>
    </View>
  );
}

/** The track and knob of a switch. The row around it carries the switch role and the tap. */
export function FxSwitchTrack(props: { readonly theme: MobileV2Theme; readonly on: boolean }): React.ReactElement {
  const t = props.theme;
  return (
    <View
      style={{
        width: 48,
        height: 28,
        borderRadius: 14,
        padding: 3,
        backgroundColor: props.on ? t.accent : t.surfaceAlt,
        borderWidth: 1,
        borderColor: props.on ? t.accent : t.mutedSoft,
        alignItems: props.on ? "flex-end" : "flex-start",
        justifyContent: "center",
      }}
    >
      <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: props.on ? t.accentInk : t.muted }} />
    </View>
  );
}
