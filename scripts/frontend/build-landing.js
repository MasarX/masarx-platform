#!/usr/bin/env node
/* eslint-disable no-console */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const esbuild = require("esbuild");
const { loadEnv } = require("../utils/load-env");
const { parseFlagArgs } = require("../utils/cli-args");
const { hostedUrlProblem, isHostedRelease, validatePublicBuildConfig } = require("../ops/vercel/validate-build");
const { readSharedUiTokenCss } = require("./landing-shared-tokens");
const PUBLIC_ASSETS = require("../../packages/config/public-assets.json");

const DEV_ROBOTS = "noindex, nofollow";
const DEV_ROBOTS_META = `<meta name="robots" content="${DEV_ROBOTS}">`;

function minify(source, loader, sourcefile) {
  return esbuild.transformSync(source, { loader, minify: true, charset: "utf8", sourcefile }).code;
}

function sha8(input) {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 8);
}

function normalizeAbsoluteUrl(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  const parsed = new URL(trimmed);
  const normalized = String(parsed.origin + parsed.pathname);
  return normalized.length > 1 ? normalized.replace(/\/+$/g, "") : normalized;
}

function normalizePathOrAbsoluteUrl(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) {
    return trimmed.length > 1 ? trimmed.replace(/\/+$/g, "") : trimmed;
  }
  return normalizeAbsoluteUrl(trimmed);
}

function normalizeContactEndpoint(value) {
  return normalizePathOrAbsoluteUrl(value);
}

function httpOrigin(value) {
  try {
    const url = new URL(value);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.origin;
  } catch {
    // URL parser errors can contain the configured URL.
  }
  return "";
}

function validateIntakeEndpoints(supabaseUrl, endpoints) {
  const origin = httpOrigin(supabaseUrl);
  if (!origin) throw new Error("NEXT_PUBLIC_SUPABASE_URL must be an absolute HTTP(S) URL for Landing intake.");

  for (const [name, value] of Object.entries(endpoints)) {
    if (value?.trim() && httpOrigin(value) !== origin) {
      throw new Error(`${name} must use the NEXT_PUBLIC_SUPABASE_URL origin.`);
    }
  }
}

function endpointPathname(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = trimmed.startsWith("/")
      ? new URL(trimmed, "https://landing.local")
      : new URL(trimmed);
    return parsed.pathname.replace(/\/+$/g, "");
  } catch {
    return trimmed.split(/[?#]/)[0].replace(/\/+$/g, "");
  }
}

function isMarketingLeadIntakeEndpoint(value) {
  return /(^|\/)marketing-lead-intake$/.test(endpointPathname(value));
}

function isTenantSignupIntakeEndpoint(value) {
  return /(^|\/)tenant-signup-intake$/.test(endpointPathname(value));
}

function isLocalSiteUrl(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return false;
  try {
    const hostname = new URL(trimmed).hostname.toLowerCase();
    return (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "127.0.0.1" ||
      hostname === "[::1]" ||
      hostname === "::1"
    );
  } catch {
    return false;
  }
}

// Staging and production must not publish a site with local addresses or without working form protection.
function validateHostedLandingConfig(env) {
  const fallbackKey = String(env.SUPABASE_ANON_KEY || "").trim();
  const explicitEnvFile = Boolean(String(env.ENV_FILE || "").trim());
  if (isHostedRelease(env) && fallbackKey && !String(env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim() && !explicitEnvFile) {
    // Validate the rejected value only to produce the same actionable key
    // classification, then refuse the generic alias for hosted artifacts.
    validatePublicBuildConfig(
      { ...env, NEXT_PUBLIC_SUPABASE_ANON_KEY: fallbackKey },
      { keyRequired: false, optionalUrls: ["LANDING_APP_URL", "LANDING_DOCS_URL", "LANDING_PORTAL_URL"] },
    );
    throw new Error("NEXT_PUBLIC_SUPABASE_ANON_KEY is required; SUPABASE_ANON_KEY is local/CI-only.");
  }
  // Hosted builds publish only the explicit public key. A generic SUPABASE_*
  // variable can belong to another workspace and is local/CI compatibility only.
  validatePublicBuildConfig(
    !isHostedRelease(env) || explicitEnvFile
      ? { ...env, NEXT_PUBLIC_SUPABASE_ANON_KEY: env.NEXT_PUBLIC_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY }
      : env,
    { keyRequired: false, optionalUrls: ["LANDING_APP_URL", "LANDING_DOCS_URL", "LANDING_PORTAL_URL"] },
  );
  if (!isHostedRelease(env)) return;
  const siteUrlProblem = hostedUrlProblem(env.LANDING_SITE_URL);
  if (siteUrlProblem) throw new Error(`LANDING_SITE_URL ${siteUrlProblem}.`);
  const siteKey = String(env.LANDING_TURNSTILE_SITE_KEY || "").trim();
  if (!siteKey || /^[123]x0{10,}[A-F]{2}$/.test(siteKey)) {
    throw new Error("LANDING_TURNSTILE_SITE_KEY must be a real Turnstile site key, not empty or a Cloudflare test key.");
  }
}

function isLocalLandingContactEndpoint(value) {
  return endpointPathname(value) === "/__landing-contact";
}

function isLocalTenantSignupEndpoint(value) {
  return endpointPathname(value) === "/__tenant-signup";
}

function validateLandingRuntimeEndpoints({
  siteUrl,
  contactEndpoint,
  tenantSignupEndpoint,
}) {
  const allowLocalPreviewMocks = isLocalSiteUrl(siteUrl);

  if (!contactEndpoint) {
    throw new Error(
      "LANDING_CONTACT_ENDPOINT is required for landing builds and must point to the marketing-lead-intake intake endpoint (.../marketing-lead-intake)."
    );
  }

  if (!tenantSignupEndpoint) {
    throw new Error(
      "LANDING_TENANT_SIGNUP_ENDPOINT is required for landing builds and must point to the tenant-signup-intake intake endpoint (.../tenant-signup-intake)."
    );
  }

  if (
    !isMarketingLeadIntakeEndpoint(contactEndpoint) &&
    !(allowLocalPreviewMocks && isLocalLandingContactEndpoint(contactEndpoint))
  ) {
    throw new Error(
      "LANDING_CONTACT_ENDPOINT must point to the marketing-lead-intake intake endpoint (.../marketing-lead-intake)."
    );
  }

  if (
    !isTenantSignupIntakeEndpoint(tenantSignupEndpoint) &&
    !(allowLocalPreviewMocks && isLocalTenantSignupEndpoint(tenantSignupEndpoint))
  ) {
    throw new Error(
      "LANDING_TENANT_SIGNUP_ENDPOINT must point to the tenant-signup-intake intake endpoint (.../tenant-signup-intake)."
    );
  }

  if (contactEndpoint === tenantSignupEndpoint) {
    throw new Error(
      "LANDING_TENANT_SIGNUP_ENDPOINT must point to tenant-signup-intake and must not reuse LANDING_CONTACT_ENDPOINT."
    );
  }
}

function normalizeBasePath(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/g, "");
}

function resolveAssetBasePath(siteUrl) {
  if (!siteUrl) return "/";
  try {
    const parsed = new URL(siteUrl);
    return normalizeBasePath(parsed.pathname || "/");
  } catch {
    return "/";
  }
}

function joinUrlPath(basePath, fileName) {
  const base = normalizeBasePath(basePath);
  const leaf = String(fileName || "").replace(/^\/+/, "");
  if (!leaf) return base;
  return base === "/" ? `/${leaf}` : `${base}/${leaf}`;
}

function readText(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function writeFile(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/"/g, "&quot;");
}

function setTagAttribute(tagSource, attrName, attrValue) {
  const value = escapeAttr(attrValue);
  const attrPattern = new RegExp(`\\s${attrName}="[^"]*"`, "i");
  if (attrPattern.test(tagSource)) {
    return tagSource.replace(attrPattern, ` ${attrName}="${value}"`);
  }
  return tagSource.replace(/\s*(\/?>)\s*$/, ` ${attrName}="${value}"$1`);
}

function extractLandingConfig(contentSource) {
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(contentSource, sandbox, { filename: "landing-content.js" });
  const cfg = sandbox.window.MASARX_LANDING;
  if (!cfg || typeof cfg !== "object") {
    throw new Error("Landing content did not set window.MASARX_LANDING");
  }
  return cfg;
}

function i18nKeysInHtml(html) {
  return new Set([...html.matchAll(/\sdata-i18n(?:-[a-z]+)?="([^"]+)"/g)].map((match) => match[1]));
}

// Each page ships only its own text, in both languages, so the language toggle stays instant.
// app.js builds some keys from a prefix, so a key is dropped only when its page cannot use it:
// tracking text on the home and driver pages, and driver or home-only text on the tracking page.
function pageI18n({ i18n, homeHtml, trackHtml, appSource }) {
  const homeKeys = i18nKeysInHtml(homeHtml);
  const trackKeys = i18nKeysInHtml(trackHtml);
  const pick = (keep) => Object.fromEntries(Object.entries(i18n).filter(([key]) => keep(key)));
  return {
    home: pick((key) => homeKeys.has(key) || !key.startsWith("track_")),
    track: pick((key) => trackKeys.has(key) ||
      !(/^drivers?_/.test(key) || (homeKeys.has(key) && !appSource.includes(key)))),
  };
}

function resolveI18nText(i18n, key, lang) {
  const entry = i18n && i18n[key];
  if (!entry || typeof entry !== "object") return "";
  const raw = entry[lang] ?? entry.en ?? "";
  return String(raw);
}

function applyStaticI18n(html, i18n, lang) {
  let out = html;

  out = out.replace(
    /(<([a-zA-Z0-9]+)[^>]*\sdata-i18n="([^"]+)"[^>]*>)([\s\S]*?)(<\/\2>)/g,
    (match, open, tagName, key, inner, close) => {
      const value = resolveI18nText(i18n, key, lang);
      if (!value) return match;
      return `${open}${escapeHtml(value)}${close}`;
    }
  );

  out = out.replace(
    /<meta[^>]*\sdata-i18n-meta="([^"]+)"[^>]*>/g,
    (match, key) => {
      const value = resolveI18nText(i18n, key, lang);
      if (!value) return match;
      return setTagAttribute(match, "content", value);
    }
  );

  out = out.replace(
    /<([a-zA-Z0-9]+)[^>]*\sdata-i18n-placeholder="([^"]+)"[^>]*>/g,
    (match, tagName, key) => {
      const value = resolveI18nText(i18n, key, lang);
      if (!value) return match;
      return setTagAttribute(match, "placeholder", value);
    }
  );

  out = out.replace(
    /<([a-zA-Z0-9]+)[^>]*\sdata-i18n-aria="([^"]+)"[^>]*>/g,
    (match, tagName, key) => {
      const value = resolveI18nText(i18n, key, lang);
      if (!value) return match;
      return setTagAttribute(match, "aria-label", value);
    }
  );

  return out;
}

function copyDir(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDir(src, dest);
      continue;
    }
    if (entry.isFile()) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
  }
}

function patchHtml(html, patch) {
  let out = html;

  if (patch.isDev) {
    let formIndex = 0;
    out = out.replace(/(<form\b[^>]*>)([\s\S]*?)<\/form>/g, (form, openingTag, contents) => {
      // A method="get" form only opens another page of this site, so it needs no notice or endpoint.
      if (/\smethod="get"/.test(openingTag)) return form;
      const noticeId = `dev-form-notice-${++formIndex}`;
      const describedForm = setTagAttribute(openingTag, "aria-describedby", noticeId);
      let fields = contents.replace(/<(?:input|select|textarea|button)\b[^>]*>/, (control) => {
        const description = control.match(/\saria-describedby="([^"]+)"/)?.[1];
        return setTagAttribute(control, "aria-describedby", description ? `${noticeId} ${description}` : noticeId);
      });
      const notice = `<p id="${noticeId}" class="dev-form-notice" data-i18n="dev_form_notice"></p>`;
      let status = "";
      if (patch.formsDisabled) {
        status = '<p class="dev-form-notice" data-i18n="form_status_missing_endpoint"></p>\n';
        fields = `<fieldset class="dev-form-disabled" disabled>${fields}</fieldset>`;
      }
      return `<div class="dev-form-wrap">\n${status}${notice}\n${describedForm}${fields}</form>\n</div>`;
    });
  }

  // Inline scripts/event handlers break strict CSP. Keep the runtime JS responsible for behavior.
  out = out.replace(
    /<script>\s*document\.documentElement\.classList\.add\('js'\);\s*<\/script>\s*/m,
    ""
  );

  // Brand assets are copied into {assetBasePath}/brand for publishing.
  // Use absolute pathing so localized routes (e.g. /ar/) resolve shared assets.
  const brandBase = `${joinUrlPath(patch.assetBasePath, "brand")}/`;
  out = out.replace(/\.\.\/brand\//g, brandBase);
  out = out.replace(/\.\.\/assets\//g, `${joinUrlPath(patch.assetBasePath, "assets")}/`);

  const cssHref = joinUrlPath(patch.assetBasePath, patch.cssFile);
  out = out.replace(
    /<link rel="stylesheet" href="\.\/app\.css"\s*\/>/g,
    `<link rel="stylesheet" href="${cssHref}" />`
  );

  // Replace script asset names and inject runtime config. Add defer for non-blocking load.
  const scriptTags = [
    `<script defer src="${joinUrlPath(patch.assetBasePath, patch.runtimeFile)}"></script>`,
    `<script defer src="${joinUrlPath(patch.assetBasePath, patch.contentFile)}"></script>`,
    `<script defer src="${joinUrlPath(patch.assetBasePath, patch.appFile)}"></script>`,
  ];
  out = out.replace(
    /<script src="\.\/content\.js"><\/script>\s*<script src="\.\/app\.js"><\/script>/g,
    scriptTags.join("\n")
  );
  out = out.replace(
    /<script src="\.\/([^"]+)"><\/script>/g,
    (match, scriptFile) => `<script defer src="${joinUrlPath(patch.assetBasePath, scriptFile)}"></script>`
  );

  // OG / Twitter image: use absolute raster URL for social sharing.
  if (patch.siteUrl) {
    const ogImageUrl = `${patch.siteUrl}/brand/masarx-og.png`;
    out = out.replace(
      /(<meta\s+property="og:image"\s+content=")[^"]*(")/,
      `$1${escapeAttr(ogImageUrl)}$2`
    );
    out = out.replace(
      /(<meta\s+name="twitter:image"\s+content=")[^"]*(")/,
      `$1${escapeAttr(ogImageUrl)}$2`
    );
  }

  // Theme color meta tags.
  const headInserts = [
    `  <meta name="theme-color" content="#062418" media="(prefers-color-scheme: dark)" />`,
    `  <meta name="theme-color" content="#062418" media="(prefers-color-scheme: light)" />`,
    `  <link rel="apple-touch-icon" href="${joinUrlPath(patch.assetBasePath, "brand/apple-touch-icon.png")}" />`,
    `  <link rel="manifest" href="${joinUrlPath(patch.assetBasePath, "manifest.json")}" />`,
  ];
  // Only tracking loads the anti-abuse check at start. The script is not a CORS request, so no crossorigin here.
  if (patch.preconnectTurnstile) {
    headInserts.push(`  <link rel="preconnect" href="https://challenges.cloudflare.com" />`);
  }
  if (patch.isDev) headInserts.push(`  ${DEV_ROBOTS_META}`);

  if (patch.siteUrl) {
    const alternateEnUrl = patch.alternateEnUrl || `${patch.siteUrl}/`;
    const alternateArUrl = patch.alternateArUrl || `${patch.siteUrl}/ar/`;
    const alternateDefaultUrl = patch.alternateDefaultUrl || alternateEnUrl;
    headInserts.push(
      `  <link rel="canonical" href="${patch.canonicalUrl}" />`,
      `  <link rel="alternate" hreflang="en" href="${alternateEnUrl}" />`,
      `  <link rel="alternate" hreflang="ar" href="${alternateArUrl}" />`,
      `  <link rel="alternate" hreflang="x-default" href="${alternateDefaultUrl}" />`
    );
  }

  out = out.replace(/<\/head>/, headInserts.join("\n") + "\n</head>");

  // JSON-LD structured data (Organization + WebSite schema).
  if (patch.siteUrl) {
    const jsonLd = [
      {
        "@context": "https://schema.org",
        "@type": "Organization",
        name: "MasarX",
        url: patch.siteUrl,
        logo: `${patch.siteUrl}/brand/masarx-og.png`,
      },
      {
        "@context": "https://schema.org",
        "@type": "WebSite",
        name: "MasarX",
        url: patch.siteUrl,
      },
    ];
    out = out.replace(
      /<\/head>/,
      `  <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>\n</head>`
    );
  }

  return out;
}

function validateLandingMapTileUrl(value, label) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.includes("\\") || trimmed.includes("#") || trimmed.startsWith("//")) {
    throw new Error(`${label} must be a clean HTTPS tile URL template or same-origin path.`);
  }
  for (const token of ["{z}", "{x}", "{y}"]) {
    if (!trimmed.includes(token)) {
      throw new Error(`${label} must include ${token}.`);
    }
  }
  const sample = trimmed.replaceAll("{z}", "0").replaceAll("{x}", "0").replaceAll("{y}", "0");
  if (trimmed.startsWith("/")) {
    let parsed;
    try {
      parsed = new URL(sample, "https://open-map.invalid");
    } catch {
      throw new Error(`${label} must be a clean same-origin tile path.`);
    }
    if (parsed.origin !== "https://open-map.invalid" || parsed.username || parsed.password || parsed.hash) {
      throw new Error(`${label} must be a clean same-origin tile path.`);
    }
    return trimmed;
  }
  let parsed;
  try {
    parsed = new URL(sample);
  } catch {
    throw new Error(`${label} must be a clean HTTPS tile URL template.`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin === "null" ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new Error(`${label} must be a clean HTTPS tile URL template.`);
  }
  return trimmed;
}

function buildHeaders({
  isDev,
  portalUrl,
  contactEndpoint,
  tenantSignupEndpoint,
  tenantSignupStatusEndpoint,
  driverSignupEndpoint,
  driverApplicationStatusEndpoint,
  driverApplicationDocumentsEndpoint,
  trackingEndpoint,
  cspReportUri,
  mapTileUrl,
}) {
  const connectOrigins = new Set(["'self'", "https://challenges.cloudflare.com"]);
  const connectCandidates = [
    portalUrl,
    contactEndpoint,
    tenantSignupEndpoint,
    tenantSignupStatusEndpoint,
    driverSignupEndpoint,
    driverApplicationStatusEndpoint,
    driverApplicationDocumentsEndpoint,
    trackingEndpoint,
  ];
  connectCandidates.forEach((candidate) => {
    if (typeof candidate !== "string" || !candidate.startsWith("http")) return;
    try {
      connectOrigins.add(new URL(candidate).origin);
    } catch {
      // ignore; validated elsewhere
    }
  });

  const imgOrigins = new Set(["'self'", "data:", "blob:"]);
  if (typeof mapTileUrl === "string" && mapTileUrl.trim()) {
    const candidate = mapTileUrl.trim();
    if (!candidate.startsWith("/") && !candidate.includes("\\") && !candidate.includes("#")) {
      try {
        const sample = candidate.replaceAll("{z}", "0").replaceAll("{x}", "0").replaceAll("{y}", "0");
        const parsed = new URL(sample);
        if (parsed.protocol === "https:" && parsed.origin !== "null" && !parsed.username && !parsed.password) {
          imgOrigins.add(parsed.origin);
        }
      } catch {
        // ignore; invalid tile URL is rejected fail-closed in main()
      }
    }
  }

  const cspDirectives = [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    `img-src ${[...imgOrigins].join(" ")}`,
    "font-src 'self' data:",
    "style-src 'self'",
    "script-src 'self' https://challenges.cloudflare.com",
    "frame-src https://challenges.cloudflare.com",
    `connect-src ${[...connectOrigins].join(" ")}`,
    "upgrade-insecure-requests",
  ];

  if (cspReportUri) {
    cspDirectives.push(`report-uri ${cspReportUri}`);
  }

  const csp = cspDirectives.join("; ");

  return [
    "/*",
    ...(isDev ? [`  X-Robots-Tag: ${DEV_ROBOTS}`] : []),
    "  Cache-Control: public, max-age=0, must-revalidate, stale-while-revalidate=60",
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: strict-origin-when-cross-origin",
    "  Permissions-Policy: camera=(), microphone=(), geolocation=(self)",
    "  Strict-Transport-Security: max-age=63072000; includeSubDomains; preload",
    "  Cross-Origin-Opener-Policy: same-origin",
    "  Cross-Origin-Embedder-Policy: credentialless",
    `  Content-Security-Policy: ${csp}`,
    "",
    "/*.css",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
    "/*.js",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
    "/brand/*",
    "  Cache-Control: public, max-age=604800",
    "",
    "/assets/*",
    "  Cache-Control: public, max-age=604800",
    "",
    "/healthz",
    "  ! Cache-Control",
    "  Cache-Control: no-store",
    "  Content-Type: application/json; charset=utf-8",
    "",
    "/track",
    "  ! Referrer-Policy",
    "  Referrer-Policy: no-referrer",
    "",
    "/track/*",
    "  ! Referrer-Policy",
    "  Referrer-Policy: no-referrer",
    "",
    "/ar/track",
    "  ! Referrer-Policy",
    "  Referrer-Policy: no-referrer",
    "",
    "/ar/track/*",
    "  ! Referrer-Policy",
    "  Referrer-Policy: no-referrer",
    "",
    "/drivers/status/*",
    "  ! Referrer-Policy",
    "  Referrer-Policy: no-referrer",
    "  ! Cache-Control",
    "  Cache-Control: no-store",
    "",
    "/ar/drivers/status/*",
    "  ! Referrer-Policy",
    "  Referrer-Policy: no-referrer",
    "  ! Cache-Control",
    "  Cache-Control: no-store",
    "",
  ].join("\n");
}

function buildRedirects() {
  return [
    "/ar /ar/ 301",
    "/drivers/status/* /drivers/status/index.html 200",
    "/ar/drivers/status/* /ar/drivers/status/index.html 200",
    "/track /track/ 301",
    "/ar/track /ar/track/ 301",
    "",
  ].join("\n");
}

function buildRobotsTxt(siteUrl) {
  const lines = ["User-agent: *", "Allow: /"];
  if (siteUrl) {
    lines.push(`Sitemap: ${siteUrl}/sitemap.xml`);
  }
  lines.push("");
  return lines.join("\n");
}

function buildSitemapXml(siteUrl) {
  const urls = ["", "track/", "drivers/"].flatMap((page) => [`${siteUrl}/${page}`, `${siteUrl}/ar/${page}`]);
  const lastmod = new Date().toISOString().split("T")[0];
  return [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">",
    ...urls.map((loc) => `  <url><loc>${loc}</loc><lastmod>${lastmod}</lastmod></url>`),
    "</urlset>",
    "",
  ].join("\n");
}

function build404Page({ cssFile, assetBasePath, siteUrl, isDev }) {
  const homeUrl = siteUrl ? `${siteUrl}/` : "/";
  const cssHref = joinUrlPath(assetBasePath, cssFile);
  const faviconHref = joinUrlPath(assetBasePath, "brand/masarx-favicon.svg");

  return [
    '<!doctype html>',
    '<html lang="en" dir="ltr" data-variant="ai" data-theme="dark" data-motion="off">',
    '  <head>',
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '    <meta name="color-scheme" content="light dark" />',
    ...(isDev ? [`    ${DEV_ROBOTS_META}`] : []),
    '    <title>Page not found - MasarX</title>',
    `    <link rel="icon" href="${faviconHref}" />`,
    `    <link rel="stylesheet" href="${cssHref}" />`,
    '  </head>',
    '  <body>',
    '    <header class="header">',
    '      <div class="container">',
    '        <div class="header-row">',
    `          <a class="brand" href="${escapeAttr(homeUrl)}" aria-label="MasarX">`,
    '            <svg class="brand-mark" viewBox="0 0 40 40" aria-hidden="true"><rect width="40" height="40" rx="11"/><path d="M10 29V13l10 10 10-10v16"/><circle cx="30" cy="29" r="4.6"/></svg>',
    '            <span class="brand-name">MasarX</span>',
    '          </a>',
    '        </div>',
    '      </div>',
    '    </header>',
    '    <main id="main">',
    '      <section class="hero not-found">',
    '        <div class="container">',
    '          <h1>Page not found</h1>',
    '          <p>The page you are looking for does not exist or has been moved.</p>',
    '          <div class="not-found-actions">',
    `            <a class="btn btn-primary" href="${escapeAttr(homeUrl)}">Back to home</a>`,
    '          </div>',
    '        </div>',
    '      </section>',
    '    </main>',
    '    <footer class="footer">',
    '      <div class="container">',
    '        <div class="footer-row">',
    '          <div><strong>MasarX</strong></div>',
    '        </div>',
    '      </div>',
    '    </footer>',
    '  </body>',
    '</html>',
    '',
  ].join("\n");
}

function main() {
  // A developer's env files must not fill gaps in a staging or production build. Only a named file may.
  loadEnv({ localFiles: !isHostedRelease(process.env) });

  const args = parseFlagArgs(process.argv.slice(2));
  const repoRoot = process.cwd();
  const outDir = path.resolve(repoRoot, String(args.out || "dist/landing"));

  const srcDir = path.join(repoRoot, "docs", "marketing", "landing-v2");
  const brandDir = path.join(repoRoot, "docs", "marketing", "brand");

  if (!fs.existsSync(srcDir)) {
    throw new Error(`Missing landing source directory: ${srcDir}`);
  }
  if (!fs.existsSync(brandDir)) {
    throw new Error(`Missing brand source directory: ${brandDir}`);
  }

  const isDev = process.env.DEPLOY_ENV === "dev";
  const intakeEndpoints = {
    LANDING_CONTACT_ENDPOINT: process.env.LANDING_CONTACT_ENDPOINT,
    LANDING_TENANT_SIGNUP_ENDPOINT: process.env.LANDING_TENANT_SIGNUP_ENDPOINT,
    LANDING_TENANT_SIGNUP_STATUS_ENDPOINT: process.env.LANDING_TENANT_SIGNUP_STATUS_ENDPOINT,
    LANDING_DRIVER_SIGNUP_ENDPOINT: process.env.LANDING_DRIVER_SIGNUP_ENDPOINT,
    LANDING_DRIVER_APPLICATION_STATUS_ENDPOINT: process.env.LANDING_DRIVER_APPLICATION_STATUS_ENDPOINT ||
      process.env.LANDING_DRIVER_STATUS_ENDPOINT,
    LANDING_DRIVER_APPLICATION_DOCUMENTS_ENDPOINT: process.env.LANDING_DRIVER_APPLICATION_DOCUMENTS_ENDPOINT,
    LANDING_TRACKING_ENDPOINT: process.env.LANDING_TRACKING_ENDPOINT,
  };
  validateHostedLandingConfig(process.env);
  const formsDisabled = isDev && !Object.values(intakeEndpoints).some((value) => value?.trim());
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!formsDisabled && (isDev || supabaseUrl?.trim())) {
    validateIntakeEndpoints(supabaseUrl, intakeEndpoints);
  }

  const siteUrl = normalizeAbsoluteUrl(process.env.LANDING_SITE_URL);
  const assetBasePath = resolveAssetBasePath(siteUrl);
  const docsUrl = normalizeAbsoluteUrl(process.env.LANDING_DOCS_URL);
  const appUrl = normalizeAbsoluteUrl(process.env.LANDING_APP_URL);
  const contactEndpoint = normalizeContactEndpoint(intakeEndpoints.LANDING_CONTACT_ENDPOINT);
  const tenantSignupEndpoint = normalizeContactEndpoint(
    intakeEndpoints.LANDING_TENANT_SIGNUP_ENDPOINT
  );
  const tenantSignupStatusEndpoint = tenantSignupEndpoint;
  const statusOverride = intakeEndpoints.LANDING_TENANT_SIGNUP_STATUS_ENDPOINT?.trim();
  if (statusOverride && statusOverride !== tenantSignupEndpoint) {
    throw new Error("LANDING_TENANT_SIGNUP_STATUS_ENDPOINT must match LANDING_TENANT_SIGNUP_ENDPOINT.");
  }
  const portalUrl = String(process.env.LANDING_PORTAL_URL || "").trim().replace(/\/+$/, "");
  if (portalUrl && (httpOrigin(portalUrl) !== portalUrl ||
      (!portalUrl.startsWith("https://") && !isLocalSiteUrl(portalUrl)))) {
    throw new Error("LANDING_PORTAL_URL must be an HTTPS origin or a local preview origin.");
  }
  const driverSignupEntryKey = String(process.env.LANDING_DRIVER_SIGNUP_ENTRY_ID || "").trim();
  const driverSignupEndpoint = normalizeContactEndpoint(
    intakeEndpoints.LANDING_DRIVER_SIGNUP_ENDPOINT
  );
  const driverApplicationStatusEndpoint = normalizeContactEndpoint(
    intakeEndpoints.LANDING_DRIVER_APPLICATION_STATUS_ENDPOINT
  );
  const driverApplicationDocumentsEndpoint = normalizeContactEndpoint(
    intakeEndpoints.LANDING_DRIVER_APPLICATION_DOCUMENTS_ENDPOINT
  );
  const trackingEndpoint = normalizeContactEndpoint(intakeEndpoints.LANDING_TRACKING_ENDPOINT);
  if (!formsDisabled) {
    validateLandingRuntimeEndpoints({
      siteUrl,
      contactEndpoint,
      tenantSignupEndpoint,
    });
  }
  const turnstileSiteKey = String(process.env.LANDING_TURNSTILE_SITE_KEY || "").trim();
  const supabaseAnonKey = String(
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      (!isHostedRelease(process.env) || String(process.env.ENV_FILE || "").trim()
        ? process.env.SUPABASE_ANON_KEY
        : "") ||
      "",
  ).trim();
  const cspReportUri = String(process.env.LANDING_CSP_REPORT_URI || "").trim();
  const openMapAssets = PUBLIC_ASSETS && typeof PUBLIC_ASSETS.openMap === "object" ? PUBLIC_ASSETS.openMap : null;
  const defaultMapTileUrl = validateLandingMapTileUrl(
    openMapAssets?.publicTileUrlTemplate,
    "packages/config/public-assets.json#openMap.publicTileUrlTemplate"
  );
  const defaultMapTileAttribution =
    typeof openMapAssets?.landingAttributionHtml === "string" ? openMapAssets.landingAttributionHtml.trim() : "";
  if (!defaultMapTileAttribution) {
    throw new Error("packages/config/public-assets.json#openMap.landingAttributionHtml must be non-empty.");
  }
  const mapTileUrlOverride = String(process.env.LANDING_MAP_TILE_URL || "").trim();
  const mapTileUrl = mapTileUrlOverride
    ? validateLandingMapTileUrl(mapTileUrlOverride, "LANDING_MAP_TILE_URL")
    : defaultMapTileUrl;
  const mapTileAttribution = String(
    process.env.LANDING_MAP_TILE_ATTRIBUTION || defaultMapTileAttribution
  ).trim();
  if (!mapTileAttribution) {
    throw new Error("LANDING_MAP_TILE_ATTRIBUTION must be non-empty.");
  }
  const mapDefaultLat = Number.parseFloat(String(process.env.LANDING_MAP_DEFAULT_LAT || "24.7136"));
  const mapDefaultLng = Number.parseFloat(String(process.env.LANDING_MAP_DEFAULT_LNG || "46.6753"));
  const mapDefaultZoom = Number.parseInt(String(process.env.LANDING_MAP_DEFAULT_ZOOM || "11"), 10);
  const mapLocateZoom = Number.parseInt(String(process.env.LANDING_MAP_LOCATE_ZOOM || "16"), 10);
  const mapMaxZoom = Number.parseInt(String(process.env.LANDING_MAP_MAX_ZOOM || "19"), 10);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  copyDir(brandDir, path.join(outDir, "brand"));
  copyDir(path.join(srcDir, "assets"), path.join(outDir, "assets"));

  const cssSource = readSharedUiTokenCss(repoRoot) +
    readText(path.join(srcDir, "app.css")) +
    (isDev ? "\n" + readText(path.join(srcDir, "app.dev.css")) : "");
  const appSource = readText(path.join(srcDir, "app.js"));
  const contentSource = readText(path.join(srcDir, "content.js")) +
    (isDev ? "\n" + readText(path.join(srcDir, "content.dev.js")) : "");
  const cssOut = minify(cssSource, "css", "app.css");
  const appOut = minify(appSource, "js", "app.js");
  minify(contentSource, "js", "content.js"); // Reports a syntax error with its line before anything runs.
  const landingCfg = extractLandingConfig(contentSource);
  const landingI18n = landingCfg.i18n || {};
  const leafletCssPath = path.join(repoRoot, "node_modules", "leaflet", "dist", "leaflet.css");
  const leafletJsPath = path.join(repoRoot, "node_modules", "leaflet", "dist", "leaflet.js");

  const leafletCssSrc = fs.existsSync(leafletCssPath) ? readText(leafletCssPath) : "";
  const leafletJsSrc = fs.existsSync(leafletJsPath) ? readText(leafletJsPath) : "";
  const leafletCssFile = leafletCssSrc ? `leaflet.${sha8(leafletCssSrc)}.css` : "";
  const leafletFile = leafletJsSrc ? `leaflet.${sha8(leafletJsSrc)}.js` : "";
  if (leafletCssSrc) writeFile(path.join(outDir, leafletCssFile), leafletCssSrc);
  if (leafletJsSrc) writeFile(path.join(outDir, leafletFile), leafletJsSrc);

  const htmlSource = readText(path.join(srcDir, "index.html"));
  const trackHtmlSource = readText(path.join(srcDir, "track.html"));
  const contentOut = Object.fromEntries(
    Object.entries(pageI18n({ i18n: landingI18n, homeHtml: htmlSource, trackHtml: trackHtmlSource, appSource }))
      .map(([page, i18n]) => [
        page,
        minify(`window.MASARX_LANDING=${JSON.stringify({ ...landingCfg, i18n })};`, "js", `content-${page}.js`),
      ])
  );

  const runtimeSource =
    `/* generated by scripts/frontend/build-landing.js */\n` +
    `window.MASARX_RUNTIME = ${JSON.stringify({
      siteUrl,
      docsUrl,
      appUrl,
      portalUrl,
      contactEndpoint,
      tenantSignupEndpoint,
      tenantSignupStatusEndpoint,
      driverSignupEndpoint,
      driverSignupEntryKey,
      driverApplicationStatusEndpoint,
      driverApplicationDocumentsEndpoint,
      trackingEndpoint,
      trackingEndpoint,
      turnstileSiteKey,
      supabaseAnonKey,
      leafletScriptUrl: leafletFile && leafletCssFile ? joinUrlPath(assetBasePath, leafletFile) : "",
      leafletStyleUrl: leafletCssFile ? joinUrlPath(assetBasePath, leafletCssFile) : "",
      mapTileUrl,
      mapTileAttribution,
      mapDefaultLat: Number.isFinite(mapDefaultLat) ? mapDefaultLat : 24.7136,
      mapDefaultLng: Number.isFinite(mapDefaultLng) ? mapDefaultLng : 46.6753,
      mapDefaultZoom: Number.isFinite(mapDefaultZoom) ? mapDefaultZoom : 11,
      mapLocateZoom: Number.isFinite(mapLocateZoom) ? mapLocateZoom : 16,
      mapMaxZoom: Number.isFinite(mapMaxZoom) ? mapMaxZoom : 19,
    })};\n`;

  const cssFile = `app.${sha8(cssOut)}.css`;
  const appFile = `app.${sha8(appOut)}.js`;
  const contentFiles = Object.fromEntries(
    Object.entries(contentOut).map(([page, source]) => [page, `content-${page}.${sha8(source)}.js`])
  );
  const runtimeFile = `runtime.${sha8(runtimeSource)}.js`;

  writeFile(path.join(outDir, cssFile), cssOut);
  writeFile(path.join(outDir, appFile), appOut);
  for (const [page, source] of Object.entries(contentOut)) writeFile(path.join(outDir, contentFiles[page]), source);
  writeFile(path.join(outDir, runtimeFile), runtimeSource);

  const devMarkup = { isDev, formsDisabled };
  const siteHref = (lang, page) => (siteUrl ? `${siteUrl}/${lang === "ar" ? "ar/" : ""}${page}` : "");
  const renderPage = (source, lang, page, assets = {}) => {
    const html = patchHtml(source, {
      ...devMarkup,
      siteUrl,
      canonicalUrl: siteHref(lang, page),
      alternateEnUrl: siteHref("en", page),
      alternateArUrl: siteHref("ar", page),
      alternateDefaultUrl: siteHref("en", page),
      cssFile,
      contentFile: contentFiles.home,
      appFile,
      runtimeFile,
      assetBasePath,
      ...assets,
    });
    return applyStaticI18n(
      lang === "ar" ? html.replace(/<html lang="en" dir="ltr"/, '<html lang="ar" dir="rtl"') : html,
      landingI18n,
      lang
    );
  };
  // The driver pages share the home document and show only its driver section, so the hidden hero is not fetched.
  const driversHtmlSource = htmlSource
    .replace("<html ", '<html data-view="drivers" ')
    .replace(/="meta_title"/g, '="drivers_meta_title"')
    .replace(/="meta_description"/g, '="drivers_sub"')
    .replace(' fetchpriority="high"', ' loading="lazy"');

  for (const lang of ["en", "ar"]) {
    const root = lang === "ar" ? path.join(outDir, "ar") : outDir;
    writeFile(path.join(root, "index.html"), renderPage(htmlSource, lang, ""));
    writeFile(path.join(root, "track", "index.html"), renderPage(trackHtmlSource, lang, "track/", {
      contentFile: contentFiles.track,
      preconnectTurnstile: Boolean(turnstileSiteKey),
    }));
    const driversHtml = renderPage(driversHtmlSource, lang, "drivers/");
    for (const page of ["", "apply", "status"]) writeFile(path.join(root, "drivers", page, "index.html"), driversHtml);
  }

  writeFile(
    path.join(outDir, "_headers"),
    buildHeaders({
      isDev,
      portalUrl,
      contactEndpoint,
      tenantSignupEndpoint,
      tenantSignupStatusEndpoint,
      driverSignupEndpoint,
      driverApplicationStatusEndpoint,
      driverApplicationDocumentsEndpoint,
      trackingEndpoint,
      cspReportUri,
      mapTileUrl,
      mapTileUrl,
    })
  );
  writeFile(path.join(outDir, "_redirects"), buildRedirects());
  writeFile(path.join(outDir, "robots.txt"), buildRobotsTxt(siteUrl));
  if (siteUrl) {
    writeFile(path.join(outDir, "sitemap.xml"), buildSitemapXml(siteUrl));
  }

  // 404 page (branded, matches landing design).
  const notFoundHtml = build404Page({
    isDev,
    cssFile,
    assetBasePath,
    siteUrl,
  });
  writeFile(path.join(outDir, "404.html"), notFoundHtml);

  // Web app manifest.
  const manifest = {
    name: "MasarX",
    short_name: "MasarX",
    description: "Last-mile delivery operations platform",
    start_url: "/",
    display: "browser",
    theme_color: "#062418",
    background_color: "#062418",
    icons: [
      { src: joinUrlPath(assetBasePath, "brand/apple-touch-icon.png"), sizes: "180x180", type: "image/png" },
    ],
  };
  writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFile(path.join(outDir, "healthz"), JSON.stringify({ ok: true, service: "landing" }) + "\n");

  console.log(`[landing] Built -> ${path.relative(repoRoot, outDir)}`);
  console.log("[landing] Assets minified with esbuild.");
  if (!siteUrl) {
    console.log("[landing] Note: LANDING_SITE_URL is unset; skipping sitemap.xml canonical URLs.");
  }

  // Build output size report.
  const sizeReport = [
    { label: "app.css", raw: cssSource.length, out: cssOut.length, file: cssFile },
    { label: "app.js", raw: appSource.length, out: appOut.length, file: appFile },
    { label: "content-home.js", raw: contentSource.length, out: contentOut.home.length, file: contentFiles.home },
    { label: "content-track.js", raw: contentSource.length, out: contentOut.track.length, file: contentFiles.track },
    { label: "runtime.js", raw: runtimeSource.length, out: runtimeSource.length, file: runtimeFile },
  ];
  if (leafletCssSrc) {
    sizeReport.push({ label: "leaflet.css", raw: leafletCssSrc.length, out: leafletCssSrc.length, file: leafletCssFile });
  }
  if (leafletJsSrc) {
    sizeReport.push({ label: "leaflet.js", raw: leafletJsSrc.length, out: leafletJsSrc.length, file: leafletFile });
  }

  let totalRaw = 0;
  let totalOut = 0;
  console.log("[landing] Asset size report:");
  sizeReport.forEach(({ label, raw, out }) => {
    const saved = raw > 0 ? Math.round((1 - out / raw) * 100) : 0;
    const rawKb = (raw / 1024).toFixed(1);
    const outKb = (out / 1024).toFixed(1);
    console.log(`  ${label}: ${rawKb} KB -> ${outKb} KB (${saved}% saved)`);
    totalRaw += raw;
    totalOut += out;
  });

  const totalSaved = totalRaw > 0 ? Math.round((1 - totalOut / totalRaw) * 100) : 0;
  console.log(`  Total: ${(totalRaw / 1024).toFixed(1)} KB -> ${(totalOut / 1024).toFixed(1)} KB (${totalSaved}% saved)`);
}

if (require.main === module) {
  main();
}

module.exports = { minify, buildHeaders, validateLandingMapTileUrl };
