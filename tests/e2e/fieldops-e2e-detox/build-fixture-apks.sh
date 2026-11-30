#!/usr/bin/env bash
set -euo pipefail
umask 077

# The app embeds the job-local public config during the release bundle build.
source "$RUNNER_TEMP/disposable-backend/connection.env"
[[ "$SUPABASE_URL" =~ ^http://127\.0\.0\.1:[0-9]+$ && -n "$SUPABASE_ANON_KEY" ]]
export ENV_FILE=/dev/null EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1 SENTRY_DISABLE_AUTO_UPLOAD=true
export FIELDOPS_ANDROID_EMULATOR_SUPABASE_URL="$SUPABASE_URL" EXPO_PUBLIC_SUPABASE_URL="$SUPABASE_URL"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="$SUPABASE_ANON_KEY" EXPO_PUBLIC_SUPABASE_ANON_KEY="$SUPABASE_ANON_KEY"
export FIELDOPS_ANDROID_NATIVE_BUILD_ROOT="$RUNNER_TEMP/fieldops-fixture-native"
export DETOX_PROJECT="$GITHUB_WORKSPACE/tests/e2e/fieldops-e2e-detox"
export FIELDOPS_DETOX_LOCATION_FIXTURE="$DETOX_PROJECT/location-fixture"
export DETOX_MAVEN_DIR="$GITHUB_WORKSPACE/node_modules/detox/Detox-android"
DETOX_VERSION=$(node -p 'require("./node_modules/detox/package.json").version')
export DETOX_VERSION

log=$(mktemp "$RUNNER_TEMP/fieldops-fixture-build.XXXXXX")
trap 'rm -f -- "$log"' EXIT
cd "$GITHUB_WORKSPACE/apps/fieldops"
# Expo links its published location artifact without including an :expo-location subproject.
FIELDOPS_DETOX_LOCATION_MAVEN=$(node <<'NODE'
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const configPath = require.resolve('expo-location/expo-module.config.json');
const { repository, groupId, artifactId, version } = require(configPath).android.publication;
const metadataPath = join(dirname(configPath), repository, ...groupId.split('.'), artifactId,
  version, `${artifactId}-${version}.module`);
const { variants } = JSON.parse(readFileSync(metadataPath, 'utf8'));
const group = 'com.google.android.gms';
const moduleName = 'play-services-location';
const versions = new Set(variants.flatMap(variant => variant.dependencies ?? [])
  .filter(dependency => dependency.group === group && dependency.module === moduleName)
  .map(dependency => dependency.version?.requires));
assert.equal(versions.size, 1, 'Expo Location must publish one Play services location version');
const [locationVersion] = versions;
assert.match(locationVersion, /^\d+\.\d+\.\d+$/);
console.log(`${group}:${moduleName}:${locationVersion}`);
NODE
)
export FIELDOPS_DETOX_LOCATION_MAVEN

if ! node ../../node_modules/expo/bin/cli prebuild --platform android --no-install \
  --template ../../node_modules/expo/template.tgz > "$log" 2>&1; then
  echo '::error::FieldOps Expo Android prebuild failed.'
  exit 1
fi
report_build_resources() {
  printf 'Gradle resources %s: disk free 1 KiB blocks and inodes (workspace, runner temp, home)\n' "$1"
  df -k --output=avail,iavail -- "$GITHUB_WORKSPACE" "$RUNNER_TEMP" "$HOME" ||
    echo '::warning::Could not measure free disk space for the Gradle build.'
  awk '/^MemAvailable:/ { print }' /proc/meminfo ||
    echo '::warning::Could not measure available runner memory for the Gradle build.'
}

report_build_resources 'before build'
if ! android/gradlew -p android --no-daemon --console=plain --stacktrace --init-script "$DETOX_PROJECT/android.init.gradle" \
  -Pandroid.builder.sdkDownload=false -PreactNativeArchitectures=arm64-v8a,x86_64 \
  :app:assembleRelease :app:assembleAndroidTest :fieldopsLocationFixture:assembleDebug > "$log" 2>&1; then
  node - "$log" <<'NODE'
const { readFileSync } = require('node:fs');
const { environmentSecrets, gradleFailureTail } = require('../../scripts/ci-hosted/diagnostics.cjs');
const log = readFileSync(process.argv[2], 'utf8');
const secrets = [...environmentSecrets(), process.env.RUNNER_TEMP, process.env.GITHUB_WORKSPACE, process.env.HOME];
process.stderr.write(gradleFailureTail(log, secrets) + '\n');
NODE
  report_build_resources 'after failure'
  echo '::error::FieldOps Android release bundle or Detox instrumentation build failed.'
  exit 1
fi

outputs="$FIELDOPS_ANDROID_NATIVE_BUILD_ROOT/gradle-app/outputs/apk"
app="$outputs/release/app-release.apk"
test_apk="$outputs/androidTest/release/app-release-androidTest.apk"
tools="$ANDROID_HOME/build-tools/$ANDROID_BUILD_TOOLS"
signer() {
  "$tools/apksigner" verify --print-certs "$1" | awk '/^Signer #[0-9]+ certificate SHA-256 digest: / {print $NF}'
}
certificate=$(signer "$app")
[[ "$certificate" =~ ^[a-f0-9]{64}$ && "$certificate" = "$(signer "$test_apk")" ]]
test "$("$tools/aapt" dump badging "$app" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")" = "$NEXT_PUBLIC_ANDROID_PACKAGE_FIELDOPS"
manifest=$("$tools/aapt" dump xmltree "$test_apk" AndroidManifest.xml)
grep -Fq '="androidx.test.runner.AndroidJUnitRunner"' <<< "$manifest"
grep -F 'android:targetPackage(' <<< "$manifest" | grep -Fq "=\"$NEXT_PUBLIC_ANDROID_PACKAGE_FIELDOPS\""
mkdir "$FIELDOPS_DETOX_APK_DIR"
cp "$app" "$FIELDOPS_DETOX_APK_DIR/fieldops.apk"
cp "$test_apk" "$FIELDOPS_DETOX_APK_DIR/fieldops-androidTest.apk"
cp "$FIELDOPS_ANDROID_NATIVE_BUILD_ROOT/location-fixture/outputs/apk/debug/fieldopsLocationFixture-debug.apk" \
  "$FIELDOPS_DETOX_APK_DIR/location-fixture.apk"
echo 'FieldOps test-only APK and instrumentation signatures match.'
