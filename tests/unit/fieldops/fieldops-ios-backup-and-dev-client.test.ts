const loadPublicEnvMock = jest.fn();

async function loadBuildConfig() {
  jest.doMock("../../../scripts/utils/load-public-env", () => ({
    loadPublicEnv: loadPublicEnvMock,
  }));
  return (await import("../../../apps/fieldops/app.config")).default;
}

function pluginNames(plugins: unknown): string[] {
  if (!Array.isArray(plugins)) return [];
  return plugins.map((entry) => (typeof entry === "string" ? entry : Array.isArray(entry) ? String(entry[0]) : ""));
}

const SAMPLE_SWIFT_APP_DELEGATE = `import Expo
import React
import ReactAppDependencyProvider

@UIApplicationMain
public class AppDelegate: ExpoAppDelegate {
  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}
`;

describe("FieldOps release config (expo-dev-client gating and iOS no-backup plugin)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    loadPublicEnvMock.mockReset();
    process.env = { ...originalEnv };
    delete process.env.FIELDOPS_BUILD_PROFILE;
    delete process.env.EAS_BUILD;
    process.env.NEXT_PUBLIC_IOS_BUNDLE_IDENTIFIER_FIELDOPS = "com.masarx.fieldops";
    process.env.NEXT_PUBLIC_ANDROID_PACKAGE_FIELDOPS = "com.masarx.fieldops";
    process.env.NEXT_PUBLIC_EAS_PROJECT_ID_FIELDOPS = "7f2e4d62-0a46-40ac-8f74-c98c3e8630f7";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://synthetic.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "synthetic-anon-key";
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test.each([
    { label: "local/CI unset profile", profile: undefined, easBuild: undefined, expectedDevClient: true },
    { label: "development profile", profile: "development", easBuild: "true", expectedDevClient: true },
    { label: "ci profile", profile: "ci", easBuild: "true", expectedDevClient: true },
    { label: "stg profile", profile: "stg", easBuild: "true", expectedDevClient: false },
    { label: "production profile", profile: "production", easBuild: "true", expectedDevClient: false },
    { label: "production profile without EAS_BUILD", profile: "production", easBuild: undefined, expectedDevClient: false },
    { label: "EAS build without profile", profile: undefined, easBuild: "true", expectedDevClient: false },
  ])("resolved plugins for $label include expo-dev-client=$expectedDevClient", async ({ profile, easBuild, expectedDevClient }) => {
    if (profile !== undefined) process.env.FIELDOPS_BUILD_PROFILE = profile;
    if (easBuild !== undefined) process.env.EAS_BUILD = easBuild;

    const buildConfig = await loadBuildConfig();
    const output = buildConfig({
      config: {
        name: "Fieldops",
        slug: "fieldops",
        version: "1.0.0",
        // Include expo-dev-client in input config to verify release profiles strip it too.
        plugins: ["expo-dev-client"],
        ios: {},
        android: {},
      },
    } as Parameters<typeof buildConfig>[0]);

    const names = pluginNames(output.plugins);
    if (expectedDevClient) {
      expect(names.filter((name) => name === "expo-dev-client")).toHaveLength(1);
    } else {
      expect(names).not.toContain("expo-dev-client");
    }
    expect(names).toContain("./plugins/with-fieldops-ios-no-backup");
  });

  test("iOS no-backup plugin patches Swift AppDelegate idempotently to exclude SQLite, WAL/SHM, and photo paths", () => {
    const plugin = require("../../../apps/fieldops/plugins/with-fieldops-ios-no-backup");
    const patched = plugin.applyIosNoBackupAppDelegate(SAMPLE_SWIFT_APP_DELEGATE);

    expect(patched).toContain("isExcludedFromBackup = true");
    expect(patched).toContain("SQLite");
    expect(patched).toContain("SQLite_masarx");
    expect(patched).toContain("fieldops.db");
    expect(patched).toContain("fieldops.db-wal");
    expect(patched).toContain("fieldops.db-shm");
    expect(patched).toContain("Camera");
    expect(patched.indexOf("isExcludedFromBackup = true")).toBeLessThan(
      patched.indexOf("super.application(application, didFinishLaunchingWithOptions: launchOptions)"),
    );

    // Running the transform twice must be idempotent.
    expect(plugin.applyIosNoBackupAppDelegate(patched)).toBe(patched);
  });

  test("iOS no-backup plugin fails closed if AppDelegate launch anchor is missing", () => {
    const plugin = require("../../../apps/fieldops/plugins/with-fieldops-ios-no-backup");
    expect(() => plugin.applyIosNoBackupAppDelegate("public class AppDelegate {}")).toThrow(
      /didFinishLaunchingWithOptions/,
    );
  });
});
