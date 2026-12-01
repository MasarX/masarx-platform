// FieldOps text: React Native Text with one typography rule for Arabic (#1200).
// Arabic letters join, and nonzero letter spacing pulls the joins apart, so a
// run whose own text contains an Arabic letter renders with zero letter
// spacing. Latin text, numbers and Arabic-Indic digits keep their tracking.

import * as React from "react";
import { Text as NativeText } from "react-native";

// Arabic letters and presentation forms; digits and punctuation are left out.
const ARABIC_LETTER = /[ؠ-ٟٮ-ۓە-ۯۺ-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-ﻼ]/;
const NO_LETTER_SPACING = { letterSpacing: 0 } as const;

type NativeTextProps = React.ComponentProps<typeof NativeText>;

/** True when the run's own string children contain an Arabic letter. Nested Text runs check themselves. */
export function hasArabicLetters(children: React.ReactNode): boolean {
  return React.Children.toArray(children).some((child) => typeof child === "string" && ARABIC_LETTER.test(child));
}

/** The style a run renders with: unchanged, or with zero letter spacing when it holds Arabic letters. */
export function resolveFieldOpsTextStyle(
  style: NativeTextProps["style"],
  children: React.ReactNode,
): NativeTextProps["style"] {
  if (!hasArabicLetters(children)) return style;
  // A plain style object stays a plain object, so readers of `style.color` still work.
  return Array.isArray(style) ? [...style, NO_LETTER_SPACING] : { ...(style as object), ...NO_LETTER_SPACING };
}

export function Text(props: NativeTextProps): React.ReactElement {
  return <NativeText {...props} style={resolveFieldOpsTextStyle(props.style, props.children)} />;
}
