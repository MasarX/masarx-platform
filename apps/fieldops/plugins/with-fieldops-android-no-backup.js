const fs = require("node:fs");
const path = require("node:path");
const { AndroidConfig, createRunOncePlugin, withAndroidManifest, withDangerousMod } = require("@expo/config-plugins");

const PLUGIN_NAME = "with-fieldops-android-no-backup";
const RULES_NAME = "fieldops_data_extraction_rules";
const DOMAINS = [
  "root", "file", "database", "sharedpref", "external",
  "device_root", "device_file", "device_database", "device_sharedpref",
];

function excludeAll(section) {
  return [
    `  <${section}>`,
    ...DOMAINS.map((domain) => `    <exclude domain="${domain}" path="." />`),
    `  </${section}>`,
  ];
}

// Android 12+ ignores allowBackup=false for phone-to-phone transfer; only these rules stop it.
const DATA_EXTRACTION_RULES = [
  '<?xml version="1.0" encoding="utf-8"?>',
  "<data-extraction-rules>",
  ...excludeAll("cloud-backup"),
  ...excludeAll("device-transfer"),
  "</data-extraction-rules>",
  "",
].join("\n");

/**
 * Replaces any rules already in the manifest. expo-secure-store adds its own when its config plugin runs, and
 * those exclude only its own preferences; ours cover them. It leaves rules it does not know unchanged.
 */
function applyNoBackupManifest(androidManifest) {
  const { $ } = AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  $["android:allowBackup"] = "false";
  delete $["android:fullBackupContent"];
  $["android:dataExtractionRules"] = `@xml/${RULES_NAME}`;
  return androidManifest;
}

function withFieldopsAndroidNoBackup(config) {
  const nextConfig = withAndroidManifest(config, (manifestConfig) => {
    manifestConfig.modResults = applyNoBackupManifest(manifestConfig.modResults);
    return manifestConfig;
  });
  return withDangerousMod(nextConfig, ["android", (modConfig) => {
    const directory = path.join(modConfig.modRequest.platformProjectRoot, "app/src/main/res/xml");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, `${RULES_NAME}.xml`), DATA_EXTRACTION_RULES);
    return modConfig;
  }]);
}

module.exports = createRunOncePlugin(withFieldopsAndroidNoBackup, PLUGIN_NAME, "1.0.0");
module.exports.applyNoBackupManifest = applyNoBackupManifest;
module.exports.DATA_EXTRACTION_RULES = DATA_EXTRACTION_RULES;
