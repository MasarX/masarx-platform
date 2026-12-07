// Mobile V2 web fonts — load the configured Geist + Geist Mono families the
// design SSOT uses so the React Native Web build renders typography
// identically to the FieldOps V2 design canvas.
//
// URLs come from the shared `@masarx/config` public-assets config (with optional
// `EXPO_PUBLIC_FIELDOPS_WEB_FONT_STYLESHEET_URL` HTTPS override) rather than
// hard-coded literals.
//
// No-op on native (font loading there is an expo-font concern) and when
// there is no DOM. Idempotent — safe to import from multiple entry points.

import { Platform } from "react-native";
import { WEB_FONTS_PUBLIC_ASSETS } from "@masarx/config";

const STYLESHEET_ID = "mobile-v2-geist-fonts";

function resolveWebFontStylesheetUrl(): string {
  const override =
    typeof process !== "undefined" && process.env
      ? (process.env.EXPO_PUBLIC_FIELDOPS_WEB_FONT_STYLESHEET_URL ?? "").trim()
      : "";
  if (!override || override.includes("\\")) return WEB_FONTS_PUBLIC_ASSETS.fieldopsWebStylesheetUrl;
  try {
    const parsed = new URL(override);
    if (
      parsed.protocol === "https:" &&
      parsed.origin !== "null" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.hash
    ) {
      return parsed.href;
    }
  } catch {
    // Invalid override falls back to the validated shared public-assets config.
  }
  return WEB_FONTS_PUBLIC_ASSETS.fieldopsWebStylesheetUrl;
}

/**
 * Inject the Geist / Geist Mono stylesheet link into <head> on web.
 * Idempotent: a second call is a no-op once the link is present.
 */
export function ensureMobileV2WebFonts(): void {
  if (Platform.OS !== "web") return;
  if (typeof document === "undefined" || document.head === null) return;
  if (document.getElementById(STYLESHEET_ID) !== null) return;

  const stylesheetUrl = resolveWebFontStylesheetUrl();
  const stylesheetOrigin = new URL(stylesheetUrl).origin;

  const preconnectApi = document.createElement("link");
  preconnectApi.rel = "preconnect";
  preconnectApi.href = stylesheetOrigin;
  document.head.appendChild(preconnectApi);

  if (stylesheetOrigin === WEB_FONTS_PUBLIC_ASSETS.preconnectApiOrigin) {
    const preconnectStatic = document.createElement("link");
    preconnectStatic.rel = "preconnect";
    preconnectStatic.href = WEB_FONTS_PUBLIC_ASSETS.preconnectStaticOrigin;
    preconnectStatic.crossOrigin = "anonymous";
    document.head.appendChild(preconnectStatic);
  }

  const stylesheet = document.createElement("link");
  stylesheet.id = STYLESHEET_ID;
  stylesheet.rel = "stylesheet";
  stylesheet.href = stylesheetUrl;
  document.head.appendChild(stylesheet);
}

// Auto-run on import so a bare `import "./mobile-v2-web-fonts"` from an
// app/gallery entry point is enough to register the fonts.
ensureMobileV2WebFonts();
