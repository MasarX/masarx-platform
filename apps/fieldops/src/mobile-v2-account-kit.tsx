// Shared layout for the money, account and start-of-day screens: one bordered
// card of rows, a quiet section label, an icon tile, a tick box, a note, a step
// bar, a segmented choice and the pinned footer. Theme tokens only.

import * as React from "react";
import {
  Pressable,
  Text as NativeText,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";

import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { createFieldOpsText } from "./mobile-v2-text";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export type AkTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";
export type AkDirection = "ltr" | "rtl";

export function resolveAkTone(theme: MobileV2Theme, tone: AkTone): { readonly soft: string; readonly ink: string } {
  switch (tone) {
    case "accent":
      return { soft: theme.accentSoft, ink: theme.accent };
    case "success":
      return { soft: theme.successSoft, ink: theme.success };
    case "warning":
      return { soft: theme.warningSoft, ink: theme.warning };
    case "danger":
      return { soft: theme.dangerSoft, ink: theme.danger };
    case "info":
      return { soft: theme.infoSoft, ink: theme.info };
    default:
      return { soft: theme.surfaceAlt, ink: theme.ink };
  }
}

/** Text styles of the four sizes these screens use. */
export function akText(theme: MobileV2Theme, dir?: AkDirection): {
  readonly label: TextStyle;
  readonly title: TextStyle;
  readonly sub: TextStyle;
  readonly value: TextStyle;
} {
  const align: TextStyle = dir === undefined ? {} : { writingDirection: dir, textAlign: dir === "rtl" ? "right" : "left" };
  return {
    label: {
      fontFamily: MOBILE_V2_FONT_MONO,
      fontSize: 11,
      fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
      letterSpacing: 0.7,
      textTransform: "uppercase",
      color: theme.muted,
      ...align,
    },
    title: {
      fontFamily: MOBILE_V2_FONT_SANS,
      fontSize: 15,
      lineHeight: 20,
      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
      color: theme.ink,
      ...align,
    },
    sub: {
      fontFamily: MOBILE_V2_FONT_SANS,
      fontSize: 13,
      lineHeight: 18,
      fontWeight: MOBILE_V2_TYPE_WEIGHTS.regular,
      color: theme.muted,
      ...align,
    },
    value: {
      fontFamily: MOBILE_V2_FONT_MONO,
      fontSize: 22,
      fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
      color: theme.ink,
    },
  };
}

export function AkLabel(props: {
  readonly theme: MobileV2Theme;
  readonly children: React.ReactNode;
  readonly dir?: AkDirection;
  readonly right?: React.ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}): React.ReactElement {
  return (
    <View
      style={[
        { flexDirection: "row", alignItems: "center", justifyContent: "space-between", columnGap: 12, minHeight: 20 },
        props.style,
      ]}
    >
      <Text accessibilityRole="header" style={akText(props.theme, props.dir).label}>{props.children}</Text>
      {props.right ?? null}
    </View>
  );
}

/** One bordered card; its children are separated by hairlines. */
export function AkGroup(props: {
  readonly theme: MobileV2Theme;
  readonly children: React.ReactNode;
  readonly accent?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}): React.ReactElement {
  const items = React.Children.toArray(props.children);
  return (
    <View
      testID={props.testID}
      style={[
        {
          backgroundColor: props.theme.surface,
          borderColor: props.accent === true ? props.theme.accent : props.theme.borderStrong,
          borderWidth: 1,
          borderRadius: MOBILE_V2_RADII.card,
          overflow: "hidden",
        },
        props.style,
      ]}
    >
      {items.map((item, index) => (
        <View
          key={index}
          style={index === 0 ? undefined : { borderTopWidth: 1, borderTopColor: props.theme.border }}
        >
          {item}
        </View>
      ))}
    </View>
  );
}

export function AkTile(props: {
  readonly theme: MobileV2Theme;
  readonly icon?: MobileV2IconName;
  readonly tone?: AkTone;
  readonly size?: number;
  readonly children?: string;
}): React.ReactElement {
  const size = props.size ?? 40;
  const tone = resolveAkTone(props.theme, props.tone ?? "neutral");
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: MOBILE_V2_RADII.tile,
        backgroundColor: tone.soft,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      {props.icon !== undefined ? (
        <FxIcon name={props.icon} size={Math.round(size / 2)} color={tone.ink} />
      ) : (
        <Text
          style={{
            color: tone.ink,
            fontFamily: MOBILE_V2_FONT_MONO,
            fontSize: 17,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
          }}
        >
          {props.children}
        </Text>
      )}
    </View>
  );
}

export interface AkRowProps {
  readonly theme: MobileV2Theme;
  readonly title: string;
  readonly sub?: React.ReactNode;
  readonly dir?: AkDirection;
  readonly leading?: React.ReactNode;
  readonly icon?: MobileV2IconName;
  readonly tone?: AkTone;
  readonly right?: React.ReactNode;
  readonly below?: React.ReactNode;
  readonly titleColor?: string;
  readonly titleLines?: number;
  readonly chevron?: boolean;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/** Tile, title and subtitle, then a value or badge. Pressable only with `onPress`. */
export function AkRow(props: AkRowProps): React.ReactElement {
  const { theme, onPress } = props;
  const text = akText(theme, props.dir);
  const chevron = props.chevron ?? onPress !== undefined;
  const style: StyleProp<ViewStyle> = [
    {
      minHeight: 56,
      paddingHorizontal: 14,
      paddingVertical: 10,
      flexDirection: "row",
      alignItems: "center",
      columnGap: 12,
    },
    props.style,
  ];
  const content = (
    <>
      {props.leading ?? (props.icon !== undefined ? <AkTile theme={theme} icon={props.icon} tone={props.tone} /> : null)}
      <View style={{ flex: 1, minWidth: 0, rowGap: 2 }}>
        <Text style={props.titleColor === undefined ? text.title : { ...text.title, color: props.titleColor }} numberOfLines={props.titleLines}>
          {props.title}
        </Text>
        {typeof props.sub === "string" ? (
          props.sub.length > 0 ? <Text style={text.sub}>{props.sub}</Text> : null
        ) : props.sub ?? null}
        {props.below ?? null}
      </View>
      {props.right === undefined ? null : <View style={{ flexShrink: 0 }}>{props.right}</View>}
      {chevron ? <FxIcon name="chevron-right" size={16} color={theme.muted} /> : null}
    </>
  );
  if (onPress === undefined) return <View testID={props.testID} style={style}>{content}</View>;
  return (
    <Pressable
      testID={props.testID}
      onPress={onPress}
      disabled={props.disabled}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.title}
      style={style}
    >
      {content}
    </Pressable>
  );
}

/** The box only; the row around it is the control. */
export function AkCheck(props: { readonly theme: MobileV2Theme; readonly checked: boolean }): React.ReactElement {
  const { theme, checked } = props;
  return (
    <View
      style={{
        width: 28,
        height: 28,
        borderRadius: 8,
        borderWidth: 2,
        borderColor: checked ? theme.accent : theme.mutedSoft,
        backgroundColor: checked ? theme.accent : "transparent",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      {checked ? <FxIcon name="check" size={17} color={theme.accentInk} /> : null}
    </View>
  );
}

export function AkNote(props: {
  readonly theme: MobileV2Theme;
  readonly children: React.ReactNode;
  readonly icon?: MobileV2IconName;
  readonly tone?: AkTone;
  readonly dir?: AkDirection;
  readonly style?: StyleProp<ViewStyle>;
}): React.ReactElement {
  const tone = resolveAkTone(props.theme, props.tone ?? "neutral");
  const neutral = props.tone === undefined || props.tone === "neutral";
  return (
    <View
      style={[
        {
          flexDirection: "row",
          alignItems: "flex-start",
          columnGap: 10,
          paddingHorizontal: 14,
          paddingVertical: 11,
          borderRadius: MOBILE_V2_RADII.button,
          backgroundColor: tone.soft,
        },
        props.style,
      ]}
    >
      <FxIcon name={props.icon ?? "info"} size={18} color={neutral ? props.theme.muted : tone.ink} />
      <Text style={[akText(props.theme, props.dir).sub, { flex: 1, minWidth: 0, color: neutral ? props.theme.inkSoft : tone.ink }]}>
        {props.children}
      </Text>
    </View>
  );
}

/** Progress through a short flow; the app bar says the step in words. */
export function AkSteps(props: {
  readonly theme: MobileV2Theme;
  readonly step: number;
  readonly total: number;
}): React.ReactElement {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ flexDirection: "row", columnGap: 6 }}
    >
      {Array.from({ length: props.total }, (_, index) => (
        <View
          key={index}
          style={{
            flex: 1,
            height: 4,
            borderRadius: 2,
            backgroundColor: index < props.step ? props.theme.accent : props.theme.borderStrong,
          }}
        />
      ))}
    </View>
  );
}

export interface AkSegment {
  readonly key: string;
  readonly label: string;
  readonly icon?: MobileV2IconName;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}

export function AkSegments(props: {
  readonly theme: MobileV2Theme;
  readonly segments: ReadonlyArray<AkSegment>;
  readonly activeKey: string | undefined;
  readonly onSelect: (key: string) => void;
}): React.ReactElement {
  const { theme } = props;
  return (
    <View
      style={{
        flexDirection: "row",
        columnGap: 2,
        padding: 3,
        borderRadius: MOBILE_V2_RADII.button,
        borderWidth: 1,
        borderColor: theme.borderStrong,
        backgroundColor: theme.surface,
      }}
    >
      {props.segments.map((segment) => {
        const active = segment.key === props.activeKey;
        const color = active ? theme.ink : theme.muted;
        return (
          <Pressable
            key={segment.key}
            testID={segment.testID}
            onPress={() => props.onSelect(segment.key)}
            accessibilityRole="button"
            accessibilityLabel={segment.accessibilityLabel ?? segment.label}
            accessibilityState={{ selected: active }}
            style={{
              flexGrow: 1,
              flexShrink: 1,
              minWidth: 0,
              minHeight: MIN_TOUCH_TARGET_PX,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: active ? theme.borderStrong : "transparent",
              backgroundColor: active ? theme.surfaceAlt : "transparent",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              columnGap: 7,
              paddingHorizontal: 6,
            }}
          >
            {segment.icon !== undefined ? <FxIcon name={segment.icon} size={16} color={color} /> : null}
            <Text
              style={{
                flexShrink: 1,
                color,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontSize: 13,
                lineHeight: 16,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                textAlign: "center",
              }}
            >
              {segment.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** A small label above a mono number, as the money cards use. */
export function AkFigure(props: {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly dir?: AkDirection;
  readonly children: React.ReactNode;
}): React.ReactElement {
  return (
    <View style={{ rowGap: 3, minWidth: 0, flexShrink: 1, alignItems: "flex-start" }}>
      <Text style={akText(props.theme, props.dir).label}>{props.label}</Text>
      {props.children}
    </View>
  );
}

/** Pinned below the scroll area, above the tabs. */
export function AkFooter(props: {
  readonly theme: MobileV2Theme;
  readonly children: React.ReactNode;
}): React.ReactElement {
  return (
    <View
      style={{
        paddingHorizontal: 16,
        paddingVertical: 12,
        rowGap: 8,
        backgroundColor: props.theme.surface,
        borderTopWidth: 1,
        borderTopColor: props.theme.borderStrong,
      }}
    >
      {props.children}
    </View>
  );
}

/** Screen padding and rhythm shared by these screens. */
export const AK_SCREEN: ViewStyle = Object.freeze({ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 24, rowGap: 12 });

/** One choice from a short list; wraps instead of squeezing. */
export function AkPills(props: {
  readonly theme: MobileV2Theme;
  readonly pills: ReadonlyArray<AkSegment & { readonly disabled?: boolean }>;
  readonly activeKey: string | undefined;
  readonly onSelect: (key: string) => void;
}): React.ReactElement {
  const { theme } = props;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {props.pills.map((pill) => {
        const active = pill.key === props.activeKey;
        return (
          <Pressable
            key={pill.key}
            testID={pill.testID}
            onPress={() => props.onSelect(pill.key)}
            disabled={pill.disabled}
            accessibilityRole="button"
            accessibilityLabel={pill.accessibilityLabel ?? pill.label}
            accessibilityState={{ selected: active }}
            style={{
              minHeight: MIN_TOUCH_TARGET_PX,
              justifyContent: "center",
              paddingHorizontal: 14,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: active ? theme.accent : theme.borderStrong,
              backgroundColor: active ? theme.accentSoft : theme.surfaceAlt,
            }}
          >
            <Text
              style={{
                color: active ? theme.accent : theme.ink,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontSize: 13,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
              }}
            >
              {pill.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** A row the driver ticks; the whole row is the checkbox. */
export function AkCheckRow(props: {
  readonly theme: MobileV2Theme;
  readonly dir?: AkDirection;
  readonly title: string;
  readonly sub?: string;
  readonly checked: boolean;
  readonly accessibilityLabel: string;
  readonly onPress: () => void;
}): React.ReactElement {
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: props.checked }}
      aria-checked={props.checked}
      accessibilityLabel={props.accessibilityLabel}
    >
      <AkRow
        theme={props.theme}
        dir={props.dir}
        leading={<AkCheck theme={props.theme} checked={props.checked} />}
        title={props.title}
        sub={props.sub}
      />
    </Pressable>
  );
}
