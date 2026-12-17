#!/usr/bin/env bash
set -euo pipefail

# https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md#android
sdk_tools="${ANDROID_HOME:?Missing Android SDK}/cmdline-tools/latest/bin"
image="${FIELDOPS_ANDROID_SYSTEM_IMAGE:?Missing FieldOps Android system image configuration}"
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

# Use the same directory for AVD creation and discovery.
# https://developer.android.com/tools/variables#android_avd_home
export ANDROID_AVD_HOME="$RUNNER_TEMP/fieldops-avd"
mkdir -p "$ANDROID_AVD_HOME"
printf 'no\n' | "$sdk_tools/avdmanager" create avd --name "$avd" --package "$image" \
  --path "$ANDROID_AVD_HOME/$avd.avd"
if ! emulator -list-avds | grep -Fx "$avd"; then
  echo '::error::The Android emulator could not discover the AVD created for this job.'
  exit 1
fi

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
  # observable-polling -- Check emulator liveness and adb boot completion within the job timeout.
  sleep 5
done
