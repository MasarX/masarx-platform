const { applyFieldopsMainApplicationDevSupport } = require(
  "../../../apps/fieldops/plugins/with-fieldops-android-cleartext"
);

test("configures developer support on the Expo SDK 55 React host", () => {
  const input = `
    ExpoReactHostFactory.getDefaultReactHost(
      context = applicationContext,
      packageList = PackageList(this).packages
    )
  `;
  const output = applyFieldopsMainApplicationDevSupport(input);

  expect(output).toContain(
    "useDevSupport = BuildConfig.DEBUG && !BuildConfig.FIELDOPS_EMBED_DEBUG_BUNDLE,"
  );
  expect(output).toContain("packageList = PackageList(this).packages");
  expect(applyFieldopsMainApplicationDevSupport(output)).toBe(output);
});
