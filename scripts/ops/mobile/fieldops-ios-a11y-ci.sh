#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
APP_DIR="$ROOT_DIR/apps/fieldops"
CONFIG_PATH="$ROOT_DIR/config/ci/fieldops-ios.json"
SWIFT_TEST="$ROOT_DIR/tests/e2e/fieldops-ios-a11y/FieldOpsAlertA11yUITests.swift"
OBJC_OBSERVER="$ROOT_DIR/tests/e2e/fieldops-ios-a11y/FieldOpsIosA11yObserver.m"
REPORT_DIR="$ROOT_DIR/ci-reports/fieldops-ios-a11y"

read_config() {
  node -e "const cfg = require(process.argv[1]); const value = cfg[process.argv[2]]; if (!value) process.exit(1); process.stdout.write(String(value));" "$CONFIG_PATH" "$1"
}

resolve_xcodeproj_ruby() {
  local candidate_rubies=()
  local candidate_gem_paths=()
  local pod_bin=""
  local pod_shebang=""
  local pod_real=""
  local pod_libexec=""
  local brew_cocoapods=""
  local brew_ruby=""

  if command -v ruby >/dev/null 2>&1; then
    candidate_rubies+=("$(command -v ruby)")
  fi
  if command -v brew >/dev/null 2>&1; then
    brew_ruby="$(brew --prefix ruby 2>/dev/null || true)"
    if [[ -n "$brew_ruby" && -x "$brew_ruby/bin/ruby" ]]; then
      candidate_rubies+=("$brew_ruby/bin/ruby")
    fi
    brew_cocoapods="$(brew --prefix cocoapods 2>/dev/null || true)"
    if [[ -n "$brew_cocoapods" && -d "$brew_cocoapods/libexec" ]]; then
      candidate_gem_paths+=("$brew_cocoapods/libexec")
    fi
  fi
  if command -v pod >/dev/null 2>&1; then
    pod_bin="$(command -v pod)"
    pod_shebang="$(head -n 1 "$pod_bin" | sed -n 's/^#![[:space:]]*//p')"
    if [[ "$pod_shebang" == *"/env "* ]]; then
      pod_shebang="$(command -v "${pod_shebang##* }" 2>/dev/null || true)"
    else
      pod_shebang="${pod_shebang%% *}"
    fi
    if [[ -n "$pod_shebang" && -x "$pod_shebang" && "$(basename "$pod_shebang")" == ruby* ]]; then
      candidate_rubies+=("$pod_shebang")
    fi
    pod_real="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$pod_bin" 2>/dev/null || true)"
    if [[ -n "$pod_real" ]]; then
      pod_libexec="$(cd "$(dirname "$pod_real")/.." && pwd)/libexec"
      if [[ -d "$pod_libexec" ]]; then
        candidate_gem_paths+=("$pod_libexec")
      fi
    fi
  fi

  local ruby_bin=""
  local gem_dir=""
  local combined_gem_path=""
  for ruby_bin in ${candidate_rubies[@]+"${candidate_rubies[@]}"}; do
    if "$ruby_bin" -e "require 'xcodeproj'" >/dev/null 2>&1; then
      XCODEPROJ_RUBY="$ruby_bin"
      XCODEPROJ_GEM_PATH="${GEM_PATH:-}"
      return 0
    fi
    for gem_dir in ${candidate_gem_paths[@]+"${candidate_gem_paths[@]}"}; do
      combined_gem_path="${gem_dir}${GEM_PATH:+:${GEM_PATH}}"
      if GEM_PATH="$combined_gem_path" "$ruby_bin" -e "require 'xcodeproj'" >/dev/null 2>&1; then
        XCODEPROJ_RUBY="$ruby_bin"
        XCODEPROJ_GEM_PATH="$combined_gem_path"
        return 0
      fi
    done
  done

  echo "::error::Unable to locate a Ruby interpreter with the 'xcodeproj' gem installed (checked PATH ruby, Homebrew ruby, and CocoaPods libexec)." >&2
  return 1
}

case "${1:-}" in
  install)
    cd "$ROOT_DIR"
    npm ci --ignore-scripts --no-audit --no-fund
    ;;
  prebuild)
    BUNDLE_ID="$(read_config bundle_identifier)"
    TEST_TARGET="$(read_config test_target_name)"
    MIN_IOS="$(read_config min_ios_deployment_target)"
    HARNESS_FLAG="$(read_config harness_env_flag)"

    export CI=true
    export ENV_FILE=/dev/null
    export EXPO_NO_DOTENV=1
    export EXPO_NO_TELEMETRY=1
    export SENTRY_DISABLE_AUTO_UPLOAD=true
    export NEXT_PUBLIC_IOS_BUNDLE_IDENTIFIER_FIELDOPS="$BUNDLE_ID"
    export NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:54321"
    export EXPO_PUBLIC_SUPABASE_URL="http://127.0.0.1:54321"
    SYNTHETIC_KEY="$(node -e "process.stdout.write('sb_publishable_' + require('node:crypto').randomBytes(16).toString('hex'))")"
    export NEXT_PUBLIC_SUPABASE_ANON_KEY="$SYNTHETIC_KEY"
    export EXPO_PUBLIC_SUPABASE_ANON_KEY="$SYNTHETIC_KEY"
    export "${HARNESS_FLAG}=1"

    cd "$APP_DIR"
    EXPO_DIR="$(node -p "require('node:path').dirname(require.resolve('expo/package.json', { paths: [process.cwd()] }))")"
    rm -rf ios
    node "$ROOT_DIR/scripts/ops/mobile/run-fieldops-expo.js" prebuild \
      --platform ios \
      --no-install \
      --template "$EXPO_DIR/template.tgz"

    NODE_BIN="$(command -v node)"
    cat > "$APP_DIR/ios/.xcode.env.local" <<EOF
export NODE_BINARY="${NODE_BIN}"
export CI=true
export ENV_FILE=/dev/null
export EXPO_NO_DOTENV=1
export EXPO_NO_TELEMETRY=1
export SENTRY_DISABLE_AUTO_UPLOAD=true
export ${HARNESS_FLAG}=1
export NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:54321"
export EXPO_PUBLIC_SUPABASE_URL="http://127.0.0.1:54321"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="${SYNTHETIC_KEY}"
export EXPO_PUBLIC_SUPABASE_ANON_KEY="${SYNTHETIC_KEY}"
EOF

    XCODEPROJ_RUBY=""
    XCODEPROJ_GEM_PATH=""
    resolve_xcodeproj_ruby
    if [[ -n "$XCODEPROJ_GEM_PATH" ]]; then
      GEM_PATH="$XCODEPROJ_GEM_PATH" "$XCODEPROJ_RUBY" "$ROOT_DIR/scripts/ops/mobile/configure-fieldops-ios-xcuitest.rb" \
        --ios-dir "$APP_DIR/ios" \
        --swift-test "$SWIFT_TEST" \
        --objc-observer "$OBJC_OBSERVER" \
        --bundle-id "$BUNDLE_ID" \
        --target-name "$TEST_TARGET" \
        --min-ios "$MIN_IOS"
    else
      "$XCODEPROJ_RUBY" "$ROOT_DIR/scripts/ops/mobile/configure-fieldops-ios-xcuitest.rb" \
        --ios-dir "$APP_DIR/ios" \
        --swift-test "$SWIFT_TEST" \
        --objc-observer "$OBJC_OBSERVER" \
        --bundle-id "$BUNDLE_ID" \
        --target-name "$TEST_TARGET" \
        --min-ios "$MIN_IOS"
    fi

    cd "$APP_DIR/ios"
    LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pod install --ansi
    ;;
  test)
    BUNDLE_ID="$(read_config bundle_identifier)"
    TEST_TARGET="$(read_config test_target_name)"
    MIN_IOS="$(read_config min_ios_deployment_target)"
    MARKER="$(read_config native_announcement_marker)"
    HARNESS_FLAG="$(read_config harness_env_flag)"

    mkdir -p "$REPORT_DIR"
    XCODE_VERSION="$(xcodebuild -version | tr '\n' ' ')"
    XCODE_VERSION="${XCODE_VERSION% }"
    SWIFT_VERSION="$(xcrun swiftc --version 2>&1 | sed -n '1p')"
    echo "Active Xcode toolchain: ${XCODE_VERSION}"
    echo "Active Swift compiler: ${SWIFT_VERSION}"
    WORKSPACE="$(find "$APP_DIR/ios" -maxdepth 1 -name '*.xcworkspace' | head -n 1)"
    if [[ -z "$WORKSPACE" ]]; then
      echo '::error::Missing generated iOS xcworkspace under apps/fieldops/ios.' >&2
      exit 1
    fi
    SCHEME="$(basename "$WORKSPACE" .xcworkspace)"

    SIM_UDID="$(python3 - "$MIN_IOS" <<'PY'
import json
import re
import subprocess
import sys

min_ver = tuple(int(p) for p in sys.argv[1].split('.'))
data = json.loads(subprocess.check_output(['xcrun', 'simctl', 'list', 'devices', 'available', '--json'], text=True))
candidates = []
for runtime, devices in data.get('devices', {}).items():
    match = re.search(r'iOS-(\d+)-(\d+)', runtime)
    if not match:
        continue
    ver = (int(match.group(1)), int(match.group(2)))
    if ver < min_ver:
        continue
    for device in devices:
        if device.get('isAvailable') and 'iPhone' in device.get('name', ''):
            candidates.append((ver, device.get('name', ''), device.get('udid', '')))

if not candidates:
    sys.stderr.write('No available iPhone simulator matching minimum iOS version.\n')
    sys.exit(1)

candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
print(candidates[0][2])
PY
)"
    SIM_ARCH="$(uname -m)"
    DESTINATION="platform=iOS Simulator,id=${SIM_UDID},arch=${SIM_ARCH}"
    echo "Selected iOS Simulator UDID: $SIM_UDID (arch: $SIM_ARCH, scheme: $SCHEME, target: $TEST_TARGET)"
    xcrun simctl boot "$SIM_UDID" 2>/dev/null || true
    xcrun simctl bootstatus "$SIM_UDID" -b

    DERIVED_DATA="${RUNNER_TEMP:-/tmp}/fieldops-ios-a11y-derived"
    RESULT_BUNDLE="$REPORT_DIR/FieldOpsIosA11y.xcresult"
    rm -rf "$RESULT_BUNDLE"

    export CI=true
    export ENV_FILE=/dev/null
    export EXPO_NO_DOTENV=1
    export EXPO_NO_TELEMETRY=1
    export SENTRY_DISABLE_AUTO_UPLOAD=true
    export "${HARNESS_FLAG}=1"

    set +e
    xcodebuild build-for-testing \
      -workspace "$WORKSPACE" \
      -scheme "$SCHEME" \
      -configuration Release \
      -destination "$DESTINATION" \
      -derivedDataPath "$DERIVED_DATA" \
      ONLY_ACTIVE_ARCH=YES \
      CODE_SIGNING_ALLOWED=YES \
      CODE_SIGNING_REQUIRED=NO \
      CODE_SIGN_IDENTITY="-" \
      DEVELOPMENT_TEAM="" \
      2>&1 | tee "$REPORT_DIR/xcodebuild.log"
    BUILD_STATUS=${PIPESTATUS[0]}
    set -e

    if [[ "$BUILD_STATUS" -ne 0 ]]; then
      cat > "$REPORT_DIR/summary.txt" <<EOF
scheme=${SCHEME}
test_target=${TEST_TARGET}
xcode_version=${XCODE_VERSION}
swift_version=${SWIFT_VERSION}
simulator_udid=${SIM_UDID}
xcodebuild_status=${BUILD_STATUS}
native_announcement_count=0
EOF
      cat "$REPORT_DIR/summary.txt"
      echo "::error::FieldOps iOS Simulator build-for-testing failed (exit ${BUILD_STATUS})." >&2
      exit "$BUILD_STATUS"
    fi

    PRODUCTS_DIR="$DERIVED_DATA/Build/Products/Release-iphonesimulator"
    APP_BUNDLE="$PRODUCTS_DIR/${SCHEME}.app"
    if [[ ! -d "$APP_BUNDLE" ]]; then
      APP_BUNDLE="$(find "$PRODUCTS_DIR" -maxdepth 1 -name '*.app' ! -name '*-Runner.app' -type d | head -n 1)"
    fi
    if [[ -z "$APP_BUNDLE" || ! -d "$APP_BUNDLE" ]]; then
      echo "::error::Built iOS Simulator .app bundle not found under ${PRODUCTS_DIR}." >&2
      exit 1
    fi

    XCTEST_BUNDLE="$PRODUCTS_DIR/${TEST_TARGET}-Runner.app/PlugIns/${TEST_TARGET}.xctest"
    if [[ ! -d "$XCTEST_BUNDLE" ]]; then
      echo "::error::Built XCUITest bundle not found at ${XCTEST_BUNDLE}." >&2
      exit 1
    fi

    XCTESTRUN_FILE="$(find "$DERIVED_DATA/Build/Products" -maxdepth 1 -name "${SCHEME}_*.xctestrun" -type f | head -n 1)"
    if [[ -z "$XCTESTRUN_FILE" || ! -f "$XCTESTRUN_FILE" ]]; then
      echo "::error::Generated .xctestrun file not found under ${DERIVED_DATA}/Build/Products." >&2
      exit 1
    fi

    # Install the built simulator app before revoking camera access so TCC records
    # an explicit denial for the app bundle ID prior to test launch.
    xcrun simctl install "$SIM_UDID" "$APP_BUNDLE"
    xcrun simctl privacy "$SIM_UDID" revoke camera "$BUNDLE_ID"

    set +e
    xcodebuild test-without-building \
      -xctestrun "$XCTESTRUN_FILE" \
      -destination "$DESTINATION" \
      -resultBundlePath "$RESULT_BUNDLE" \
      -only-testing:"${TEST_TARGET}/FieldOpsAlertA11yUITests" \
      2>&1 | tee -a "$REPORT_DIR/xcodebuild.log"
    XCODEBUILD_STATUS=${PIPESTATUS[0]}
    set -e

    xcrun simctl spawn "$SIM_UDID" log show \
      --predicate "eventMessage CONTAINS \"${MARKER}\" OR eventMessage CONTAINS \"[FIELDOPS_IOS_A11Y_OBSERVER\"" \
      --last 15m \
      --style compact \
      > "$REPORT_DIR/native-announcements.log" 2>&1 || true

    ANNOUNCEMENT_COUNT="$(grep -Fc "$MARKER" "$REPORT_DIR/native-announcements.log" || true)"
    cat > "$REPORT_DIR/summary.txt" <<EOF
scheme=${SCHEME}
test_target=${TEST_TARGET}
xcode_version=${XCODE_VERSION}
swift_version=${SWIFT_VERSION}
simulator_udid=${SIM_UDID}
xcodebuild_status=${XCODEBUILD_STATUS}
native_announcement_count=${ANNOUNCEMENT_COUNT}
EOF
    cat "$REPORT_DIR/summary.txt"

    if [[ "$XCODEBUILD_STATUS" -ne 0 ]]; then
      echo "::error::FieldOps iOS Simulator XCUITest failed (exit ${XCODEBUILD_STATUS})." >&2
      exit "$XCODEBUILD_STATUS"
    fi

    if [[ "$ANNOUNCEMENT_COUNT" -lt 10 ]]; then
      echo "::error::Expected at least 10 native RCTAccessibilityManager iOS announcements, observed ${ANNOUNCEMENT_COUNT}." >&2
      exit 1
    fi
    ;;
  *)
    echo 'Usage: fieldops-ios-a11y-ci.sh install|prebuild|test' >&2
    exit 2
    ;;
esac
