#!/usr/bin/env bash
set -euo pipefail
umask 077

suite=tests/e2e/fieldops-e2e-detox
mode=${1:-}
case "$mode" in
  smoke) ;;
  fixture)
    source "$RUNNER_TEMP/disposable-backend/connection.env"
    [[ "$SUPABASE_URL" =~ ^http://127\.0\.0\.1:([0-9]+)$ ]]
    port="${BASH_REMATCH[1]}"
    emulator_url="${FIELDOPS_FIXTURE_EMULATOR_SUPABASE_URL:-$SUPABASE_URL}"
    [[ "$emulator_url" =~ ^http://127\.0\.0\.1:([0-9]+)$ ]]
    emulator_port="${BASH_REMATCH[1]}"
    adb -e reverse "tcp:$emulator_port" "tcp:$port"
    location_fixture="$FIELDOPS_DETOX_APK_DIR/location-fixture.apk"
    aapt="$ANDROID_HOME/build-tools/$ANDROID_BUILD_TOOLS/aapt"
    FIELDOPS_LOCATION_FIXTURE_PACKAGE=$("$aapt" dump badging "$location_fixture" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")
    [[ "$FIELDOPS_LOCATION_FIXTURE_PACKAGE" =~ ^[a-z][a-z0-9.]+$ ]]
    export FIELDOPS_LOCATION_FIXTURE_PACKAGE
    adb -e install "$location_fixture"
    # Play services requires a runtime location grant as well as mock-app selection.
    adb -e shell pm grant "$FIELDOPS_LOCATION_FIXTURE_PACKAGE" android.permission.ACCESS_COARSE_LOCATION
    adb -e shell appops set "$FIELDOPS_LOCATION_FIXTURE_PACKAGE" android:mock_location allow
    ;;
  *) echo 'Expected Detox mode: smoke or fixture' >&2; exit 1 ;;
esac

results=$(mktemp -d "$RUNNER_TEMP/fieldops-detox.XXXXXX")
trap 'rm -rf -- "$results"' EXIT
export FIELDOPS_DETOX_RAW="$results"

status=0
npm exec -- detox test --config-path "$suite/.detoxrc.js" --configuration android.ci \
  --artifacts-location "$results/artifacts/" \
  --json --outputFile "$results/results.json" --runTestsByPath "$suite/$mode.e2e.js" \
  > "$results/detox.log" 2>&1 || status=$?

node "$suite/hosted-evidence.cjs" "$mode" "$results" "$RUNNER_TEMP/fieldops-detox-evidence" "$status"

if [[ ! -s "$results/results.json" ]]; then
  echo '::error::Detox did not produce case results. Check runner and instrumentation initialization.'
  exit 1
fi
jq -er '.testResults[].assertionResults[] | "\(.fullName): \(.status)"' "$results/results.json" \
  | tee -a "$GITHUB_STEP_SUMMARY"
jq -e '.numTotalTests > 0 and .numPassedTests == .numTotalTests' "$results/results.json" >/dev/null
exit "$status"
