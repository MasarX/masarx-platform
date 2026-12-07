export interface ConsoleV2PublicAssetsInput {
  webFonts?: {
    preconnectApiOrigin?: unknown;
    preconnectStaticOrigin?: unknown;
    consoleV2StylesheetUrl?: unknown;
  };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function validateBareHttpsOrigin(value: unknown, label: string): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.includes('\\')) {
    throw new Error(`${label} must be a bare HTTPS origin.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a bare HTTPS origin.`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.origin === 'null' ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`${label} must be a bare HTTPS origin.`);
  }
  return parsed.origin;
}

function validateCleanHttpsUrl(value: unknown, label: string): URL {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error(`${label} must be a clean HTTPS URL.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a clean HTTPS URL.`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.origin === 'null' ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new Error(`${label} must be a clean HTTPS URL.`);
  }
  return parsed;
}

export function buildConsoleV2LiveFontsMarkup(
  publicAssets: ConsoleV2PublicAssetsInput,
  stylesheetOverride?: string,
): string {
  const webFonts = publicAssets?.webFonts;
  if (!webFonts || typeof webFonts !== 'object') {
    throw new Error('packages/config/public-assets.json#webFonts must be an object.');
  }
  const preconnectApiOrigin = validateBareHttpsOrigin(
    webFonts.preconnectApiOrigin,
    'packages/config/public-assets.json#webFonts.preconnectApiOrigin',
  );
  const preconnectStaticOrigin = validateBareHttpsOrigin(
    webFonts.preconnectStaticOrigin,
    'packages/config/public-assets.json#webFonts.preconnectStaticOrigin',
  );
  const override = typeof stylesheetOverride === 'string' ? stylesheetOverride.trim() : '';
  const parsedFontStylesheet = override
    ? validateCleanHttpsUrl(override, 'VITE_CONSOLE_V2_FONT_STYLESHEET_URL')
    : validateCleanHttpsUrl(
        webFonts.consoleV2StylesheetUrl,
        'packages/config/public-assets.json#webFonts.consoleV2StylesheetUrl',
      );
  const safeStylesheetHref = escapeHtmlAttr(parsedFontStylesheet.href);

  if (parsedFontStylesheet.origin === preconnectApiOrigin) {
    return [
      `<link rel="preconnect" href="${escapeHtmlAttr(preconnectApiOrigin)}" />`,
      `<link rel="preconnect" href="${escapeHtmlAttr(preconnectStaticOrigin)}" crossorigin />`,
      `<link rel="stylesheet" href="${safeStylesheetHref}" />`,
    ].join('\n    ');
  }

  return [
    `<link rel="preconnect" href="${escapeHtmlAttr(parsedFontStylesheet.origin)}" />`,
    `<link rel="stylesheet" href="${safeStylesheetHref}" />`,
  ].join('\n    ');
}

export function applyConsoleV2LiveFontsHtml(
  html: string,
  options: { seedEnabled: boolean; liveFontsMarkup: string },
): string {
  return html.replace(
    /<!-- live-fonts -->(?:[\s\S]*?<!-- \/live-fonts -->)?/,
    () => (options.seedEnabled ? '' : options.liveFontsMarkup),
  );
}
