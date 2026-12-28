import * as crypto from "crypto";
import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";
import { parse } from "yaml";

const execFileAsync = promisify(execFile);
const loadPublicEnvMock = jest.fn();

const REPO_ROOT = path.resolve(__dirname, "../../..");
const FIELDOPS_DIR = path.join(REPO_ROOT, "apps/fieldops");

function makeSyntheticPublishableKey(): string {
  return `sb_publishable_${crypto.randomBytes(12).toString("hex")}`;
}

async function loadBuildConfig() {
  jest.doMock("../../../scripts/utils/load-public-env", () => ({
    loadPublicEnv: loadPublicEnvMock,
  }));
  return (await import("../../../apps/fieldops/app.config")).default;
}

type IntrospectedConfig = {
  ios?: {
    infoPlist?: {
      CFBundleURLTypes?: Array<{ CFBundleURLSchemes?: string[] }>;
    };
  };
  _internal?: {
    modResults?: {
      ios?: {
        infoPlist?: {
          CFBundleURLTypes?: Array<{ CFBundleURLSchemes?: string[] }>;
        };
      };
      android?: {
        manifest?: {
          manifest?: {
            application?: Array<{
              activity?: Array<{
                "intent-filter"?: Array<{
                  data?: Array<{ $?: Record<string, string> }>;
                }>;
              }>;
            }>;
          };
        };
      };
    };
  };
};

async function introspectFieldopsConfig(
  overrides: Record<string, string | undefined>,
): Promise<{ iosSchemes: string[]; androidSchemes: string[]; rawJson: string }> {
  const expoCli = require.resolve("expo/bin/cli", { paths: [FIELDOPS_DIR, REPO_ROOT] });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ENV_FILE: "/dev/null",
    EXPO_NO_DOTENV: "1",
    EXPO_NO_TELEMETRY: "1",
    NEXT_PUBLIC_IOS_BUNDLE_IDENTIFIER_FIELDOPS: "com.masarx.fieldops",
    NEXT_PUBLIC_ANDROID_PACKAGE_FIELDOPS: "com.masarx.fieldops",
    NEXT_PUBLIC_EAS_PROJECT_ID_FIELDOPS: "7f2e4d62-0a46-40ac-8f74-c98c3e8630f7",
    NEXT_PUBLIC_SUPABASE_URL: "https://synthetic.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: makeSyntheticPublishableKey(),
  };
  delete env.FIELDOPS_BUILD_PROFILE;
  delete env.EAS_BUILD;
  delete env.FIELDOPS_DISABLE_DEV_CLIENT_SCHEME;

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  const { stdout } = await execFileAsync(
    process.execPath,
    [expoCli, "config", "--type", "introspect", "--json"],
    {
      cwd: FIELDOPS_DIR,
      env,
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  const parsed = JSON.parse(stdout) as IntrospectedConfig;
  const iosUrlTypes =
    parsed._internal?.modResults?.ios?.infoPlist?.CFBundleURLTypes ??
    parsed.ios?.infoPlist?.CFBundleURLTypes ??
    [];
  const iosSchemes = iosUrlTypes.flatMap((entry) => entry.CFBundleURLSchemes ?? []);

  const activities =
    parsed._internal?.modResults?.android?.manifest?.manifest?.application?.[0]?.activity ?? [];
  const androidSchemes = activities.flatMap((activity) =>
    (activity["intent-filter"] ?? []).flatMap((filter) =>
      (filter.data ?? [])
        .map((data) => data.$?.["android:scheme"])
        .filter((scheme): scheme is string => typeof scheme === "string"),
    ),
  );

  return { iosSchemes, androidSchemes, rawJson: stdout };
}

const SAMPLE_EXPO55_SWIFT_APP_DELEGATE = `import Expo
import React
import ReactAppDependencyProvider

@UIApplicationMain
public class AppDelegate: ExpoAppDelegate {
  var window: UIWindow?

  var reactNativeDelegate: ExpoReactNativeFactoryDelegate?
  var reactNativeFactory: RCTReactNativeFactory?

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let delegate = ReactNativeDelegate()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory
    bindReactNativeFactory(factory)

#if os(iOS) || os(tvOS)
    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(
      withModuleName: "main",
      in: window,
      launchOptions: launchOptions)
#endif

    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}
`;

describe("FieldOps release config (expo-dev-client scheme gating and iOS no-backup plugin)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    loadPublicEnvMock.mockReset();
    process.env = { ...originalEnv };
    delete process.env.FIELDOPS_BUILD_PROFILE;
    delete process.env.EAS_BUILD;
    delete process.env.FIELDOPS_DISABLE_DEV_CLIENT_SCHEME;
    process.env.NEXT_PUBLIC_IOS_BUNDLE_IDENTIFIER_FIELDOPS = "com.masarx.fieldops";
    process.env.NEXT_PUBLIC_ANDROID_PACKAGE_FIELDOPS = "com.masarx.fieldops";
    process.env.NEXT_PUBLIC_EAS_PROJECT_ID_FIELDOPS = "7f2e4d62-0a46-40ac-8f74-c98c3e8630f7";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://synthetic.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = makeSyntheticPublishableKey();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test.each([
    { label: "local/CI unset profile", profile: undefined, easBuild: undefined, disableFlag: undefined, expectScheme: true },
    { label: "development profile", profile: "development", easBuild: "true", disableFlag: undefined, expectScheme: true },
    { label: "ci profile", profile: "ci", easBuild: "true", disableFlag: undefined, expectScheme: true },
    { label: "stg profile", profile: "stg", easBuild: "true", disableFlag: undefined, expectScheme: false },
    { label: "production profile", profile: "production", easBuild: "true", disableFlag: undefined, expectScheme: false },
    { label: "production profile without EAS_BUILD", profile: "production", easBuild: undefined, disableFlag: undefined, expectScheme: false },
    { label: "EAS build without profile", profile: undefined, easBuild: "true", disableFlag: undefined, expectScheme: false },
    { label: "misspelled profile on EAS", profile: "prod", easBuild: "true", disableFlag: undefined, expectScheme: false },
    { label: "Play internal opt-out flag", profile: undefined, easBuild: undefined, disableFlag: "1", expectScheme: false },
  ])("resolved plugins for $label configure expo-dev-client generated scheme=$expectScheme", async ({ profile, easBuild, disableFlag, expectScheme }) => {
    if (profile !== undefined) process.env.FIELDOPS_BUILD_PROFILE = profile;
    if (easBuild !== undefined) process.env.EAS_BUILD = easBuild;
    if (disableFlag !== undefined) process.env.FIELDOPS_DISABLE_DEV_CLIENT_SCHEME = disableFlag;

    const buildConfig = await loadBuildConfig();
    const output = buildConfig({
      config: {
        name: "Fieldops",
        slug: "fieldops",
        version: "1.0.0",
        // Include expo-dev-client in input config to verify release profiles override it explicitly.
        plugins: ["expo-dev-client"],
        ios: {},
        android: {},
      },
    } as Parameters<typeof buildConfig>[0]);

    const devClientEntries = (output.plugins ?? []).filter(
      (entry) => (typeof entry === "string" ? entry : Array.isArray(entry) ? entry[0] : "") === "expo-dev-client",
    );
    expect(devClientEntries).toHaveLength(1);
    if (expectScheme) {
      expect(devClientEntries[0]).toBe("expo-dev-client");
    } else {
      expect(devClientEntries[0]).toEqual(["expo-dev-client", { addGeneratedScheme: false }]);
    }

    const pluginNames = (output.plugins ?? []).map((entry) =>
      typeof entry === "string" ? entry : Array.isArray(entry) ? String(entry[0]) : "",
    );
    expect(pluginNames).toContain("./plugins/with-fieldops-ios-no-backup");
  });

  test("introspected native iOS Info.plist and AndroidManifest.xml omit exp+ scheme on release profiles and Play internal, but keep it on development", async () => {
    const cases = [
      {
        label: "production",
        env: { FIELDOPS_BUILD_PROFILE: "production", EAS_BUILD: "true" },
        expectExpScheme: false,
      },
      {
        label: "Play internal release bundle",
        env: {
          FIELDOPS_DISABLE_DEV_CLIENT_SCHEME: "1",
          NEXT_PUBLIC_IOS_BUNDLE_IDENTIFIER_FIELDOPS: undefined,
          NEXT_PUBLIC_EAS_PROJECT_ID_FIELDOPS: undefined,
        },
        expectExpScheme: false,
      },
      {
        label: "development",
        env: { FIELDOPS_BUILD_PROFILE: "development", EAS_BUILD: "true" },
        expectExpScheme: true,
      },
    ];

    // Run at most two Expo introspection processes at a time to avoid CPU contention in CI.
    const results: Array<(typeof cases)[number] & { introspected: Awaited<ReturnType<typeof introspectFieldopsConfig>> }> = [];
    for (let i = 0; i < cases.length; i += 2) {
      const batch = cases.slice(i, i + 2);
      const batchResults = await Promise.all(
        batch.map(async (tc) => ({
          ...tc,
          introspected: await introspectFieldopsConfig(tc.env),
        })),
      );
      results.push(...batchResults);
    }

    for (const { label, expectExpScheme, introspected } of results) {
      const iosExpSchemes = introspected.iosSchemes.filter((scheme) => scheme.startsWith("exp+"));
      const androidExpSchemes = introspected.androidSchemes.filter((scheme) => scheme.startsWith("exp+"));
      if (expectExpScheme) {
        expect({ label, iosExpSchemes }).toEqual({ label, iosExpSchemes: ["exp+fieldops-eas"] });
        expect({ label, androidExpSchemes }).toEqual({ label, androidExpSchemes: ["exp+fieldops-eas"] });
      } else {
        expect({ label, iosExpSchemes }).toEqual({ label, iosExpSchemes: [] });
        expect({ label, androidExpSchemes }).toEqual({ label, androidExpSchemes: [] });
      }
    }
  }, 60000);

  test("Play internal release workflow sets FIELDOPS_DISABLE_DEV_CLIENT_SCHEME=1", () => {
    const { jobs } = parse(fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/main.yml"), "utf8"));
    const builds = jobs["fieldops-play-internal"].steps.filter(
      (step: { env?: Record<string, string> }) => step.env?.NEXT_PUBLIC_SUPABASE_URL,
    );
    expect(builds).toHaveLength(1);
    expect(builds[0].env.FIELDOPS_DISABLE_DEV_CLIENT_SCHEME).toBe("1");
  });

  test("iOS no-backup plugin patches Expo 55 Swift AppDelegate idempotently to exclude SQLite, WAL/SHM, and photo paths", () => {
    const plugin = require("../../../apps/fieldops/plugins/with-fieldops-ios-no-backup");
    const patched = plugin.applyIosNoBackupAppDelegate(SAMPLE_EXPO55_SWIFT_APP_DELEGATE);

    expect(patched).toContain("isExcludedFromBackup = true");
    expect(patched).toContain("SQLite");
    expect(patched).toContain("SQLite_masarx");
    expect(patched).toContain("fieldops.db");
    expect(patched).toContain("fieldops.db-wal");
    expect(patched).toContain("fieldops.db-shm");
    expect(patched).toContain("Camera");
    expect(patched).toContain('NSLog("[fieldops-ios-no-backup] Failed to set isExcludedFromBackup flag")');
    expect(patched).not.toContain('print("[fieldops-ios-no-backup]');
    expect(patched.indexOf("isExcludedFromBackup = true")).toBeLessThan(
      patched.indexOf("super.application(application, didFinishLaunchingWithOptions: launchOptions)"),
    );

    // Running the transform twice must be identical.
    expect(plugin.applyIosNoBackupAppDelegate(patched)).toBe(patched);

    // Re-running over an older marked block replaces it cleanly with the current block.
    const outdated = SAMPLE_EXPO55_SWIFT_APP_DELEGATE.replace(
      "    return super.application",
      "    // @fieldops-ios-no-backup-begin\n    // old body\n    // @fieldops-ios-no-backup-end\n    return super.application",
    );
    expect(plugin.applyIosNoBackupAppDelegate(outdated)).toBe(patched);
  });

  test("iOS no-backup plugin fails closed if AppDelegate launch anchor or end marker is missing", () => {
    const plugin = require("../../../apps/fieldops/plugins/with-fieldops-ios-no-backup");
    expect(() => plugin.applyIosNoBackupAppDelegate("public class AppDelegate {}")).toThrow(
      /didFinishLaunchingWithOptions/,
    );
    const brokenMarker = SAMPLE_EXPO55_SWIFT_APP_DELEGATE.replace(
      "    return super.application",
      "    // @fieldops-ios-no-backup-begin\n    // truncated block without end marker\n    return super.application",
    );
    expect(() => plugin.applyIosNoBackupAppDelegate(brokenMarker)).toThrow(
      /without matching \/\/ @fieldops-ios-no-backup-end/,
    );
  });
});
