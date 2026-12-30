// Mobile V2 shell components — FxFrame / FxAppBar / SyncBanner / BottomTabs /
// AppDrawer / ToastHost / ScreenShell. Composed from the Fx primitives kit
// and the shell decision helpers. Uses react-native-safe-area-context for
// real device insets (NO synthetic notch overlay per AGENTS.md Mobile Field
// Ops Policy Contract).

import * as React from "react";
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text as NativeText,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { StatusAnnouncer, statusAnnouncementProps } from "./mobile-status-announcement";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { formatFieldOpsTemplate, getStrings, resolveFieldOpsWorkRoleLabel, resolveLocaleCode, selectFieldOpsPluralForm, type FieldOpsStrings } from "./i18n";
import { MobileErrorBoundary, resolveErrorBoundaryCopy } from "./mobile-error-boundary";
import { FxIcon } from "./mobile-v2-icon";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import {
  FxButton,
  FxChip,
  FxIconButton,
  FxRow,
} from "./mobile-v2-primitives";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_DIMENSIONS,
  MOBILE_V2_RADII,
  MOBILE_V2_SHADOWS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_LETTER_SPACING,
  MOBILE_V2_TYPE_LINE_TIGHT,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";
import {
  composeDrawer,
  resolveAppBarLeadIcon,
  resolveBottomTabs,
  resolveSyncBannerState,
  resolveToastDuration,
  type ToastKind,
} from "./mobile-v2-shell-helpers";
import {
  resolveMobileV2NavigationIcon,
  type MobileV2NavigationItem,
  type MobileV2NavigationSection,
} from "./mobile-v2-navigation";
import { useMobileV2Theme } from "./mobile-v2-theme-context";
import { FIELDOPS_WEB_MODAL_OVERLAY_STYLE, useWebModalFocus } from "./mobile-web-modal-focus";

const Text = createFieldOpsText(NativeText);

// ---------------------------------------------------------------------------
// FxFrame — root container with safe-area-aware padding. Replaces the
// design source's synthetic phone frame; on real devices we trust the OS
// chrome and use safe-area insets only.
// ---------------------------------------------------------------------------

export interface FxFrameProps {
  readonly theme?: MobileV2Theme;
  readonly children: React.ReactNode;
}

export function FxFrame(props: FxFrameProps): React.ReactElement {
  const ctx = useMobileV2ThemeOrFallback();
  const theme = props.theme ?? ctx.theme;
  const insets = useSafeAreaInsets();
  return (
    <View
      testID={`mobile-v2-shell-theme-${ctx.themeKey}`}
      style={{
        flex: 1,
        backgroundColor: theme.bg,
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {props.children}
    </View>
  );
}

// ---------------------------------------------------------------------------
// FxAppBar — top bar with lead icon (driven by resolveAppBarLeadIcon),
// title + optional subtitle, and right-rail slot for actions/chips. Accent
// variant (chrome background) for drawer header etc.
// ---------------------------------------------------------------------------

export interface FxAppBarProps {
  readonly theme?: MobileV2Theme;
  readonly title: string;
  readonly sub?: string;
  readonly onBack?: () => void;
  readonly onMenu?: () => void;
  readonly right?: React.ReactNode;
  readonly accent?: boolean;
  readonly dense?: boolean;
  /**
   * Optional small icon-disk rendered to the left of the title text.
   * Matches the design canvas ScrRoute "truck" tile that prefixes "My
   * route ▾". Implementation: 28×28 surfaceAlt disk with the icon
   * centered.
   *
   * NOTE (audit F10): the Tasks / Route app bar must NOT use this — the
   * design renders the saved-view EMOJI glyph inline with the title (no
   * icon-disk box). Use `titleEmoji` for those screens.
   */
  readonly titleIcon?: import("./mobile-v2-icon-specs").MobileV2IconName;
  /**
   * Optional emoji glyph rendered inline immediately before the title
   * text (NO icon-disk box). Matches the design canvas ScrTasks "⚡ Smart
   * inbox ⌄" / ScrRoute "🛣 My route ⌄" saved-view title (audit F10).
   */
  readonly titleEmoji?: string;
  /**
   * Render a chevron-down glyph immediately after the title so the user
   * can perceive it as a context-switching dropdown (design canvas
   * ScrRoute "My route ▾"). Visual only.
   */
  readonly titleDropdown?: boolean;
  /**
   * When set, the title (+ emoji + chevron) is a pressable that opens
   * the Saved Views sheet — matches the design canvas ScrTasks /
   * ScrRoute `<button>` title (audit F8). Without it the title is a
   * plain non-interactive label.
   */
  readonly onTitlePress?: () => void;
}

export function FxAppBar(props: FxAppBarProps): React.ReactElement {
  const ctx = useMobileV2ThemeOrFallback();
  const theme = props.theme ?? ctx.theme;
  const shellStrings = getStrings(resolveLocaleCode(ctx.locale)).shell;
  const lead = resolveAppBarLeadIcon({
    hasOnBack: typeof props.onBack === "function",
    hasOnMenu: typeof props.onMenu === "function",
  });
  const accent = props.accent === true;
  const fg = accent ? theme.onChrome : theme.ink;
  const subFg = accent ? theme.onChrome : theme.muted;
  const bg = accent ? theme.chrome : theme.surface;
  const borderColor = accent ? theme.chrome : theme.border;
  // design _kit.jsx FxAppBar uses gap:10 between lead/title/right.
  const columnGap = MOBILE_V2_SPACING.xl;

  return (
    <View
      testID={`mobile-v2-appbar-theme-${ctx.themeKey}`}
      style={{
        backgroundColor: bg,
        paddingHorizontal: MOBILE_V2_SPACING["4xl"],
        minHeight: 64,
        paddingVertical: MOBILE_V2_SPACING.lg,
        borderBottomWidth: 1,
        borderBottomColor: borderColor,
        flexDirection: "row",
        alignItems: "center",
        columnGap,
      }}
      accessibilityRole="header"
    >
      {/* #2177: each lead control is a 44x44 box in the 22px glyph slot. It
          grows into the start padding and at most the column gap, so the
          title keeps its place and is never overlapped; the bar row grows
          to the box height with the title centred. */}
      {lead === "arrow-left" ? (
        <FxIconButton
          icon="arrow-left"
          iconSize={22}
          endRoom={columnGap}
          color={fg}
          accessibilityLabel={shellStrings.back}
          onPress={props.onBack}
        />
      ) : lead === "menu" ? (
        <FxIconButton
          icon="menu"
          iconSize={22}
          endRoom={columnGap}
          color={fg}
          accessibilityLabel={shellStrings.openMenu}
          onPress={props.onMenu}
        />
      ) : null}

      {props.titleIcon !== undefined ? (
        <View
          style={{
            width: 28,
            height: 28,
            borderRadius: MOBILE_V2_RADII.iconDisk,
            backgroundColor: accent ? theme.chrome : theme.surfaceAlt,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <FxIcon name={props.titleIcon} size={14} color={fg} />
        </View>
      ) : null}

      <View style={{ flex: 1 }}>
        {(() => {
          // Title row — design ScrTasks / ScrRoute render an inline
          // `{emoji} {name} ⌄` saved-view picker as a <button>. When
          // `onTitlePress` is set the whole row is a pressable.
          const titleRow = (
            <View
              style={{ flexDirection: "row", alignItems: "center", columnGap: MOBILE_V2_SPACING.md }}
            >
              {props.titleEmoji !== undefined ? (
                <Text
                  accessibilityElementsHidden
                  importantForAccessibility="no"
                  {...(typeof Platform !== "undefined" && Platform?.OS === "web" ? ({ "aria-hidden": true } as object) : {})}
                  style={{
                    fontSize: MOBILE_V2_TYPE_SIZES.appBarTitle,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    lineHeight:
                      MOBILE_V2_TYPE_SIZES.appBarTitle * MOBILE_V2_TYPE_LINE_TIGHT,
                  }}
                >
                  {props.titleEmoji}
                </Text>
              ) : null}
              <Text
                style={{
                  color: fg,
                  fontFamily: MOBILE_V2_FONT_SANS,
                  fontSize: MOBILE_V2_TYPE_SIZES.appBarTitle,
                  fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                  letterSpacing: MOBILE_V2_TYPE_LETTER_SPACING.appBarTitle,
                  // design _kit.jsx FxAppBar title sets lineHeight:1.1 —
                  // porting it keeps the app-bar height aligned.
                  lineHeight: MOBILE_V2_TYPE_SIZES.appBarTitle * MOBILE_V2_TYPE_LINE_TIGHT,
                }}
                numberOfLines={1}
              >
                {props.title}
              </Text>
              {typeof Platform !== "undefined" && Platform?.OS === "web" && props.sub !== undefined && props.sub !== ""
                ? React.createElement("br", { "aria-hidden": true, style: { display: "none" } })
                : null}
              {props.titleDropdown === true ? (
                <FxIcon name="chevron-down" size={16} color={fg} />
              ) : null}
            </View>
          );
          const subLine = props.sub !== undefined ? (
            <Text
              style={{
                color: subFg,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontSize: MOBILE_V2_TYPE_SIZES.appBarSubtitle,
                // design _kit.jsx FxAppBar sub sets no fontWeight (→ 400).
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.regular,
                marginTop: 2,
              }}
              numberOfLines={1}
            >
              {props.sub}
            </Text>
          ) : null;
          // #2177: the Saved Views button covers the title and subtitle and is
          // at least MIN_TOUCH_TARGET_PX square, with no hitSlop, so its box
          // stays inside the bar and clear of the lead control. Its name starts
          // with the visible title, then the subtitle, so screen readers still
          // announce both (Design ruling, 8 Dec).
          const viewName =
            props.sub !== undefined && props.sub !== ""
              ? formatFieldOpsTemplate(shellStrings.changeViewWithSub, { title: props.title, sub: props.sub }, ctx.locale)
              : formatFieldOpsTemplate(shellStrings.changeView, { title: props.title }, ctx.locale);
          return props.onTitlePress !== undefined ? (
            <Pressable
              onPress={props.onTitlePress}
              accessibilityRole="button"
              accessibilityLabel={viewName}
              style={{
                alignSelf: "flex-start",
                minWidth: MIN_TOUCH_TARGET_PX,
                minHeight: MIN_TOUCH_TARGET_PX,
                justifyContent: "center",
              }}
            >
              {titleRow}
              {subLine}
            </Pressable>
          ) : (
            <>
              {titleRow}
              {subLine}
            </>
          );
        })()}
      </View>

      {props.right !== undefined ? <View>{props.right}</View> : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// SyncBanner — driven by resolveSyncBannerState. Hidden when queue is empty.
// ---------------------------------------------------------------------------

export interface SyncBannerProps {
  readonly theme?: MobileV2Theme;
  readonly online: boolean;
  readonly syncing: boolean;
  readonly queueCount: number;
  readonly onPress?: () => void;
}

export function SyncBanner(props: SyncBannerProps): React.ReactElement | null {
  const ctx = useMobileV2ThemeOrFallback();
  const theme = props.theme ?? ctx.theme;
  const shellStrings = getStrings(resolveLocaleCode(ctx.locale)).shell;
  const state = resolveSyncBannerState({
    online: props.online,
    syncing: props.syncing,
    queueCount: props.queueCount,
  }, shellStrings, ctx.locale);
  if (!state.visible) return null;
  const bg = state.kind === "syncing" ? theme.infoSoft : theme.warningSoft;
  const fg = state.kind === "syncing" ? theme.info : theme.warning;
  const icon: MobileV2IconName = state.kind === "syncing" ? "sync" : state.kind === "waiting" ? "cloud-up" : "cloud-off";
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={state.label}
      // A live region, not the status role, so the banner stays a button (#1346, SC 4.1.3).
      accessibilityLiveRegion="polite"
      style={{
        backgroundColor: bg,
        minHeight: MIN_TOUCH_TARGET_PX,
        paddingHorizontal: MOBILE_V2_SPACING["4xl"],
        flexDirection: "row",
        alignItems: "center",
        columnGap: MOBILE_V2_SPACING.lg,
      }}
    >
      <StatusAnnouncer message={state.label} />
      <FxIcon name={icon} size={16} color={fg} />
      <Text
        style={{
          color: fg,
          fontFamily: MOBILE_V2_FONT_SANS,
          fontSize: MOBILE_V2_TYPE_SIZES.body,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
          flex: 1,
        }}
      >
        {state.status}
      </Text>
      <Text
        style={{
          color: fg,
          fontFamily: MOBILE_V2_FONT_SANS,
          fontSize: MOBILE_V2_TYPE_SIZES.body,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
        }}
      >
        {state.changes}
      </Text>
      <FxIcon name="chevron-right" size={14} color={fg} />
    </Pressable>
  );
}

// ---------------------------------------------------------------------------
// BottomTabs — role-aware, driven by resolveBottomTabs over filtered
// navigation. Active tab highlighted by accent color.
// ---------------------------------------------------------------------------

export interface BottomTabsProps {
  readonly theme?: MobileV2Theme;
  readonly visibleSections: ReadonlyArray<MobileV2NavigationSection>;
  readonly activeRole: string;
  readonly activeItemId?: string;
  readonly onPressTab: (item: MobileV2NavigationItem) => void;
  readonly maxTabs?: number;
  /**
   * Optional badge counts keyed by tab id (e.g. `{ "mobile-tasks": 13,
   * "mobile-pickups": 5 }`). When > 0, a small accent-toned chip is
   * rendered top-right of the tab icon — matches the design canvas's
   * driver bottom-nav badge contract.
   */
  readonly badges?: Readonly<Record<string, number>>;
}

export function BottomTabs(props: BottomTabsProps): React.ReactElement | null {
  const ctx = useMobileV2ThemeOrFallback();
  const theme = props.theme ?? ctx.theme;
  const shellStrings = getStrings(resolveLocaleCode(ctx.locale)).shell;
  const { tabs } = resolveBottomTabs({
    visibleSections: props.visibleSections,
    activeRole: props.activeRole,
    maxTabs: props.maxTabs,
  });
  if (tabs.length === 0) return null;
  return (
    <View
      style={{
        flexDirection: "row",
        backgroundColor: theme.surface,
        borderTopWidth: 1,
        borderTopColor: theme.borderStrong,
        paddingHorizontal: MOBILE_V2_SPACING.sm,
        paddingVertical: MOBILE_V2_SPACING.md,
      }}
      accessibilityRole="tablist"
    >
      {tabs.map((tab) => {
        const active = tab.id === props.activeItemId;
        const fg = active ? theme.accent : theme.muted;
        const badgeCount = props.badges?.[tab.id] ?? 0;
        // Keep long role-home labels like "Supervisor Home" concise on 390px
        // mobile while preserving the full accessible name (and Label in Name).
        const visibleTabLabel =
          tab.id === "mobile-supervisor-today"
            ? tab.label.replace(/^Supervisor\s+/i, "")
            : tab.label;
        return (
          <Pressable
            key={tab.id}
            onPress={() => props.onPressTab(tab)}
            accessibilityRole="tab"
            accessibilityLabel={
              badgeCount > 0
                ? selectFieldOpsPluralForm(shellStrings, "tabPending", ctx.locale, badgeCount).replace("{label}", () => tab.label).replace("{count}", formatMobileV2Number(badgeCount, ctx.locale))
                : tab.label
            }
            accessibilityState={{ selected: active }}
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 52,
              alignItems: "center",
              justifyContent: "center",
              rowGap: MOBILE_V2_SPACING.sm,
            }}
          >
            <View style={{ position: "relative" }}>
              <FxIcon name={resolveMobileV2NavigationIcon(tab)} size={21} color={fg} />
              {badgeCount > 0 ? (
                <View
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  {...(typeof Platform !== "undefined" && Platform?.OS === "web" ? ({ "aria-hidden": true } as object) : {})}
                  style={{
                    position: "absolute",
                    top: -7,
                    start: 15,
                    minWidth: 18,
                    height: 18,
                    paddingHorizontal: 5,
                    borderRadius: 9,
                    backgroundColor: theme.accent,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      // Design renders the tab badge count in the mono face.
                      color: theme.accentInk,
                      fontFamily: MOBILE_V2_FONT_MONO,
                      fontSize: 11,
                      fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                      lineHeight: 14,
                    }}
                  >
                    {badgeCount > 99 ? `${formatMobileV2Number(99, ctx.locale)}+` : formatMobileV2Number(badgeCount, ctx.locale)}
                  </Text>
                </View>
              ) : null}
            </View>
            <Text
              style={{
                color: fg,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontSize: MOBILE_V2_TYPE_SIZES.chipDense,
                fontWeight: active ? MOBILE_V2_TYPE_WEIGHTS.semibold : MOBILE_V2_TYPE_WEIGHTS.medium,
              }}
              numberOfLines={1}
            >
              {visibleTabLabel}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

// ---------------------------------------------------------------------------
// AppDrawer — modal slide-in panel with role switcher (when >1 role) and
// filtered nav sections. Composed via composeDrawer.
// ---------------------------------------------------------------------------

export interface AppDrawerIdentity {
  readonly name?: string;
  readonly employeeId?: string;
  readonly phone?: string;
}

export interface AppDrawerProps {
  readonly theme?: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly identity: AppDrawerIdentity;
  readonly availableRoles: ReadonlyArray<string>;
  readonly activeRole: string;
  readonly onSelectRole: (role: string) => void;
  readonly allSections: ReadonlyArray<MobileV2NavigationSection>;
  readonly capabilities: ReadonlyArray<string>;
  readonly onSelectItem: (item: MobileV2NavigationItem) => void;
  readonly onSignOut?: () => void;
}

export function AppDrawer(props: AppDrawerProps): React.ReactElement | null {
  const ctx = useMobileV2ThemeOrFallback();
  const theme = props.theme ?? ctx.theme;
  const localeCode = resolveLocaleCode(ctx.locale);
  const strings = getStrings(localeCode);
  const { onClose, onSelectItem, onSelectRole, onSignOut } = props;
  const isWeb = Platform.OS === "web";
  const { panelRef, suppressRestoreFocus, allowRestoreFocus } = useWebModalFocus<React.ComponentRef<typeof View>>({
    visible: isWeb && props.visible,
    onClose,
  });
  const handleClose = React.useCallback(() => {
    allowRestoreFocus();
    onClose();
  }, [allowRestoreFocus, onClose]);
  const composition = composeDrawer({
    allSections: props.allSections,
    context: { activeRole: props.activeRole, capabilities: props.capabilities },
  });
  if (isWeb && !props.visible) {
    return null;
  }
  const drawerContent = (
      <View style={{ flex: 1, flexDirection: "row" }}>
        <View
          ref={isWeb ? panelRef : undefined}
          focusable={isWeb ? false : undefined}
          style={{
            width: "82%",
            maxWidth: 360,
            backgroundColor: theme.surface,
            ...MOBILE_V2_SHADOWS.drawer,
          }}
        >
          {/* Identity header on chrome */}
          <View
            style={{
              backgroundColor: theme.chrome,
              padding: MOBILE_V2_SPACING["4xl"],
              rowGap: MOBILE_V2_SPACING.sm,
            }}
          >
            <Text
              style={{
                color: theme.onChrome,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontSize: MOBILE_V2_TYPE_SIZES.appBarTitle,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
              }}
            >
              {props.identity.name ?? strings.shell.appName}
            </Text>
            {props.identity.employeeId !== undefined ? (
              <Text
                style={{
                  color: theme.onChrome,
                  fontFamily: MOBILE_V2_FONT_MONO,
                  fontSize: MOBILE_V2_TYPE_SIZES.chip,
                  opacity: 0.85,
                }}
              >
                {props.identity.employeeId}
              </Text>
            ) : null}
          </View>

          <ScrollView style={{ flex: 1 }}>
            {/* Role switcher when user has multiple roles */}
            {props.availableRoles.length > 1 ? (
              <View
                style={{
                  padding: MOBILE_V2_SPACING["4xl"],
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: theme.border,
                  rowGap: MOBILE_V2_SPACING.lg,
                }}
              >
                <Text
                  style={{
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontSize: MOBILE_V2_TYPE_SIZES.sectionHead,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    letterSpacing: MOBILE_V2_TYPE_LETTER_SPACING.sectionHead,
                    textTransform: "uppercase",
                  }}
                >
                  {strings.shell.activeRole}
                </Text>
                <FxRow gap={MOBILE_V2_SPACING.md} wrap>
                  {props.availableRoles.map((role) => {
                    // #1288: the chip and its accessible name show the catalog label; switching still sends the key.
                    const roleLabel = resolveFieldOpsWorkRoleLabel(role, localeCode);
                    const selected = role === props.activeRole;
                    // The chip gets the label as text, so an Arabic label keeps its own direction.
                    return (
                      <Pressable
                        key={role}
                        onPress={() => {
                          suppressRestoreFocus();
                          onSelectRole(role);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={strings.more.switchRole.replace("{role}", () => roleLabel)}
                        accessibilityState={{ selected }}
                        style={{ minHeight: MIN_TOUCH_TARGET_PX, justifyContent: "center" }}
                      >
                        <FxChip theme={theme} tone={selected ? "accent" : "neutral"}>
                          {roleLabel}
                        </FxChip>
                      </Pressable>
                    );
                  })}
                </FxRow>
              </View>
            ) : null}

            {/* Sections */}
            {composition.sections.map((section) => (
              <View
                key={section.id}
                style={{
                  paddingHorizontal: MOBILE_V2_SPACING["4xl"],
                  paddingVertical: MOBILE_V2_SPACING["2xl"],
                }}
              >
                <Text
                  style={{
                    color: theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontSize: MOBILE_V2_TYPE_SIZES.sectionHead,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                    letterSpacing: MOBILE_V2_TYPE_LETTER_SPACING.sectionHead,
                    textTransform: "uppercase",
                  }}
                >
                  {section.label}
                </Text>
                {section.items.map((item) => (
                  <Pressable
                    key={item.id}
                    testID={`mobile-v2-menu-${item.id}`}
                    onPress={() => {
                      suppressRestoreFocus();
                      onSelectItem(item);
                    }}
                    accessibilityRole="link"
                    accessibilityLabel={item.label}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      columnGap: MOBILE_V2_SPACING["2xl"],
                      minHeight: MIN_TOUCH_TARGET_PX,
                    }}
                  >
                    <FxIcon name={resolveMobileV2NavigationIcon(item)} size={20} color={theme.ink} />
                    <Text
                      style={{
                        flex: 1,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
                      }}
                    >
                      {item.label}
                    </Text>
                    <FxIcon name="chevron-right" size={16} color={theme.mutedSoft} />
                  </Pressable>
                ))}
              </View>
            ))}

            {/* Sign out */}
            {onSignOut !== undefined ? (
              <View
                style={{
                  padding: MOBILE_V2_SPACING["4xl"],
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: theme.border,
                }}
              >
                <FxButton
                  theme={theme}
                  variant="ghost"
                  full
                  onPress={() => {
                    suppressRestoreFocus();
                    onSignOut();
                  }}
                  icon="logout"
                >
                  {strings.more.signOut}
                </FxButton>
              </View>
            ) : null}
          </ScrollView>
        </View>

        {/* Scrim */}
        <Pressable
          style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.5)" }}
          onPress={handleClose}
          accessibilityRole="button"
          accessibilityLabel={strings.shell.closeMenu}
        />
      </View>
  );
  if (isWeb) {
    return (
      <View
        {...({ role: "dialog", "aria-modal": true } as object)}
        accessibilityLabel={strings.shell.menuToggle}
        style={FIELDOPS_WEB_MODAL_OVERLAY_STYLE}
      >
        {drawerContent}
      </View>
    );
  }
  return (
    <Modal
      visible={props.visible}
      transparent
      animationType="slide"
      onRequestClose={handleClose}
    >
      {drawerContent}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// ToastHost — single floating toast with auto-dismiss timer
// ---------------------------------------------------------------------------

export interface ToastDescriptor {
  readonly id: string;
  readonly message: string;
  readonly kind?: ToastKind;
  readonly durationMs?: number;
}

export interface ToastHostProps {
  readonly theme?: MobileV2Theme;
  readonly toast: ToastDescriptor | null;
  readonly onDismiss: () => void;
  /** Offset from the top of the content container (e.g. clear a child screen's own AppBar). */
  readonly topOffset?: number;
}

export function ToastHost(props: ToastHostProps): React.ReactElement | null {
  const ctx = useMobileV2ThemeOrFallback();
  const theme = props.theme ?? ctx.theme;
  // Screens pass a new handler on every render; the running timer must survive that.
  const dismiss = React.useRef(props.onDismiss);
  React.useEffect(() => {
    dismiss.current = props.onDismiss;
  }, [props.onDismiss]);
  React.useEffect(() => {
    if (props.toast === null) return;
    const duration = resolveToastDuration({
      kind: props.toast.kind,
      durationMs: props.toast.durationMs,
    });
    const timer = setTimeout(() => dismiss.current(), duration);
    return () => clearTimeout(timer);
  }, [props.toast]);
  if (props.toast === null) return null;
  const kind: ToastKind = props.toast.kind ?? "info";
  const palette = (() => {
    switch (kind) {
      case "success":
        return { bg: theme.successSoft, fg: theme.success, icon: "check" as const };
      case "warning":
        return { bg: theme.warningSoft, fg: theme.warning, icon: "alert" as const };
      case "danger":
        return { bg: theme.dangerSoft, fg: theme.danger, icon: "alert" as const };
      case "info":
      default:
        return { bg: theme.infoSoft, fg: theme.info, icon: "info" as const };
    }
  })();
  return (
    <View
      pointerEvents="none"
      style={{
        position: "absolute",
        // Top of the content area: sticky actions sit at the bottom, and a
        // toast there covered "Start delivery" and "Can't deliver". When a
        // child renders its own header (hideAppBar), topOffset clears it.
        top: props.topOffset ?? MOBILE_V2_SPACING.lg,
        insetInlineStart: MOBILE_V2_SPACING["4xl"],
        insetInlineEnd: MOBILE_V2_SPACING["4xl"],
        // The soft tones are see-through in the dark themes.
        backgroundColor: theme.bg,
        borderRadius: MOBILE_V2_RADII.card,
      }}
    >
      <View
        style={{
          backgroundColor: palette.bg,
          borderRadius: MOBILE_V2_RADII.card,
          padding: MOBILE_V2_SPACING["3xl"],
          flexDirection: "row",
          alignItems: "center",
          columnGap: MOBILE_V2_SPACING["2xl"],
          ...MOBILE_V2_SHADOWS.toast,
          borderWidth: 1,
          borderColor: palette.fg,
        }}
        {...statusAnnouncementProps(kind === "danger" ? "assertive" : "polite", "alert")}
      >
        <FxIcon name={palette.icon} size={18} color={palette.fg} />
        <Text
          style={{
            flex: 1,
            color: palette.fg,
            fontFamily: MOBILE_V2_FONT_SANS,
            fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
          }}
        >
          {props.toast.message}
        </Text>
        <StatusAnnouncer message={props.toast.message} />
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// MobileV2ContextHeader — compact field-execution context strip showing
// tenant brand/organization, connectivity state, allow-listed policy notices,
// and direct support access. Rendered only for field-execution roles (#3006).
// ---------------------------------------------------------------------------

export type MobileV2PolicyNoticeCode = "policy_updated" | "policy_unavailable";

const MOBILE_V2_DRIVER_CONTEXT_ROLES = new Set(["driver", "rider", "loader"]);
const MOBILE_V2_CONTEXT_ORG_MAX_LENGTH = 80;

export function isMobileV2DriverContextRole(role: string | null | undefined): boolean {
  if (typeof role !== "string") return false;
  return MOBILE_V2_DRIVER_CONTEXT_ROLES.has(role.trim().toLowerCase());
}

export function resolveMobileV2PolicyNoticeCode(policyRow: unknown): MobileV2PolicyNoticeCode | null {
  if (typeof policyRow !== "object" || policyRow === null) return null;
  const record = policyRow as Readonly<Record<string, unknown>>;
  const nested =
    typeof record.value === "object" && record.value !== null
      ? (record.value as Readonly<Record<string, unknown>>)
      : null;
  const raw = nested?.notice_code ?? record.notice_code;
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "policy_updated" || normalized === "policy_unavailable") {
    return normalized;
  }
  return null;
}

export interface MobileV2ContextOrganizationInput {
  readonly brandName?: string | null;
  readonly organizationName?: string | null;
}

export function resolveMobileV2ContextOrganizationName(
  input: MobileV2ContextOrganizationInput,
  strings: Pick<FieldOpsStrings, "shell"> = getStrings("en"),
): string {
  const brand = typeof input.brandName === "string" ? input.brandName.trim() : "";
  const org = typeof input.organizationName === "string" ? input.organizationName.trim() : "";
  const candidate = (brand || org).replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!candidate) return strings.shell.organizationFallback;
  if (candidate.length <= MOBILE_V2_CONTEXT_ORG_MAX_LENGTH) return candidate;
  return `${candidate.slice(0, MOBILE_V2_CONTEXT_ORG_MAX_LENGTH - 1)}…`;
}

export interface MobileV2ContextHeaderProps {
  readonly theme?: MobileV2Theme;
  readonly brandName?: string | null;
  readonly organizationName?: string | null;
  readonly role?: string | null;
  readonly online: boolean;
  readonly policyNoticeCode?: MobileV2PolicyNoticeCode | null;
  readonly onSupport?: () => void;
}

export function MobileV2ContextHeader(props: MobileV2ContextHeaderProps): React.ReactElement | null {
  const ctx = useMobileV2ThemeOrFallback();
  if (!isMobileV2DriverContextRole(props.role)) return null;
  const theme = props.theme ?? ctx.theme;
  const localeCode = resolveLocaleCode(ctx.locale);
  const strings = getStrings(localeCode);
  const organizationLabel = resolveMobileV2ContextOrganizationName(
    { brandName: props.brandName, organizationName: props.organizationName },
    strings,
  );
  const connectivityLabel = props.online ? strings.shell.online : strings.shell.offline;
  const connectivityTone = props.online ? "success" : "warning";
  const policyText =
    props.policyNoticeCode === "policy_unavailable"
      ? strings.shell.policyUnavailable
      : props.policyNoticeCode === "policy_updated"
        ? strings.shell.policyUpdated
        : null;
  const policyBg =
    props.policyNoticeCode === "policy_unavailable" ? theme.warningSoft : theme.infoSoft;
  const policyFg =
    props.policyNoticeCode === "policy_unavailable" ? theme.warning : theme.info;
  const policyIcon: MobileV2IconName =
    props.policyNoticeCode === "policy_unavailable" ? "alert" : "info";

  return (
    <View
      testID="mobile-v2-context-header"
      {...(typeof Platform !== "undefined" && Platform?.OS === "web"
        ? ({ dir: ctx.direction } as object)
        : {})}
      style={{
        direction: ctx.direction,
        backgroundColor: theme.surfaceAlt,
        borderBottomWidth: 1,
        borderBottomColor: theme.border,
        paddingHorizontal: MOBILE_V2_SPACING["4xl"],
        paddingVertical: MOBILE_V2_SPACING.sm,
        rowGap: MOBILE_V2_SPACING.sm,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          columnGap: MOBILE_V2_SPACING.lg,
        }}
      >
        <View
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            columnGap: MOBILE_V2_SPACING.md,
          }}
        >
          <FxIcon name="building" size={14} color={theme.muted} />
          <Text
            testID="mobile-v2-context-brand"
            numberOfLines={1}
            style={{
              flex: 1,
              color: theme.ink,
              fontFamily: MOBILE_V2_FONT_SANS,
              fontSize: MOBILE_V2_TYPE_SIZES.chip,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            }}
          >
            {organizationLabel}
          </Text>
        </View>

        <View
          testID="mobile-v2-context-connectivity"
          accessible
          accessibilityLabel={connectivityLabel}
        >
          <FxChip
            theme={theme}
            tone={connectivityTone}
            icon={props.online ? "cloud-check" : "wifi-off"}
            dense
          >
            {connectivityLabel}
          </FxChip>
        </View>

        {props.onSupport !== undefined ? (
          <FxIconButton
            testID="mobile-v2-context-support"
            icon="message"
            iconSize={18}
            slot={MOBILE_V2_DIMENSIONS.appBarActionSlot}
            color={theme.ink}
            accessibilityLabel={strings.shell.support}
            onPress={props.onSupport}
          />
        ) : null}
      </View>

      {policyText !== null ? (
        <View
          testID="mobile-v2-context-policy"
          accessibilityLiveRegion="polite"
          accessibilityLabel={`${strings.shell.policyNotice}: ${policyText}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            columnGap: MOBILE_V2_SPACING.md,
            backgroundColor: policyBg,
            borderRadius: MOBILE_V2_RADII.tile,
            paddingHorizontal: MOBILE_V2_SPACING.lg,
            paddingVertical: MOBILE_V2_SPACING.sm,
          }}
        >
          <FxIcon name={policyIcon} size={14} color={policyFg} />
          <Text
            style={{
              flex: 1,
              color: policyFg,
              fontFamily: MOBILE_V2_FONT_SANS,
              fontSize: MOBILE_V2_TYPE_SIZES.chip,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.medium,
            }}
          >
            {policyText}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// ScreenShell — composes context header + AppBar + sync banner + content +
// bottom tabs inside an FxFrame. Tabs hidden when not provided.
// ---------------------------------------------------------------------------

export interface ScreenShellProps {
  readonly title: string;
  readonly sub?: string;
  readonly onBack?: () => void;
  readonly onMenu?: () => void;
  readonly right?: React.ReactNode;
  readonly accent?: boolean;
  /** Forwarded to FxAppBar.titleIcon — small icon-disk left of title. */
  readonly titleIcon?: import("./mobile-v2-icon-specs").MobileV2IconName;
  /** Forwarded to FxAppBar.titleEmoji — inline emoji glyph before title. */
  readonly titleEmoji?: string;
  /** Forwarded to FxAppBar.titleDropdown — chevron-down after title. */
  readonly titleDropdown?: boolean;
  /** Forwarded to FxAppBar.onTitlePress — opens the Saved Views sheet. */
  readonly onTitlePress?: () => void;
  /**
   * Suppresses the shell's own FxAppBar. Used when the active screen
   * renders its own header (e.g. the POD wizard's per-step app-bar) so the
   * shell does not stack a second header above it.
   */
  readonly hideAppBar?: boolean;
  /** For a step-by-step screen with its own main button, such as the delivery steps. */
  readonly hideTabs?: boolean;
  /** Compact driver/rider/loader context strip above the app bar (#3006). */
  readonly contextHeader?: Omit<MobileV2ContextHeaderProps, "theme"> | null;

  readonly online?: boolean;
  readonly syncing?: boolean;
  readonly queueCount?: number;
  readonly onSyncPress?: () => void;

  readonly tabs?: {
    readonly visibleSections: ReadonlyArray<MobileV2NavigationSection>;
    readonly activeRole: string;
    readonly activeItemId?: string;
    readonly onPressTab: (item: MobileV2NavigationItem) => void;
    readonly maxTabs?: number;
    readonly badges?: Readonly<Record<string, number>>;
  };

  readonly toast?: ToastDescriptor | null;
  readonly onDismissToast?: () => void;

  readonly children: React.ReactNode;
}

export function ScreenShell(props: ScreenShellProps): React.ReactElement {
  const ctx = useMobileV2ThemeOrFallback();
  return (
    <FxFrame theme={ctx.theme}>
      {props.contextHeader != null ? (
        <MobileV2ContextHeader theme={ctx.theme} {...props.contextHeader} />
      ) : null}
      {props.hideAppBar === true ? null : (
        <FxAppBar
          theme={ctx.theme}
          title={props.title}
          sub={props.sub}
          onBack={props.onBack}
          onMenu={props.onMenu}
          right={props.right}
          accent={props.accent}
          titleIcon={props.titleIcon}
          titleEmoji={props.titleEmoji}
          titleDropdown={props.titleDropdown}
          onTitlePress={props.onTitlePress}
        />
      )}
      <SyncBanner
        theme={ctx.theme}
        online={props.online ?? true}
        syncing={props.syncing ?? false}
        queueCount={props.queueCount ?? 0}
        onPress={props.onSyncPress}
      />
      <View style={{ flex: 1, backgroundColor: ctx.theme.bg }}>
        <MobileErrorBoundary
          locale={ctx.locale}
          resetKey={`${props.tabs?.activeItemId ?? ""}:${props.title}`}
          fallback={({ retry, category }) => {
            const copy = resolveErrorBoundaryCopy(category, ctx.locale);
            return (
              <View
                testID="mobile-v2-screen-error-boundary"
                {...statusAnnouncementProps("assertive")}
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  padding: MOBILE_V2_SPACING["6xl"],
                  rowGap: MOBILE_V2_SPACING.lg,
                  backgroundColor: ctx.theme.bg,
                }}
              >
                <FxIcon name="alert" size={28} color={ctx.theme.danger} />
                <Text
                  style={{
                    color: ctx.theme.ink,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontSize: MOBILE_V2_TYPE_SIZES.appBarTitle,
                    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                    textAlign: "center",
                  }}
                >
                  {copy.title}
                </Text>
                <Text
                  style={{
                    color: ctx.theme.muted,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontSize: MOBILE_V2_TYPE_SIZES.body,
                    textAlign: "center",
                  }}
                >
                  {copy.body}
                </Text>
                <StatusAnnouncer message={`${copy.title} ${copy.body}`} />
                <FxButton
                  theme={ctx.theme}
                  variant="primary"
                  onPress={retry}
                  accessibilityLabel={copy.tryAgain}
                  testID="mobile-v2-screen-error-retry"
                >
                  {copy.tryAgain}
                </FxButton>
              </View>
            );
          }}
        >
          {props.children}
        </MobileErrorBoundary>
        {props.toast !== undefined && props.onDismissToast !== undefined ? (
          <ToastHost
            theme={ctx.theme}
            toast={props.toast}
            onDismiss={props.onDismissToast}
            topOffset={props.hideAppBar === true ? 64 + MOBILE_V2_SPACING.lg : MOBILE_V2_SPACING.lg}
          />
        ) : null}
      </View>
      {props.tabs !== undefined && props.hideTabs !== true ? (
        <BottomTabs
          theme={ctx.theme}
          visibleSections={props.tabs.visibleSections}
          activeRole={props.tabs.activeRole}
          activeItemId={props.tabs.activeItemId}
          onPressTab={props.tabs.onPressTab}
          maxTabs={props.tabs.maxTabs}
          badges={props.tabs.badges}
        />
      ) : null}
    </FxFrame>
  );
}

// ---------------------------------------------------------------------------
// Internal — returns provider context value or a safe fallback (hivis theme).
// Allows the shell to render outside a provider in early demo / preview
// surfaces without throwing.
// ---------------------------------------------------------------------------

function useMobileV2ThemeOrFallback() {
  // Lazy-import the optional hook to avoid circular import surface.
  // Provider returns frozen tokens; outside provider we synthesize a safe
  // value so the shell never crashes during boot.
  try {
    return useMobileV2Theme();
  } catch {
    // We import the same module that the hook lives in; fall back to the
    // hivis theme via direct require so that outside-provider usage remains
    // safe (e.g. early splash screen before the provider mounts).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const themesModule = require("./mobile-v2-themes") as typeof import("./mobile-v2-themes");
    const prefsModule = require("./mobile-v2-display-prefs") as typeof import("./mobile-v2-display-prefs");
    return {
      isHydrated: false,
      themeKey: themesModule.MOBILE_V2_DEFAULT_THEME,
      theme: themesModule.MOBILE_V2_THEMES[themesModule.MOBILE_V2_DEFAULT_THEME],
      prefs: prefsModule.MOBILE_V2_DEFAULT_DISPLAY_PREFS,
      locale: prefsModule.MOBILE_V2_DEFAULT_DISPLAY_PREFS.locale,
      direction: prefsModule.MOBILE_V2_DEFAULT_DISPLAY_PREFS.direction,
      density: prefsModule.MOBILE_V2_DEFAULT_DISPLAY_PREFS.density,
      setTheme: () => {
        // no-op outside provider
      },
      setLocale: () => {
        // no-op outside provider
      },
      setDensity: () => {
        // no-op outside provider
      },
      reload: async () => {
        // no-op outside provider
      },
    };
  }
}

// Avoid unused-import warning for LayoutChangeEvent in some downstream uses.
export type FxFrameLayoutEvent = LayoutChangeEvent;
export const FX_PLATFORM = Platform.OS;
