#!/usr/bin/env bash
set -euo pipefail
umask 077

# The warmer builds APKs without running them. Detox embeds the disposable backend connection.
if [[ "${1:-}" == --warm-cache ]]; then
  SUPABASE_URL=http://127.0.0.1:1
  SUPABASE_ANON_KEY=cache-build-only
else
  source "$RUNNER_TEMP/disposable-backend/connection.env"
  if [[ -n "${FIELDOPS_FIXTURE_EMULATOR_SUPABASE_URL:-}" ]]; then
    SUPABASE_URL="$FIELDOPS_FIXTURE_EMULATOR_SUPABASE_URL"
  fi
fi
[[ "$SUPABASE_URL" =~ ^http://127\.0\.0\.1:[0-9]+$ && -n "$SUPABASE_ANON_KEY" ]]
export ENV_FILE=/dev/null EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1 SENTRY_DISABLE_AUTO_UPLOAD=true
export FIELDOPS_ANDROID_EMULATOR_SUPABASE_URL="$SUPABASE_URL" EXPO_PUBLIC_SUPABASE_URL="$SUPABASE_URL"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="$SUPABASE_ANON_KEY" EXPO_PUBLIC_SUPABASE_ANON_KEY="$SUPABASE_ANON_KEY"
export FIELDOPS_ANDROID_NATIVE_BUILD_ROOT="$RUNNER_TEMP/fieldops-fixture-native"
export DETOX_PROJECT="$GITHUB_WORKSPACE/tests/e2e/fieldops-e2e-detox"
export FIELDOPS_DETOX_LOCATION_FIXTURE="$DETOX_PROJECT/location-fixture"
export DETOX_MAVEN_DIR="$GITHUB_WORKSPACE/node_modules/detox/Detox-android"
DETOX_VERSION=$(node "$GITHUB_WORKSPACE/scripts/ops/mobile/fieldops-detox-archive.cjs" --version)
installed_detox_version=$(node -p 'require(process.argv[1]).version' "$GITHUB_WORKSPACE/node_modules/detox/package.json")
if [[ "$installed_detox_version" != "$DETOX_VERSION" ]]; then
  echo '::error::Installed Detox version does not match the root lockfile.'
  exit 1
fi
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

gradle_args=()
if [[ "${FIELDOPS_GRADLE_CACHE_HIT:-}" == true ]]; then
  gradle_args+=(--offline)
  echo "Verified Gradle cache hit. Gradle dependency resolution is offline."
fi
report_build_resources 'before build'
if ! android/gradlew -p android --no-daemon --console=plain --stacktrace "${gradle_args[@]}" \
  --init-script "$DETOX_PROJECT/android.init.gradle" \
  -Pandroid.builder.sdkDownload=false -PreactNativeArchitectures=arm64-v8a,x86_64 \
  :app:assembleRelease :app:assembleAndroidTest :fieldopsLocationFixture:assembleDebug > "$log" 2>&1; then
  node "$DETOX_PROJECT/gradle-failure.cjs" "$log"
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
mkdir -p "$FIELDOPS_DETOX_APK_DIR"
cp "$app" "$FIELDOPS_DETOX_APK_DIR/fieldops.apk"
cp "$test_apk" "$FIELDOPS_DETOX_APK_DIR/fieldops-androidTest.apk"
cp "$FIELDOPS_ANDROID_NATIVE_BUILD_ROOT/location-fixture/outputs/apk/debug/fieldopsLocationFixture-debug.apk" \
  "$FIELDOPS_DETOX_APK_DIR/location-fixture.apk"
(cd "$FIELDOPS_DETOX_APK_DIR" && sha256sum fieldops.apk fieldops-androidTest.apk location-fixture.apk > apks.sha256)
echo 'FieldOps test-only APK and instrumentation signatures match.'
