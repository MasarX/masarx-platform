// Mobile V2 Bottom Sheet primitive — used by the 14 inline action sheets
// per FieldOps V2.html section 08. Match the demo's app-shell.jsx
// SheetShell visual contract: backdrop dim + bottom-aligned sheet with
// drag-handle bar + rounded-top container + content scroll area.
//
// Renders as an absolutely-positioned overlay inside its parent (not
// a Modal portal), so the sheet docks to its host container's bottom
// edge. In production the host is the full driver shell (so the sheet
// docks to the device screen edges). In the audit gallery the host is
// the 390×844 phone frame card (so the sheet docks inside the frame,
// matching the FieldOps V2.html design contract).
//
// The parent View MUST have `position: "relative"` (the React Native
// default) and `overflow: "hidden"` if you want the sheet to clip to
// rounded corners. Both are already true for the gallery phone frame
// and for the driver shell wrappers.

import * as React from "react";
import {
  Animated,
  BackHandler,
  Easing,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";

import { getStrings, resolveLocaleCode } from "./i18n";
import { useReducedMotion } from "./mobile-reduced-motion";
import { FxIcon } from "./mobile-v2-icon";
import {
  MOBILE_V2_BOTTOM_SHEET_BACKDROP_ELEVATION,
  MOBILE_V2_BOTTOM_SHEET_BACKDROP_Z_INDEX,
  MOBILE_V2_BOTTOM_SHEET_DEFAULT_HEIGHT_FRACTION,
  MOBILE_V2_BOTTOM_SHEET_OVERLAY_ELEVATION,
  MOBILE_V2_BOTTOM_SHEET_OVERLAY_Z_INDEX,
  MOBILE_V2_BOTTOM_SHEET_PANEL_ELEVATION,
  MOBILE_V2_BOTTOM_SHEET_PANEL_Z_INDEX,
} from "./mobile-v2-bottom-sheet-layering";
import {
  MOBILE_V2_DIMENSIONS,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";

export interface MobileV2BottomSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  /** Title rendered in the header. */
  readonly title?: string;
  /** Optional secondary line below the title. */
  readonly subtitle?: string;
  /** Right-aligned chip / button slot inside the header row. */
  readonly headerRight?: React.ReactNode;
  /** When true, tapping the backdrop calls onClose. Defaults to true. */
  readonly dismissOnBackdrop?: boolean;
  /**
   * Optional max-height fraction of the host height (0..1). Defaults
   * to 0.85; sheets that need full coverage can pass 0.95.
   */
  readonly maxHeightFraction?: number;
  readonly children: React.ReactNode;
  /**
   * Primary CTA rendered in a footer band below the content with a
   * border-top separator. Mirrors design canvas `FxSheet.primary`
   * (app-shell.jsx:300-304). When omitted, no footer band renders.
   */
  readonly primary?: React.ReactNode;
  /**
   * Optional secondary action rendered left of the primary in the
   * footer band. Mirrors design canvas `FxSheet.secondary`.
   */
  readonly secondary?: React.ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Bottom sheet primitive. Slides up from the bottom of its parent
 * container (or appears at once when the OS asks for reduced
 * motion), dims the parent, exposes a drag-handle bar + close
 * button. The sheet content scrolls inside the rounded container;
 * callers provide their own ScrollView when needed.
 */
export function MobileV2BottomSheet(
  props: MobileV2BottomSheetProps,
): React.ReactElement | null {
  const { theme } = props;
  // #1139: names follow the display locale from the theme context; outside
  // a provider the English catalog applies.
  const a11y = getStrings(resolveLocaleCode(useOptionalMobileV2Theme()?.locale)).actionAccessibility;
  const dismissBackdrop = props.dismissOnBackdrop !== false;
  // Design FxSheet (app-shell.jsx:285) caps the panel at 82% of the host.
  const maxHeight = props.maxHeightFraction ?? MOBILE_V2_BOTTOM_SHEET_DEFAULT_HEIGHT_FRACTION;
  // Slide animation: 0 = off-screen below, 1 = fully visible.
  const slide = React.useRef(new Animated.Value(0)).current;
  // Keep the overlay mounted briefly after `visible: false` so the
  // exit animation can play before unmount.
  const [mounted, setMounted] = React.useState<boolean>(props.visible);
  const reduceMotion = useReducedMotion();

  React.useEffect(() => {
    if (props.visible) {
      setMounted(true);
    }
    if (reduceMotion) {
      // #970, DESIGN.md section 9: with reduced motion the sheet shows and
      // hides at once, and still unmounts after closing.
      slide.setValue(props.visible ? 1 : 0);
      if (!props.visible) {
        setMounted(false);
      }
      return;
    }
    Animated.timing(slide, {
      toValue: props.visible ? 1 : 0,
      duration: 200,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished && !props.visible) {
        setMounted(false);
      }
    });
  }, [props.visible, reduceMotion, slide]);

  // Android hardware-back support (replaces Modal.onRequestClose).
  React.useEffect(() => {
    if (!props.visible) return undefined;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      props.onClose();
      return true;
    });
    return () => sub.remove();
  }, [props.visible, props.onClose]);

  // #1364/#1892, DESIGN.md section 9: on web the open sheet is a modal overlay.
  // Escape closes it through the same path as Android Back, Tab and
  // Shift+Tab stay inside it, focus moves in on open (preserving focus when a
  // descendant such as an autoFocus scanner input already holds it) and
  // returns to the opening control on close.
  const panelRef = React.useRef<React.ComponentRef<typeof Animated.View>>(null);
  const openerRef = React.useRef<HTMLElement | null>(null);
  const closeFromKeyboard = React.useEffectEvent(() => props.onClose());
  // Capture the outside control before sheet children mount or focus (including
  // rapid reopens while the exit slide is still mounted) so an autoFocus
  // descendant does not overwrite the close-time restore target.
  React.useLayoutEffect(() => {
    if (Platform.OS !== "web" || !props.visible) return;
    const active = document.activeElement as HTMLElement | null;
    const panel = panelRef.current as unknown as HTMLElement | null;
    if (active !== null && (panel === null || !panel.contains(active))) {
      openerRef.current = active;
    }
  }, [props.visible, mounted]);
  React.useEffect(() => {
    if (Platform.OS !== "web" || !props.visible || !mounted) return undefined;
    const panel = panelRef.current as unknown as HTMLElement | null;
    if (panel === null) return undefined;
    const active = document.activeElement as HTMLElement | null;
    const alreadyInside = active !== null && active !== panel && panel.contains(active);
    const savedOpener = openerRef.current;
    const opener = savedOpener !== null && !panel.contains(savedOpener)
      ? savedOpener
      : (!alreadyInside ? active : null);
    const focusables = (): HTMLElement[] =>
      Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.tabIndex >= 0 && !el.hasAttribute("disabled"),
      );
    OPEN_WEB_SHEETS.push(panel);
    if (!alreadyInside) {
      (focusables()[0] ?? panel).focus();
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      // Only the most recently opened sheet answers the keyboard.
      if (event.defaultPrevented || OPEN_WEB_SHEETS[OPEN_WEB_SHEETS.length - 1] !== panel) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closeFromKeyboard();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables();
      const current = document.activeElement;
      const inside = current !== panel && current !== null && panel.contains(current);
      const edge = event.shiftKey ? items[0] : items[items.length - 1];
      if (items.length === 0 || !inside || current === edge) {
        event.preventDefault();
        ((event.shiftKey ? items[items.length - 1] : items[0]) ?? panel).focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const index = OPEN_WEB_SHEETS.indexOf(panel);
      if (index >= 0) OPEN_WEB_SHEETS.splice(index, 1);
      openerRef.current = null;
      if (opener !== null && !panel.contains(opener) && opener.isConnected === true) {
        opener.focus();
      }
    };
  }, [props.visible, mounted]);

  if (!mounted) {
    return null;
  }

  const translateY = slide.interpolate({
    inputRange: [0, 1],
    outputRange: [800, 0],
  });
  const backdropOpacity = slide.interpolate({
    inputRange: [0, 1],
    // Design FxSheet backdrop is rgba(0,0,0,0.45).
    outputRange: [0, 0.45],
  });

  return (
    <View
      style={ABSOLUTE_FILL}
      pointerEvents={props.visible ? "auto" : "none"}
    >
      {/* Backdrop */}
      <Animated.View
        style={[
          BACKDROP_FILL,
          {
            backgroundColor: "#000",
            opacity: backdropOpacity,
          },
        ]}
      >
        <Pressable
          onPress={dismissBackdrop ? props.onClose : undefined}
          accessibilityRole="button"
          accessibilityLabel={a11y.dismissSheet}
          style={{ flex: 1 }}
        />
      </Animated.View>

      {/* Bottom-aligned sheet container */}
      <View
        style={{
          flex: 1,
          justifyContent: "flex-end",
          zIndex: MOBILE_V2_BOTTOM_SHEET_PANEL_Z_INDEX,
          elevation: MOBILE_V2_BOTTOM_SHEET_PANEL_ELEVATION,
        }}
        pointerEvents="box-none"
      >
        <Animated.View
          style={[
            {
              backgroundColor: theme.surface,
              borderTopLeftRadius: MOBILE_V2_RADII.sheetTop,
              borderTopRightRadius: MOBILE_V2_RADII.sheetTop,
              height: `${Math.round(maxHeight * 100)}%`,
              maxHeight: `${Math.round(maxHeight * 100)}%`,
              overflow: "hidden",
              zIndex: MOBILE_V2_BOTTOM_SHEET_PANEL_Z_INDEX,
              elevation: MOBILE_V2_BOTTOM_SHEET_PANEL_ELEVATION,
              transform: [{ translateY }],
              // Per-section padding mirrors design FxSheet (app-shell.jsx:285):
              // the panel owns no padding at all — handle/header/content/footer
              // each carry their own. Header/footer inset 16px; the content
              // area's 14px side inset lives on the ScrollView so a full-bleed
              // child can escape it, exactly like the design.
            },
            props.style,
          ]}
          pointerEvents={props.visible ? "auto" : "none"}
          ref={panelRef}
          // Not a tab stop; on web this lets focus land on the panel when it holds no control.
          focusable={false}
        >
          {/* Drag handle — design FxSheet uses the stronger border token
              and a 10px-top / 4px-bottom margin (app-shell.jsx:291). */}
          <View style={{ alignItems: "center" }}>
            <View
              style={{
                width: MOBILE_V2_DIMENSIONS.sheetDragHandleWidth,
                height: MOBILE_V2_DIMENSIONS.sheetDragHandleHeight,
                borderRadius: MOBILE_V2_DIMENSIONS.sheetDragHandleHeight / 2,
                backgroundColor: theme.borderStrong,
                marginTop: MOBILE_V2_SPACING.xl,
                marginBottom: MOBILE_V2_SPACING.sm,
              }}
            />
          </View>

          {/* Header — title + close */}
          {(props.title !== undefined || props.subtitle !== undefined || props.headerRight !== undefined) ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                columnGap: MOBILE_V2_SPACING.md,
                // Design FxSheet header padding: 8px top / 12px bottom /
                // 16px sides + 1px divider.
                paddingTop: MOBILE_V2_SPACING.lg,
                paddingBottom: MOBILE_V2_SPACING["2xl"],
                paddingHorizontal: MOBILE_V2_SPACING["4xl"],
                borderBottomWidth: 1,
                borderBottomColor: theme.border,
              }}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                {props.title !== undefined ? (
                  <Text
                    style={{
                      color: theme.ink,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      fontSize: MOBILE_V2_TYPE_SIZES.sheetTitle,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    }}
                  >
                    {props.title}
                  </Text>
                ) : null}
                {props.subtitle !== undefined ? (
                  <Text
                    style={{
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      fontSize: MOBILE_V2_TYPE_SIZES.sheetSubtitle,
                      marginTop: 2,
                    }}
                  >
                    {props.subtitle}
                  </Text>
                ) : null}
              </View>
              {props.headerRight}
              {/* U-q: the design `FxSheet` close (app-shell.jsx:297) is a
                  bare 32x32 hit area — `all:'unset'`, no fill, no radius —
                  with the `x` glyph inheriting `currentColor` (ink). The
                  tap target + hitSlop stay; the surfaceAlt tile + radius
                  are dropped and the glyph uses the bright ink token. */}
              <Pressable
                onPress={props.onClose}
                accessibilityRole="button"
                accessibilityLabel={a11y.closeSheet}
                hitSlop={MOBILE_V2_SPACING.lg}
                style={{
                  width: MOBILE_V2_DIMENSIONS.sheetCloseTile,
                  height: MOBILE_V2_DIMENSIONS.sheetCloseTile,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <FxIcon name="x" size={MOBILE_V2_SPACING["4xl"]} color={theme.ink} />
              </Pressable>
            </View>
          ) : null}

          {/* Content — scrolls within the sheet's maxHeight so tall forms
              (e.g. the cash-drop numberpad) stay fully reachable. The design
              FxSheet content area is `overflow:auto`. */}
          <ScrollView
            style={{ flexShrink: 1 }}
            contentContainerStyle={{
              // Design FxSheet content is 10px top / 14px bottom with 0 side
              // padding — its sheet bodies each own their side inset. The impl
              // applies the 14px side inset once here, so bodies stay
              // inset-free; a child opts into full-bleed with a -14px margin.
              paddingTop: MOBILE_V2_SPACING.xl,
              paddingBottom: MOBILE_V2_SPACING["3xl"],
              paddingHorizontal: MOBILE_V2_SPACING["3xl"],
              rowGap: MOBILE_V2_SPACING.lg,
            }}
            showsVerticalScrollIndicator={false}
          >
            {props.children}
          </ScrollView>

          {/* Primary/secondary footer band — design canvas FxSheet
              (app-shell.jsx:300-304) renders these with a border-top
              separator + edge-to-edge horizontal padding. */}
          {(props.primary !== undefined || props.secondary !== undefined) ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                columnGap: MOBILE_V2_SPACING.lg,
                // Design FxSheet footer padding: 10px top / 14px bottom /
                // 16px sides + 1px divider.
                paddingTop: MOBILE_V2_SPACING.xl,
                paddingBottom: MOBILE_V2_SPACING["3xl"],
                paddingHorizontal: MOBILE_V2_SPACING["4xl"],
                borderTopWidth: 1,
                borderTopColor: theme.border,
              }}
            >
              {props.secondary}
              {props.primary !== undefined ? (
                <View style={{ flex: 1 }}>{props.primary}</View>
              ) : null}
            </View>
          ) : null}
        </Animated.View>
      </View>
    </View>
  );
}

const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";
// Web sheets open now, oldest first.
const OPEN_WEB_SHEETS: HTMLElement[] = [];

const ABSOLUTE_FILL = {
  position: "absolute" as const,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: MOBILE_V2_BOTTOM_SHEET_OVERLAY_Z_INDEX,
  elevation: MOBILE_V2_BOTTOM_SHEET_OVERLAY_ELEVATION,
} as const;

const BACKDROP_FILL = {
  position: "absolute" as const,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  zIndex: MOBILE_V2_BOTTOM_SHEET_BACKDROP_Z_INDEX,
  elevation: MOBILE_V2_BOTTOM_SHEET_BACKDROP_ELEVATION,
} as const;
