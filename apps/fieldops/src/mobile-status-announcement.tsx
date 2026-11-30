// The one place FieldOps announces status messages (WCAG 2.2 SC 4.1.3, #1277).
// Android reads accessibilityLiveRegion and the web reads aria-live and the role
// (react-native-web 0.21 passes both through). iOS has no live regions, so
// StatusAnnouncer speaks the message itself.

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
 * Its own component, so screens that tests call as plain functions stay hook-free.
 */
export function StatusAnnouncer(props: { readonly message: string }): null {
  const { message } = props;
  React.useEffect(() => {
    if (Platform.OS === "ios" && message !== "") AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
  return null;
}

/** A Text status message: role and live region from its politeness, and announced on iOS. */
export function StatusText(
  props: React.ComponentProps<typeof Text> & { readonly politeness: StatusPoliteness },
): React.ReactElement {
  const { politeness, children, ...rest } = props;
  const message = React.Children.toArray(children)
    .filter((child) => typeof child === "string" || typeof child === "number")
    .join("");
  return (
    <>
      <Text {...rest} {...statusAnnouncementProps(politeness)}>
        {children}
      </Text>
      <StatusAnnouncer message={message} />
    </>
  );
}
