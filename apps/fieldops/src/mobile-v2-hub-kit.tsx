// Shared layout for the hub, trip, pickup, rider and supervisor screens: one
// figure card, lists with hairline dividers, filter pills, a search field and
// a pinned footer. Theme tokens only.

import * as React from "react";
import {
  Pressable,
  FlatList,
  ScrollView,
  Text as NativeText,
  TextInput,
  View,
  type StyleProp,
  type TextProps,
  type TextStyle,
  type ViewStyle,
  type FlatListProps,
} from "react-native";
import Svg, { Circle } from "react-native-svg";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  type FieldOpsStrings,
} from "./i18n";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxLtrText } from "./mobile-v2-primitives";
import { resolveFxChipColors, type FxChipTone } from "./mobile-v2-primitives-styles";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import { createFieldOpsText, resolveFieldOpsInputStyle } from "./mobile-v2-text";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);
export const HkDirection = React.createContext<"ltr" | "rtl" | null>(null);

/** Text that follows the screen's direction even when it starts with a code or a Latin name. */
export function HkText(props: TextProps): React.ReactElement {
  const writingDirection = React.useContext(HkDirection);
  return <Text {...props} style={writingDirection === null ? props.style : [{ writingDirection }, props.style]} />;
}
/** Short facts on one line of the app bar, in the screen's order. */
export function joinHkFacts(facts: ReadonlyArray<string>, locale: string): string {
  const code = resolveLocaleCode(locale);
  const line = facts.filter((fact) => fact !== "").join(getStrings(code).header.listSeparator);
  // The app bar takes its direction from the first strong letter, which may be a Latin code.
  return resolveDirectionForLocale(code) === "rtl" && line !== "" ? `\u200F${line}` : line;
}

/** The words, digits and direction for a screen's display locale. */
export function useHkLocale(locale?: string): {
  readonly locale: string;
  readonly strings: FieldOpsStrings;
  readonly direction: "ltr" | "rtl";
  readonly num: (value: number) => string;
  readonly fill: (template: string, params: Record<string, string>) => string;
  /** Two short facts on one line, with the locale's comma. */
  readonly pair: (primary: string, secondary: string) => string;
} {
  const theme = useOptionalMobileV2Theme();
  const display = locale ?? theme?.locale ?? "en";
  const code = resolveLocaleCode(display);
  const strings = getStrings(code);
  const fill = (template: string, params: Record<string, string>): string =>
    formatFieldOpsTemplate(template, params, display);
  return {
    locale: display,
    strings,
    direction: resolveDirectionForLocale(code),
    num: (value) => formatMobileV2Number(value, display),
    fill,
    pair: (primary, secondary) =>
      primary === "" || secondary === ""
        ? primary + secondary
        : fill(strings.lookupScreen.metaPair, { primary, secondary }),
  };
}

export type HkTone = FxChipTone;

export function hkText(theme: MobileV2Theme): {
  readonly label: TextStyle;
  readonly heading: TextStyle;
  readonly title: TextStyle;
  readonly sub: TextStyle;
  readonly code: TextStyle;
  readonly value: TextStyle;
} {
  const sans = { fontFamily: MOBILE_V2_FONT_SANS, color: theme.ink } as const;
  const mono = { fontFamily: MOBILE_V2_FONT_MONO } as const;
  return {
    label: {
      ...mono,
      color: theme.muted,
      fontSize: 11,
      lineHeight: 16,
      fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
      letterSpacing: 0.7,
      textTransform: "uppercase",
    },
    heading: { ...sans, fontSize: 17, lineHeight: 23, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold },
    title: { ...sans, fontSize: 15, lineHeight: 20, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold },
    sub: { ...sans, color: theme.muted, fontSize: 13, lineHeight: 18, fontWeight: MOBILE_V2_TYPE_WEIGHTS.regular },
    code: { ...mono, color: theme.muted, fontSize: 13, lineHeight: 18, fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium },
    value: { ...mono, color: theme.ink, fontSize: 15, lineHeight: 20, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold },
  };
}

export function hkSoft(theme: MobileV2Theme, tone: HkTone): { readonly soft: string; readonly ink: string } {
  const colors = resolveFxChipColors(theme, tone);
  return { soft: colors.background, ink: tone === "neutral" ? theme.ink : colors.foreground };
}

/** Scrolling body with an optional header above and actions pinned below it. */
export function HkScreen(props: {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly header?: React.ReactNode;
  readonly footer?: React.ReactNode;
  readonly children: React.ReactNode;
  readonly keyboardShouldPersistTaps?: "always" | "handled";
  readonly style?: StyleProp<ViewStyle>;
}): React.ReactElement {
  const { direction } = useHkLocale(props.locale);
  return (
    <HkDirection.Provider value={direction}>
    <View style={[{ flex: 1, backgroundColor: props.theme.bg }, props.style]}>
      {props.header}
      <ScrollView
        style={{ flex: 1 }}
        keyboardShouldPersistTaps={props.keyboardShouldPersistTaps ?? "handled"}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 24, rowGap: 12 }}
      >
        {props.children}
      </ScrollView>
      {props.footer ? <HkFooter theme={props.theme}>{props.footer}</HkFooter> : null}
    </View>
    </HkDirection.Provider>
  );
}

/** Virtualized variant of HkScreen for large row collections. */
export function HkVirtualizedScreen<T>(props: {
  readonly theme: MobileV2Theme;
  readonly locale?: string;
  readonly footer?: React.ReactNode;
  readonly data: ReadonlyArray<T>;
  readonly renderItem: FlatListProps<T>["renderItem"];
  readonly keyExtractor: (item: T, index: number) => string;
  readonly ListHeaderComponent?: FlatListProps<T>["ListHeaderComponent"];
  readonly ListEmptyComponent?: FlatListProps<T>["ListEmptyComponent"];
  readonly contentContainerStyle?: FlatListProps<T>["contentContainerStyle"];
  readonly style?: StyleProp<ViewStyle>;
}): React.ReactElement {
  const { direction } = useHkLocale(props.locale);
  return (
    <HkDirection.Provider value={direction}>
      <View style={[{ flex: 1, backgroundColor: props.theme.bg }, props.style]}>
        <FlatList
          data={props.data}
          renderItem={props.renderItem}
          keyExtractor={props.keyExtractor}
          ListHeaderComponent={props.ListHeaderComponent}
          ListEmptyComponent={props.ListEmptyComponent}
          contentContainerStyle={[{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 24, rowGap: 12 }, props.contentContainerStyle]}
          initialNumToRender={10}
          maxToRenderPerBatch={10}
          windowSize={9}
          removeClippedSubviews
        />
        {props.footer ? <HkFooter theme={props.theme}>{props.footer}</HkFooter> : null}
      </View>
    </HkDirection.Provider>
  );
}

/** Column for a sheet body, with the same text direction and spacing as a screen. */
export function HkBody(props: {
  readonly locale?: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const { direction } = useHkLocale(props.locale);
  return (
    <HkDirection.Provider value={direction}>
      <View style={{ paddingVertical: 10, rowGap: 12 }}>{props.children}</View>
    </HkDirection.Provider>
  );
}

export function hkInput(theme: MobileV2Theme, direction: "ltr" | "rtl"): TextStyle {
  return {
    minHeight: 50,
    minWidth: 0,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: theme.borderStrong,
    borderRadius: MOBILE_V2_RADII.button,
    backgroundColor: theme.surface,
    color: theme.ink,
    fontFamily: MOBILE_V2_FONT_SANS,
    fontSize: 15,
    writingDirection: direction,
    textAlign: direction === "rtl" ? "right" : "left",
  };
}

export function HkFooter(props: {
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

export function HkLabel(props: {
  readonly theme: MobileV2Theme;
  readonly children: React.ReactNode;
  readonly tone?: HkTone;
  readonly right?: React.ReactNode;
}): React.ReactElement {
  const label = hkText(props.theme).label;
  const text = (
    <HkText
      accessibilityRole="header"
      style={props.tone === undefined ? label : { ...label, color: hkSoft(props.theme, props.tone).ink }}
    >
      {props.children}
    </HkText>
  );
  if (props.right === undefined) return <View style={{ alignItems: "flex-start" }}>{text}</View>;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", columnGap: 10 }}>
      {text}
      {props.right}
    </View>
  );
}

export function HkCard(props: {
  readonly theme: MobileV2Theme;
  readonly accent?: boolean;
  readonly padding?: number;
  readonly children: React.ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}): React.ReactElement {
  return (
    <View
      style={[
        {
          backgroundColor: props.theme.surface,
          borderColor: props.accent === true ? props.theme.accent : props.theme.borderStrong,
          borderWidth: 1,
          borderRadius: MOBILE_V2_RADII.card,
          padding: props.padding ?? 14,
          rowGap: 10,
          overflow: "hidden",
        },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}

/** One card; its children are rows split by hairlines. */
export function HkList(props: {
  readonly theme: MobileV2Theme;
  readonly children: React.ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}): React.ReactElement {
  const rows = React.Children.toArray(props.children);
  return (
    <HkCard theme={props.theme} padding={0} style={[{ rowGap: 0 }, props.style]}>
      {rows.map((row, index) => (
        <View
          key={React.isValidElement(row) && row.key !== null ? row.key : index}
          style={index === 0 ? undefined : { borderTopWidth: 1, borderTopColor: props.theme.border }}
        >
          {row}
        </View>
      ))}
    </HkCard>
  );
}

export function HkTile(props: {
  readonly theme: MobileV2Theme;
  readonly icon?: MobileV2IconName;
  /** A bay letter or step number in place of the icon. */
  readonly text?: string;
  readonly tone?: HkTone;
  readonly size?: number;
  readonly round?: boolean;
  /** Filled with the accent, for the one step or bay that matters now. */
  readonly solid?: boolean;
}): React.ReactElement {
  const size = props.size ?? 38;
  const tone = hkSoft(props.theme, props.tone ?? "neutral");
  const ink = props.solid === true ? props.theme.accentInk : tone.ink;
  return (
    <View
      style={{
        width: size,
        height: size,
        flexShrink: 0,
        borderRadius: props.round === true ? size / 2 : size > 60 ? MOBILE_V2_RADII.card : MOBILE_V2_RADII.tile,
        backgroundColor: props.solid === true ? props.theme.accent : tone.soft,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {props.text !== undefined ? (
        <FxLtrText
          numberOfLines={1}
          style={{
            color: ink,
            fontFamily: MOBILE_V2_FONT_MONO,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            fontSize: Math.round(size * (props.text.length > 2 ? 0.3 : size > 60 ? 0.58 : 0.42)),
          }}
        >
          {props.text}
        </FxLtrText>
      ) : props.icon !== undefined ? (
        <FxIcon name={props.icon} size={Math.round(size / 2)} color={ink} />
      ) : null}
    </View>
  );
}

export interface HkRowProps {
  readonly theme: MobileV2Theme;
  readonly lead?: React.ReactNode;
  readonly title: string;
  /** The title is a code: monospace and always left to right. */
  readonly code?: boolean;
  readonly titleTone?: "ink" | "muted" | "danger";
  readonly sub?: string;
  readonly subCode?: boolean;
  /** Extra lines under the subtitle. */
  readonly below?: React.ReactNode;
  /** A chip on the title line. */
  readonly badge?: React.ReactNode;
  readonly right?: React.ReactNode;
  readonly chevron?: boolean;
  /** The step or item being worked on. */
  readonly current?: boolean;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
  readonly accessibilityLabel?: string;
  readonly accessibilityRole?: "button" | "radio" | "checkbox";
  readonly accessibilityState?: { readonly selected?: boolean; readonly checked?: boolean; readonly disabled?: boolean };
  readonly testID?: string;
}

export function HkRow(props: HkRowProps): React.ReactElement {
  const { theme } = props;
  const text = hkText(theme);
  const titleColor = props.titleTone === "danger" ? theme.danger : props.titleTone === "muted" ? theme.muted : theme.ink;
  const style: ViewStyle = {
    minHeight: 56,
    paddingVertical: 12,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    columnGap: 12,
    ...(props.current === true
      ? { backgroundColor: theme.accentSoft, borderStartWidth: 3, borderStartColor: theme.accent }
      : {}),
  };
  const content = (
    <>
      {props.lead}
      <View style={{ flex: 1, minWidth: 0, rowGap: 3, alignItems: "flex-start" }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8, rowGap: 4 }}>
          {props.code === true ? (
            <FxLtrText style={{ ...text.value, color: titleColor }}>{props.title}</FxLtrText>
          ) : (
            <HkText style={{ ...text.title, color: titleColor }}>{props.title}</HkText>
          )}
          {props.badge}
        </View>
        {props.sub === undefined || props.sub === "" ? null : props.subCode === true ? (
          <FxLtrText style={text.code}>{props.sub}</FxLtrText>
        ) : (
          <HkText style={text.sub}>{props.sub}</HkText>
        )}
        {props.below}
      </View>
      {props.right === undefined ? null : (
        <View style={{ flexDirection: "row", alignItems: "center", columnGap: 8 }}>{props.right}</View>
      )}
      {props.chevron === true ? <FxIcon name="chevron-right" size={16} color={theme.muted} /> : null}
    </>
  );
  if (props.onPress === undefined) return <View testID={props.testID} style={style}>{content}</View>;
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityRole={props.accessibilityRole ?? "button"}
      accessibilityLabel={props.accessibilityLabel ?? props.title}
      accessibilityState={props.accessibilityState}
      // react-native-web does not forward accessibilityState.
      aria-checked={props.accessibilityState?.checked}
      aria-selected={props.accessibilityState?.selected}
      style={style}
    >
      {content}
    </Pressable>
  );
}

export function HkBar(props: {
  readonly theme: MobileV2Theme;
  readonly pct: number;
  readonly tone?: "accent" | "danger";
}): React.ReactElement {
  return (
    <View style={{ alignSelf: "stretch", height: 5, borderRadius: 9, backgroundColor: props.theme.borderStrong, overflow: "hidden" }}>
      <View
        style={{
          height: "100%",
          width: `${Math.max(0, Math.min(100, props.pct))}%`,
          backgroundColor: props.tone === "danger" ? props.theme.danger : props.theme.accent,
        }}
      />
    </View>
  );
}

const RING_RADIUS = 31;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

export function HkRing(props: {
  readonly theme: MobileV2Theme;
  readonly pct: number;
  readonly label: string;
}): React.ReactElement {
  const pct = Math.max(0, Math.min(100, props.pct));
  return (
    <View style={{ width: 70, height: 70, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
      <View style={{ position: "absolute", top: 0, start: 0 }}>
        <Svg width={70} height={70} viewBox="0 0 70 70">
          <Circle cx={35} cy={35} r={RING_RADIUS} fill="none" stroke={props.theme.borderStrong} strokeWidth={6} />
          {pct > 0 ? (
            <Circle
              cx={35}
              cy={35}
              r={RING_RADIUS}
              fill="none"
              stroke={props.theme.accent}
              strokeWidth={6}
              strokeLinecap="round"
              strokeDasharray={`${(pct / 100) * RING_LENGTH} ${RING_LENGTH}`}
              transform="rotate(-90 35 35)"
            />
          ) : null}
        </Svg>
      </View>
      <FxLtrText
        style={{
          color: props.theme.ink,
          fontFamily: MOBILE_V2_FONT_SANS,
          fontSize: 14,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
        }}
      >
        {props.label}
      </FxLtrText>
    </View>
  );
}

export interface HkFact {
  readonly label: string;
  readonly value: string;
  /** Words or a localized clock, which follow the screen's direction. */
  readonly prose?: boolean;
  readonly tone?: HkTone;
}

/** Small labels over short values, side by side. */
export function HkFacts(props: {
  readonly theme: MobileV2Theme;
  readonly items: ReadonlyArray<HkFact>;
}): React.ReactElement {
  const text = hkText(props.theme);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 22, rowGap: 8 }}>
      {props.items.map((item) => {
        const style = item.tone === undefined ? text.value : { ...text.value, color: hkSoft(props.theme, item.tone).ink };
        return (
          <View key={item.label} style={{ rowGap: 3, alignItems: "flex-start", maxWidth: "100%" }}>
            <HkText style={text.label}>{item.label}</HkText>
            {item.prose === true ? <HkText style={style}>{item.value}</HkText> : <FxLtrText style={style}>{item.value}</FxLtrText>}
          </View>
        );
      })}
    </View>
  );
}

/** The one big number of a screen: label, count of total, a line below and a ring. */
export function HkFigure(props: {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly value: string;
  readonly total?: string;
  readonly sub?: string;
  /** The value holds words, so it follows the screen's direction. */
  readonly prose?: boolean;
  readonly right?: React.ReactNode;
  readonly children?: React.ReactNode;
}): React.ReactElement {
  const text = hkText(props.theme);
  const big = { ...text.value, fontSize: 32, lineHeight: 40 };
  return (
    <HkCard theme={props.theme}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", columnGap: 10 }}>
        <View style={{ flex: 1, minWidth: 0, rowGap: 5, alignItems: "flex-start" }}>
          <HkText style={text.label}>{props.label}</HkText>
          {props.prose === true ? <HkText style={big}>{props.value}</HkText> : (
            <FxLtrText style={big}>
              {props.value}
              {props.total === undefined ? null : <HkText style={{ color: props.theme.mutedSoft }}>/{props.total}</HkText>}
            </FxLtrText>
          )}
          {props.sub === undefined ? null : <HkText style={text.sub}>{props.sub}</HkText>}
        </View>
        {props.right}
      </View>
      {props.children}
    </HkCard>
  );
}

export interface HkPill {
  readonly key: string;
  readonly label: string;
  readonly icon?: MobileV2IconName;
  readonly active: boolean;
  readonly onPress: () => void;
  readonly accessibilityLabel?: string;
}

/** Two buttons side by side; the main one takes the wider share. */
export function HkPair(props: {
  readonly side?: React.ReactNode;
  readonly main: React.ReactNode;
  readonly even?: boolean;
}): React.ReactElement {
  return (
    <View style={{ flexDirection: "row", alignItems: "stretch", columnGap: 8 }}>
      {props.side ? <View style={{ flex: 1 }}>{props.side}</View> : null}
      <View style={{ flex: props.even === true ? 1 : 1.5 }}>{props.main}</View>
    </View>
  );
}

/** One filter out of a few; wraps instead of running off the screen. */
export function HkPills(props: {
  readonly theme: MobileV2Theme;
  readonly items: ReadonlyArray<HkPill>;
  readonly role?: "button" | "radio";
  /** One line that scrolls sideways instead of wrapping. */
  readonly scroll?: boolean;
}): React.ReactElement {
  const { theme } = props;
  const pills = (
    <>
      {props.items.map((item) => {
        const color = item.active ? theme.accent : theme.ink;
        return (
          <Pressable
            key={item.key}
            onPress={item.onPress}
            accessibilityRole={props.role ?? "button"}
            aria-checked={props.role === "radio" ? item.active : undefined}
            accessibilityLabel={item.accessibilityLabel ?? item.label}
            accessibilityState={{ selected: item.active }}
            style={{
              minHeight: MIN_TOUCH_TARGET_PX,
              paddingHorizontal: 13,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: item.active ? theme.accent : theme.borderStrong,
              backgroundColor: item.active ? theme.accentSoft : theme.surface,
              flexDirection: "row",
              alignItems: "center",
              columnGap: 7,
            }}
          >
            {item.icon !== undefined ? <FxIcon name={item.icon} size={16} color={color} /> : null}
            <HkText style={{ ...hkText(theme).title, fontSize: 13, lineHeight: 18, color }}>{item.label}</HkText>
          </Pressable>
        );
      })}
    </>
  );
  return props.scroll === true ? (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ columnGap: 8 }}>{pills}</ScrollView>
  ) : (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{pills}</View>
  );
}

/** Two to four choices in one bar; one is always chosen. */
export function HkSegments(props: {
  readonly theme: MobileV2Theme;
  readonly label: string;
  readonly items: ReadonlyArray<HkPill>;
}): React.ReactElement {
  const { theme } = props;
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={props.label}
      style={{
        flexDirection: "row",
        padding: 4,
        columnGap: 4,
        borderWidth: 1,
        borderColor: theme.borderStrong,
        borderRadius: MOBILE_V2_RADII.button,
        backgroundColor: theme.surface,
      }}
    >
      {props.items.map((item) => {
        const color = item.active ? theme.accent : theme.muted;
        return (
          <Pressable
            key={item.key}
            onPress={item.onPress}
            accessibilityRole="radio"
            accessibilityLabel={item.accessibilityLabel ?? item.label}
            aria-checked={item.active}
            accessibilityState={{ selected: item.active }}
            style={{
              flexGrow: 1,
              flexShrink: 1,
              minHeight: MIN_TOUCH_TARGET_PX,
              paddingHorizontal: 6,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: item.active ? theme.accent : "transparent",
              backgroundColor: item.active ? theme.accentSoft : "transparent",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              columnGap: 6,
            }}
          >
            {item.icon !== undefined ? <FxIcon name={item.icon} size={16} color={color} /> : null}
            <HkText style={{ ...hkText(theme).title, fontSize: 13, lineHeight: 18, color, flexShrink: 1, textAlign: "center" }}>
              {item.label}
            </HkText>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Search field with the scan action inside it. */
export function HkSearch(props: {
  readonly theme: MobileV2Theme;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly onSubmit?: () => void;
  readonly placeholder: string;
  readonly accessibilityLabel: string;
  readonly direction: "ltr" | "rtl";
  readonly action?: {
    readonly label: string;
    readonly accessibilityLabel: string;
    readonly onPress: () => void;
    readonly icon?: MobileV2IconName;
  };
}): React.ReactElement {
  const { theme, action } = props;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: 52,
        paddingStart: 13,
        paddingEnd: 3,
        columnGap: 9,
        borderWidth: 1,
        borderColor: theme.borderStrong,
        borderRadius: MOBILE_V2_RADII.button,
        backgroundColor: theme.surface,
      }}
    >
      <FxIcon name="search" size={18} color={theme.muted} />
      <TextInput
        value={props.value}
        onChangeText={props.onChange}
        onSubmitEditing={props.onSubmit}
        placeholder={props.placeholder}
        placeholderTextColor={theme.muted}
        accessibilityLabel={props.accessibilityLabel}
        autoCorrect={false}
        returnKeyType="search"
        clearButtonMode="while-editing"
        style={resolveFieldOpsInputStyle(
          {
            flex: 1,
            minWidth: 0,
            minHeight: MIN_TOUCH_TARGET_PX,
            paddingVertical: 0,
            color: theme.ink,
            fontFamily: MOBILE_V2_FONT_SANS,
            fontSize: 14,
            writingDirection: props.direction,
            textAlign: props.direction === "rtl" ? "right" : "left",
          },
          props.value,
          props.placeholder,
        )}
      />
      {action === undefined ? null : (
        <Pressable
          onPress={action.onPress}
          accessibilityRole="button"
          accessibilityLabel={action.accessibilityLabel}
          style={{
            minHeight: MIN_TOUCH_TARGET_PX,
            paddingHorizontal: 14,
            borderRadius: 10,
            backgroundColor: theme.accent,
            flexDirection: "row",
            alignItems: "center",
            columnGap: 8,
          }}
        >
          <FxIcon name={action.icon ?? "scan"} size={18} color={theme.accentInk} />
          <HkText style={{ ...hkText(theme).title, fontSize: 14, color: theme.accentInk }}>{action.label}</HkText>
        </Pressable>
      )}
    </View>
  );
}

export function HkNote(props: {
  readonly theme: MobileV2Theme;
  readonly tone: HkTone;
  readonly icon?: MobileV2IconName;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const tone = hkSoft(props.theme, props.tone);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        columnGap: 10,
        paddingHorizontal: 13,
        paddingVertical: 11,
        borderRadius: MOBILE_V2_RADII.button,
        backgroundColor: tone.soft,
      }}
    >
      <FxIcon name={props.icon ?? "alert"} size={18} color={tone.ink} />
      <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start" }}>
        <HkText style={{ ...hkText(props.theme).sub, color: tone.ink }}>{props.children}</HkText>
      </View>
    </View>
  );
}

export function HkEmpty(props: {
  readonly theme: MobileV2Theme;
  readonly icon?: MobileV2IconName;
  readonly title: string;
  readonly body?: string;
}): React.ReactElement {
  const text = hkText(props.theme);
  return (
    <View style={{ alignItems: "center", paddingVertical: 40, paddingHorizontal: 16, rowGap: 8 }}>
      <HkTile theme={props.theme} icon={props.icon ?? "check"} size={48} />
      <HkText style={{ ...text.title, textAlign: "center" }}>{props.title}</HkText>
      {props.body === undefined ? null : <HkText style={{ ...text.sub, textAlign: "center" }}>{props.body}</HkText>}
    </View>
  );
}
