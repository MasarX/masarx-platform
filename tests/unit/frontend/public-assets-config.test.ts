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

  test("validatePublicAssetsConfig fails closed on invalid or non-HTTPS entries", () => {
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
          publicTileHost: "other.example",
        },
      }),
    ).toThrow(/openMap\.publicTileHost/);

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

  test("source files keep public tile and font URL literals consolidated in packages/config/public-assets.json", () => {
    const sourceFiles = [
      "packages/config/src/open-map-policy.ts",
      "apps/console-v2/src/components/MapLibreBackdrop.tsx",
      "apps/console-v2/index.html",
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

  test("build-landing.js reads default tile URL and attribution from public-assets.json and honors env overrides", () => {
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
    } finally {
      fs.rmSync(buildDir, { recursive: true, force: true });
    }
  });
});
