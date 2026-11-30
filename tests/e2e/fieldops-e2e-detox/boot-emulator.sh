#!/usr/bin/env bash
set -euo pipefail

# https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md#android
sdk_tools="${ANDROID_HOME:?Missing Android SDK}/cmdline-tools/latest/bin"
image='system-images;android-35;google_apis;x86_64'
avd=fieldops-api-35

"$sdk_tools/sdkmanager" --install emulator "$image"
printf 'no\n' | "$sdk_tools/avdmanager" create avd --name "$avd" --package "$image"

"$ANDROID_HOME/emulator/emulator" -avd "$avd" -accel on \
  -no-window -no-snapshot -no-audio -no-boot-anim -gpu swiftshader_indirect \
  > "$RUNNER_TEMP/fieldops-emulator.log" 2>&1 &
emulator_pid=$!

adb -e wait-for-device
until [[ "$(adb -e shell getprop sys.boot_completed | tr -d '\r')" == 1 ]]; do
  kill -0 "$emulator_pid"
  sleep 60
done
