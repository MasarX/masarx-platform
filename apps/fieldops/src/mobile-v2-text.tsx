// FieldOps text: React Native Text with the typography rules for Arabic.
// - Letter spacing (#1200): Arabic letters join, and nonzero letter spacing
//   pulls the joins apart, so a run whose own text contains an Arabic letter
//   renders with zero letter spacing. Latin text, numbers and Arabic-Indic
//   digits keep their tracking.
// - Monospace (#2143): the monospace stack has no Arabic glyphs, and its
//   fallback spaces joined letters apart, so a monospace run whose own text
//   contains an Arabic word (two or more joined letters) renders in the text
//   font. Only its Latin id and code words (words with a Latin letter, such as
//   "RTO-5521") keep the monospace font, in nested runs; bidi isolates stay in
//   the outer run around them. Numbers in the sentence follow the text font in
//   both digit systems. Single unjoined letters, such as the currency symbol
//   "د.إ", keep the run's font.

// This module loads no "react-native" at run time: each caller passes the Text
// it imports itself, so every file resolves "react-native" (and any test mock
// of it) from its own path, as it did before this wrapper existed.
import * as React from "react";
import type { TextProps as NativeTextProps } from "react-native";

import { MOBILE_V2_FONT_MONO, MOBILE_V2_FONT_SANS } from "./mobile-v2-themes";

// Arabic letters and presentation forms; digits and punctuation are left out.
const ARABIC_LETTER = /[ؠ-ٟٮ-ۓە-ۯۺ-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-ﻼ]/;
// An Arabic word: two Arabic letters in a row, which join.
const ARABIC_WORD = new RegExp(`${ARABIC_LETTER.source}{2}`);
// A word that keeps the monospace font: it holds a Latin letter.
const LATIN_CODE = /[A-Za-z]/;
// Word separators: whitespace, the Arabic letter mark, LRM/RLM and the bidi isolates.
const WORD_SEPARATOR = /([\s\u061c\u200e\u200f\u2066-\u2069]+)/;
const NO_LETTER_SPACING = { letterSpacing: 0 } as const;
const ARABIC_IN_MONO = { letterSpacing: 0, fontFamily: MOBILE_V2_FONT_SANS } as const;
const MONO_FONT = { fontFamily: MOBILE_V2_FONT_MONO } as const;

/** True when the run's own string children contain an Arabic letter. Nested Text runs check themselves. */
export function hasArabicLetters(children: React.ReactNode): boolean {
  return React.Children.toArray(children).some((child) => typeof child === "string" && ARABIC_LETTER.test(child));
}

/** True when the run's own string children contain an Arabic word (two joined letters). */
export function hasArabicWords(children: React.ReactNode): boolean {
  return React.Children.toArray(children).some((child) => typeof child === "string" && ARABIC_WORD.test(child));
}

/** True when the style's last font family (as React Native flattens it) is the monospace stack. */
export function usesFieldOpsMonoFont(style: NativeTextProps["style"]): boolean {
  let family: unknown;
  const visit = (entry: unknown): void => {
    if (Array.isArray(entry)) {
      entry.forEach(visit);
    } else if (entry !== null && typeof entry === "object") {
      const value = (entry as { readonly fontFamily?: unknown }).fontFamily;
      if (value !== undefined) family = value;
    }
  };
  visit(style);
  return family === MOBILE_V2_FONT_MONO;
}

/** True when a monospace run must move its Arabic words to the text font. */
function needsArabicTextFont(style: NativeTextProps["style"], children: React.ReactNode): boolean {
  return hasArabicWords(children) && usesFieldOpsMonoFont(style);
}

/**
 * The style a run renders with: unchanged, or, when it holds Arabic letters,
 * with zero letter spacing, plus the text font in place of the monospace font
 * when it holds an Arabic word.
 */
export function resolveFieldOpsTextStyle(
  style: NativeTextProps["style"],
  children: React.ReactNode,
): NativeTextProps["style"] {
  if (!hasArabicLetters(children)) return style;
  const override = needsArabicTextFont(style, children) ? ARABIC_IN_MONO : NO_LETTER_SPACING;
  // A plain style object stays a plain object, so readers of `style.color` still work.
  return Array.isArray(style) ? [...style, override] : { ...(style as object), ...override };
}

/** The style a text input renders with: the Text rule applied to what it shows (its value, else its placeholder). */
export function resolveFieldOpsInputStyle(
  style: NativeTextProps["style"],
  value: string | undefined,
  placeholder?: string,
): NativeTextProps["style"] {
  return resolveFieldOpsTextStyle(style, value ? value : (placeholder ?? ""));
}

/**
 * The children of a monospace run that holds an Arabic word: Arabic words,
 * numbers, separators and punctuation stay in the run (now in the text font);
 * each Latin id or code word and nested element moves into a nested run that
 * keeps the monospace font. A number child stays its own text node. The parts
 * are passed as positional children, so they need no keys.
 */
export function splitFieldOpsMonoChildren(
  children: React.ReactNode,
  renderMono: (content: React.ReactNode) => React.ReactElement,
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let text = "";
  const flush = (): void => {
    if (text !== "") out.push(text);
    text = "";
  };
  React.Children.toArray(children).forEach((child) => {
    if (typeof child !== "string") {
      flush();
      out.push(typeof child === "number" ? child : renderMono(child));
      return;
    }
    let separator = false;
    // split() with a capturing group alternates words and the separators between them.
    for (const part of child.split(WORD_SEPARATOR)) {
      if (separator || ARABIC_LETTER.test(part) || !LATIN_CODE.test(part)) {
        text += part;
      } else {
        flush();
        out.push(renderMono(part));
      }
      separator = !separator;
    }
  });
  flush();
  return out;
}

// On the web each run takes its direction from its own content, so a Latin name
// would start on the left of an Arabic row. The theme provider sets this
// variable to the screen's reading side; native text already follows it.
export const FIELDOPS_WEB_TEXT_SIDE_VAR = "--fieldops-text-side";
const WEB_TEXT_SIDE = { textAlign: `var(${FIELDOPS_WEB_TEXT_SIDE_VAR}, start)` } as unknown as { readonly textAlign: "auto" };

function withWebTextSide(style: NativeTextProps["style"]): NativeTextProps["style"] {
  if (typeof document === "undefined") return style;
  return Array.isArray(style) ? [WEB_TEXT_SIDE, ...style] : { ...WEB_TEXT_SIDE, ...(style as object) };
}

/** The FieldOps Text: the caller's React Native Text with the Arabic rules applied. */
export function createFieldOpsText(
  NativeText: React.ComponentType<NativeTextProps>,
): (props: NativeTextProps) => React.ReactElement {
  const renderMono = (content: React.ReactNode): React.ReactElement =>
    React.createElement(NativeText, { style: MONO_FONT }, content);
  return function Text(props) {
    const style = withWebTextSide(resolveFieldOpsTextStyle(props.style, props.children));
    if (!needsArabicTextFont(props.style, props.children)) return <NativeText {...props} style={style} />;
    return React.createElement(NativeText, { ...props, style }, ...splitFieldOpsMonoChildren(props.children, renderMono));
  };
}
