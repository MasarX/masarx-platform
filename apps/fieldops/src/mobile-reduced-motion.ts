// The one FieldOps reader of the OS reduced-motion setting (iOS Reduce
// Motion, Android Remove animations, the web prefers-reduced-motion query).
// DESIGN.md section 9: honor reduced motion. Components that animate read it
// here rather than querying AccessibilityInfo themselves.

import * as React from "react";
import { AccessibilityInfo } from "react-native";

/** True while the OS asks for reduced motion; follows live setting changes. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = React.useState<boolean>(false);
  React.useEffect(() => {
    let active = true;
    AccessibilityInfo.isReduceMotionEnabled().then(
      (value) => {
        if (active) setReduced(value);
      },
      // An unreadable setting keeps the default: motion on.
      () => undefined,
    );
    // react-native-web returns no subscription when the browser has no media query support.
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", (value: boolean) => {
      if (active) setReduced(value);
    }) as { remove: () => void } | undefined;
    return () => {
      active = false;
      sub?.remove();
    };
  }, []);
  return reduced;
}
