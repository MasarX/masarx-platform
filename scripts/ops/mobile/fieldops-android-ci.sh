#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  install)
    sdk="${ANDROID_HOME:?The runner did not set ANDROID_HOME}"
    sdkmanager="$sdk/cmdline-tools/latest/bin/sdkmanager"
    need_npm=true
    if [[ "${WORKSPACE_DEPENDENCIES_CACHE_HIT:-}" == true && -s node_modules/.package-lock.json ]]; then
      need_npm=false
    fi
    need_sdk=false
    for pkg_dir in \
      "$sdk/platforms/android-36" \
      "$sdk/build-tools/$ANDROID_BUILD_TOOLS" \
      "$sdk/ndk/27.1.12297006" \
      "$sdk/cmake/3.22.1"; do
      if [[ ! -f "$pkg_dir/source.properties" ]]; then
        need_sdk=true
        break
      fi
    done
    if [[ "$need_sdk" == true && ! -x "$sdkmanager" ]]; then
      echo '::error::Android SDK manager is missing or not executable.'
      exit 1
    fi
    if [[ "$need_npm" == true && "$need_sdk" == true ]]; then
      npm ci --ignore-scripts --no-audit --no-fund &
      npm_pid=$!
      "$sdkmanager" "platforms;android-36" "build-tools;$ANDROID_BUILD_TOOLS" "ndk;27.1.12297006" "cmake;3.22.1" &
      sdk_pid=$!
      npm_status=0
      sdk_status=0
      wait "$npm_pid" || npm_status=$?
      wait "$sdk_pid" || sdk_status=$?
      if (( npm_status != 0 )); then
        exit "$npm_status"
      fi
      if (( sdk_status != 0 )); then
        exit "$sdk_status"
      fi
    elif [[ "$need_npm" == true ]]; then
      npm ci --ignore-scripts --no-audit --no-fund
    elif [[ "$need_sdk" == true ]]; then
      "$sdkmanager" "platforms;android-36" "build-tools;$ANDROID_BUILD_TOOLS" "ndk;27.1.12297006" "cmake;3.22.1"
    fi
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
