// The one place FieldOps announces status messages (WCAG 2.2 SC 4.1.3, #1277).
// Android reads accessibilityLiveRegion and the web reads aria-live and the role
// (react-native-web 0.21 passes both through). iOS has no live regions, so
// StatusAnnouncer speaks the message itself. A new `attempt` repeats an unchanged
// message: the web live region gets a new text node and native speaks it again.

import * as React from "react";
import { AccessibilityInfo, Platform, Text } from "react-native";

/** Errors are assertive; progress, results and notices are polite. */
export type StatusPoliteness = "polite" | "assertive";

/**
 * Role and live region for a status message. React Native's accessibilityRole has no "status", so polite uses `role`.
 * `role: "alert"` keeps the alert role at either politeness (shell toasts); the live region still follows politeness.
 */
export function statusAnnouncementProps(politeness: StatusPoliteness, role?: "alert") {
  return politeness === "assertive" || role === "alert"
    ? ({ accessibilityRole: "alert", accessibilityLiveRegion: politeness } as const)
    : ({ role: "status", accessibilityLiveRegion: "polite" } as const);
}

/**
 * Speaks `message` on iOS once when it appears or changes, never when it clears. Renders nothing.
 * A new `attempt` with the same message speaks it again on iOS and Android, whose live region reads only changed text.
 * Its own component, so screens that tests call as plain functions stay hook-free.
 */
export function StatusAnnouncer(props: { readonly message: string; readonly attempt?: number }): null {
  const { message, attempt } = props;
  const spoken = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    const repeat = spoken.current === message;
    spoken.current = message;
    if (message === "" || (repeat ? Platform.OS === "web" : Platform.OS !== "ios")) return;
    AccessibilityInfo.announceForAccessibility(message);
  }, [message, attempt]);
  return null;
}

/**
 * A Text status message: role and live region from its politeness, and announced on iOS.
 * iOS hears only string and number children, so pass `announcement` when the children include elements.
 */
export function StatusText(
  props: React.ComponentProps<typeof Text> & {
    readonly politeness: StatusPoliteness;
    readonly announcement?: string;
    readonly attempt?: number;
  },
): React.ReactElement {
  const { politeness, announcement, attempt, children, ...rest } = props;
  const parts = React.Children.toArray(children);
  // __DEV__ is read through globalThis because Jest does not define it.
  if (announcement === undefined && Boolean((globalThis as { __DEV__?: unknown }).__DEV__) && parts.some(React.isValidElement)) {
    console.warn("[StatusText] element children are not announced on iOS; pass an announcement prop");
  }
  const message = announcement
    ?? parts.filter((child) => typeof child === "string" || typeof child === "number").join("");
  return (
    <>
      <Text {...rest} {...statusAnnouncementProps(politeness)}>
        {Platform.OS === "web" ? <React.Fragment key={attempt}>{children}</React.Fragment> : children}
      </Text>
      <StatusAnnouncer message={message} attempt={attempt} />
    </>
  );
}
