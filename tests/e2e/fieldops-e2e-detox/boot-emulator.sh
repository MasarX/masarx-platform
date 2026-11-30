#!/usr/bin/env bash
set -euo pipefail

# https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md#android
sdk_tools="${ANDROID_HOME:?Missing Android SDK}/cmdline-tools/latest/bin"
image='system-images;android-35;google_apis;x86_64'
avd=fieldops-api-35
emulator_output="$RUNNER_TEMP/fieldops-emulator-live.log"
boot_log="$RUNNER_TEMP/fieldops-emulator.log"

record_boot_log() {
  local status=$?

  if [[ -f "$emulator_output" ]]; then
    # This snapshot ends before Detox installs either APK.
    cp -- "$emulator_output" "$boot_log"
    if (( status != 0 )); then
      printf '::group::Android emulator startup output\n'
      tail -n 80 "$boot_log"
      printf '::endgroup::\n'
    fi
  fi
  return "$status"
}
trap record_boot_log EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"$sdk_tools/sdkmanager" --install platform-tools emulator "$image"
printf 'no\n' | "$sdk_tools/avdmanager" create avd --name "$avd" --package "$image"

emulator -avd "$avd" -accel on \
  -no-window -no-snapshot -no-audio -no-boot-anim -gpu swiftshader_indirect \
  > "$emulator_output" 2>&1 &
emulator_pid=$!

while :; do
  if ! kill -0 "$emulator_pid" 2>/dev/null; then
    status=0
    wait "$emulator_pid" || status=$?
    printf '::error::Android emulator exited before boot completed (status %s).\n' "$status"
    exit "$(( status == 0 ? 1 : status ))"
  fi
  if [[ "$(adb -e get-state 2>/dev/null)" == device ]] &&
    [[ "$(adb -e shell getprop sys.boot_completed | tr -d '\r')" == 1 ]]; then
    break
  fi
  sleep 5
done
