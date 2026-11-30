#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  install)
    sdkmanager="${ANDROID_HOME:?The runner did not set ANDROID_HOME}/cmdline-tools/latest/bin/sdkmanager"
    if [[ ! -x "$sdkmanager" ]]; then
      echo '::error::Android SDK manager is missing or not executable.'
      exit 1
    fi
    npm ci --ignore-scripts --no-audit --no-fund
    "$sdkmanager" "platforms;android-36" "build-tools:$ANDROID_BUILD_TOOLS" "ndk;27.1.12297006" "cmake;3.22.1"
    ;;
  prebuild)
    expo=../../node_modules/expo
    node "$expo/bin/cli" prebuild --platform android --no-install --template "$expo/template.tgz"
    ;;
  *)
    echo 'Usage: fieldops-android-ci.sh install|prebuild' >&2
    exit 2
    ;;
esac
