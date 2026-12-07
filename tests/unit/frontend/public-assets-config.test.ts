import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  OPEN_MAP_PUBLIC_ASSETS,
  PUBLIC_ASSETS_CONFIG,
  WEB_FONTS_PUBLIC_ASSETS,
  validatePublicAssetsConfig,
} from "@masarx/config";
import {
  applyConsoleV2LiveFontsHtml,
  buildConsoleV2LiveFontsMarkup,
} from "../../../apps/console-v2/live-fonts";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildHeaders, validateLandingMapTileUrl } = require("../../../scripts/frontend/build-landing.js");

const repoRoot = path.resolve(__dirname, "../../..");

const EMPTY_LANDING_INTAKE_ENV = {
  ENV_FILE: "",
  DEPLOY_ENV: "dev",
  LANDING_SITE_URL: "https://landing.example.invalid",
  NEXT_PUBLIC_SUPABASE_URL: "",
  LANDING_CONTACT_ENDPOINT: "",
  LANDING_TENANT_SIGNUP_ENDPOINT: "",
  LANDING_DRIVER_SIGNUP_ENDPOINT: "",
  LANDING_DRIVER_APPLICATION_STATUS_ENDPOINT: "",
  LANDING_DRIVER_STATUS_ENDPOINT: "",
  LANDING_DRIVER_APPLICATION_DOCUMENTS_ENDPOINT: "",
  LANDING_TRACKING_ENDPOINT: "",
};

describe("shared public-assets configuration and literal consolidation", () => {
  test("committed packages/config/public-assets.json validates with explicit reasons", () => {
    expect(PUBLIC_ASSETS_CONFIG.version).toBe(1);
    expect(OPEN_MAP_PUBLIC_ASSETS.attributionUrl).toBe("https://www.openstreetmap.org/copyright");
    expect(OPEN_MAP_PUBLIC_ASSETS.publicTileHost).toBe("tile.openstreetmap.org");
    expect(OPEN_MAP_PUBLIC_ASSETS.publicTileUrlTemplate).toBe("https://tile.openstreetmap.org/{z}/{x}/{y}.png");
    expect(OPEN_MAP_PUBLIC_ASSETS.reason.length).toBeGreaterThan(20);
    expect(WEB_FONTS_PUBLIC_ASSETS.preconnectApiOrigin).toBe("https://fonts.googleapis.com");
    expect(WEB_FONTS_PUBLIC_ASSETS.preconnectStaticOrigin).toBe("https://fonts.gstatic.com");
    expect(WEB_FONTS_PUBLIC_ASSETS.reason.length).toBeGreaterThan(20);
  });

  test("validatePublicAssetsConfig fails closed on invalid, backslash, fragment, or non-HTTPS entries", () => {
    expect(() =>
      validatePublicAssetsConfig({
        ...PUBLIC_ASSETS_CONFIG,
        openMap: {
          ...PUBLIC_ASSETS_CONFIG.openMap,
          attributionUrl: "http://www.openstreetmap.org/copyright",
        },
      }),
    ).toThrow(/openMap\.attributionUrl/);

    expect(() =>
      validatePublicAssetsConfig({
        ...PUBLIC_ASSETS_CONFIG,
        openMap: {
          ...PUBLIC_ASSETS_CONFIG.openMap,
          attributionUrl: "https://www.openstreetmap.org\\copyright",
        },
      }),
    ).toThrow(/openMap\.attributionUrl/);

    expect(() =>
      validatePublicAssetsConfig({
        ...PUBLIC_ASSETS_CONFIG,
        openMap: {
          ...PUBLIC_ASSETS_CONFIG.openMap,
          publicTileUrlTemplate: "https://tile.openstreetmap.org\\{z}/{x}/{y}.png",
        },
      }),
    ).toThrow(/openMap\.publicTileUrlTemplate/);

    expect(() =>
      validatePublicAssetsConfig({
        ...PUBLIC_ASSETS_CONFIG,
        openMap: {
          ...PUBLIC_ASSETS_CONFIG.openMap,
          defaultSameOriginTileUrlTemplate: "/\\evil.example/{z}/{x}/{y}.png",
        },
      }),
    ).toThrow(/openMap\.defaultSameOriginTileUrlTemplate/);

    expect(() =>
      validatePublicAssetsConfig({
        ...PUBLIC_ASSETS_CONFIG,
        openMap: {
          ...PUBLIC_ASSETS_CONFIG.openMap,
          defaultSameOriginTileUrlTemplate: "/map-tiles/{z}/{x}/{y}.png#frag",
        },
      }),
    ).toThrow(/openMap\.defaultSameOriginTileUrlTemplate/);

    expect(() =>
      validatePublicAssetsConfig({
        ...PUBLIC_ASSETS_CONFIG,
        openMap: {
          ...PUBLIC_ASSETS_CONFIG.openMap,
          publicTileHost: "other.example",
        },
      }),
    ).toThrow(/openMap\.publicTileHost/);

    expect(() =>
      validatePublicAssetsConfig({
        ...PUBLIC_ASSETS_CONFIG,
        webFonts: {
          ...PUBLIC_ASSETS_CONFIG.webFonts,
          consoleV2StylesheetUrl: "https://fonts.googleapis.com\\css2?family=Geist",
        },
      }),
    ).toThrow(/webFonts\.consoleV2StylesheetUrl/);

    expect(() =>
      validatePublicAssetsConfig({
        ...PUBLIC_ASSETS_CONFIG,
        webFonts: {
          ...PUBLIC_ASSETS_CONFIG.webFonts,
          reason: "   ",
        },
      }),
    ).toThrow(/webFonts\.reason/);
  });

  test("console-v2 live fonts builder validates origins/overrides and prevents HTML injection and $-expansion", () => {
    for (const badOverride of [
      "http://fonts.example/css2?family=Geist",
      "https://fonts.example\\evil/css2",
      ["https://user", "synthetic@fonts.example/css2"].join(":"),
      "https://fonts.example/css2#frag",
      "data:text/css,body{}",
    ]) {
      expect(() => buildConsoleV2LiveFontsMarkup(PUBLIC_ASSETS_CONFIG, badOverride)).toThrow(
        /VITE_CONSOLE_V2_FONT_STYLESHEET_URL/,
      );
    }

    for (const badOrigin of [
      "http://fonts.googleapis.com",
      "https://fonts.googleapis.com/extra",
      "https://fonts.googleapis.com?x=1",
      "https://fonts.googleapis.com#frag",
      "https://fonts.googleapis.com\\evil",
    ]) {
      expect(() =>
        buildConsoleV2LiveFontsMarkup({
          webFonts: { ...PUBLIC_ASSETS_CONFIG.webFonts, preconnectStaticOrigin: badOrigin },
        }),
      ).toThrow(/preconnectStaticOrigin/);
    }

    const escaped = buildConsoleV2LiveFontsMarkup(
      PUBLIC_ASSETS_CONFIG,
      'https://cdn.example/fonts.css?a="><img&b=$&$$$`$\'',
    );
    expect(escaped).not.toContain('"><img');
    expect(escaped).toContain("&amp;b=$&amp;$$$`");

    const html = "<head>\n    <!-- live-fonts -->\n  </head>";
    const injected = applyConsoleV2LiveFontsHtml(html, { seedEnabled: false, liveFontsMarkup: escaped });
    expect(injected).toContain(escaped);
    expect(injected).not.toContain("<!-- live-fonts -->");
    expect(applyConsoleV2LiveFontsHtml(html, { seedEnabled: true, liveFontsMarkup: escaped })).toBe(
      "<head>\n    \n  </head>",
    );
  });

  test("source files keep public tile and font URL literals consolidated in packages/config/public-assets.json", () => {
    const sourceFiles = [
      "packages/config/src/open-map-policy.ts",
      "apps/console-v2/src/components/MapLibreBackdrop.tsx",
      "apps/console-v2/index.html",
      "apps/console-v2/live-fonts.ts",
      "apps/fieldops/src/mobile-shell-policy.ts",
      "apps/fieldops/src/mobile-v2-web-fonts.ts",
      "apps/fieldops/src/mobile-v2-preview-gallery.tsx",
      "scripts/frontend/build-landing.js",
    ];
    const forbiddenLiterals = [
      "https://www.openstreetmap.org/copyright",
      "https://tile.openstreetmap.org/",
      "fonts.googleapis.com",
      "fonts.gstatic.com",
    ];

    for (const rel of sourceFiles) {
      const text = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      for (const literal of forbiddenLiterals) {
        expect({ file: rel, contains: literal, found: text.includes(literal) }).toEqual({
          file: rel,
          contains: literal,
          found: false,
        });
      }
    }
  });

  test("build-landing.js validates tile URL overrides fail-closed and restricts CSP img-src to HTTPS origins", () => {
    expect(validateLandingMapTileUrl("https://tiles.example/{z}/{x}/{y}.png", "LANDING_MAP_TILE_URL")).toBe(
      "https://tiles.example/{z}/{x}/{y}.png",
    );
    expect(validateLandingMapTileUrl("/map-tiles/{z}/{x}/{y}.png", "LANDING_MAP_TILE_URL")).toBe(
      "/map-tiles/{z}/{x}/{y}.png",
    );

    for (const invalidTileUrl of [
      "http://tiles.example/{z}/{x}/{y}.png",
      "javascript:alert(1)//{z}/{x}/{y}",
      "data:text/plain,{z}/{x}/{y}",
      "//tiles.example/{z}/{x}/{y}.png",
      "https://tiles.example\\{z}/{x}/{y}.png",
      "/\\evil.example/{z}/{x}/{y}.png",
      ["https://user", "synthetic@tiles.example/{z}/{x}/{y}.png"].join(":"),
      "https://tiles.example/{z}/{x}/{y}.png#frag",
      "/map-tiles/{z}/{x}/{y}.png#frag",
      "https://tiles.example/static.png",
    ]) {
      expect(() => validateLandingMapTileUrl(invalidTileUrl, "LANDING_MAP_TILE_URL")).toThrow(
        /LANDING_MAP_TILE_URL/,
      );
    }

    for (const unsafeUrl of [
      "http://tiles.example/{z}/{x}/{y}.png",
      "javascript:alert(1)//{z}/{x}/{y}",
      "data:image/png;base64,AA==/{z}/{x}/{y}",
      "/map-tiles/{z}/{x}/{y}.png",
    ]) {
      const headers = buildHeaders({ isDev: true, mapTileUrl: unsafeUrl });
      expect(headers).toContain("img-src 'self' data: blob:;");
      expect(headers).not.toContain("img-src 'self' data: blob: null");
      expect(headers).not.toContain("http://tiles.example");
    }

    const httpsHeaders = buildHeaders({ isDev: true, mapTileUrl: "https://tiles.example/{z}/{x}/{y}.png" });
    expect(httpsHeaders).toContain("img-src 'self' data: blob: https://tiles.example;");
  });

  test("build-landing.js reads default tile URL and attribution from public-assets.json and honors/validates env overrides", () => {
    const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "masarx-landing-assets-"));
    try {
      const defaultOut = path.join(buildDir, "default");
      const defaultRun = spawnSync(
        process.execPath,
        [path.join(repoRoot, "scripts", "frontend", "build-landing.js"), "--out", defaultOut],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            ...EMPTY_LANDING_INTAKE_ENV,
            LANDING_MAP_TILE_URL: "",
            LANDING_MAP_TILE_ATTRIBUTION: "",
          },
          encoding: "utf8",
        },
      );
      expect(defaultRun.status).toBe(0);
      const runtimeName = fs.readdirSync(defaultOut).find((file) => /^runtime\.[a-f0-9]+\.js$/.test(file));
      expect(runtimeName).toBeDefined();
      const defaultRuntime = fs.readFileSync(path.join(defaultOut, runtimeName!), "utf8");
      expect(defaultRuntime).toContain(JSON.stringify(OPEN_MAP_PUBLIC_ASSETS.publicTileUrlTemplate));
      expect(defaultRuntime).toContain(JSON.stringify(OPEN_MAP_PUBLIC_ASSETS.landingAttributionHtml));

      const overrideOut = path.join(buildDir, "override");
      const customTileUrl = "https://tiles.example/{z}/{x}/{y}.png";
      const customAttribution = "Example Maps";
      const overrideRun = spawnSync(
        process.execPath,
        [path.join(repoRoot, "scripts", "frontend", "build-landing.js"), "--out", overrideOut],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            ...EMPTY_LANDING_INTAKE_ENV,
            LANDING_MAP_TILE_URL: customTileUrl,
            LANDING_MAP_TILE_ATTRIBUTION: customAttribution,
          },
          encoding: "utf8",
        },
      );
      expect(overrideRun.status).toBe(0);
      const overrideRuntimeName = fs
        .readdirSync(overrideOut)
        .find((file) => /^runtime\.[a-f0-9]+\.js$/.test(file));
      const overrideRuntime = fs.readFileSync(path.join(overrideOut, overrideRuntimeName!), "utf8");
      expect(overrideRuntime).toContain(JSON.stringify(customTileUrl));
      expect(overrideRuntime).toContain(JSON.stringify(customAttribution));
      const overrideHeaders = fs.readFileSync(path.join(overrideOut, "_headers"), "utf8");
      expect(overrideHeaders).toContain("img-src 'self' data: blob: https://tiles.example;");

      const invalidOut = path.join(buildDir, "invalid");
      const invalidRun = spawnSync(
        process.execPath,
        [path.join(repoRoot, "scripts", "frontend", "build-landing.js"), "--out", invalidOut],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            ...EMPTY_LANDING_INTAKE_ENV,
            LANDING_MAP_TILE_URL: "http://tiles.example/{z}/{x}/{y}.png",
            LANDING_MAP_TILE_ATTRIBUTION: "",
          },
          encoding: "utf8",
        },
      );
      expect(invalidRun.status).not.toBe(0);
      expect(invalidRun.stderr).toContain("LANDING_MAP_TILE_URL");
    } finally {
      fs.rmSync(buildDir, { recursive: true, force: true });
    }
  });
});
