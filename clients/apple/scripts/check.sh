#!/bin/sh
# Builds and tests the Apple clients on a Mac with Xcode (see docs/apple.md).
# Usage: scripts/check.sh [core|ios|tvos|all]   (default: all)
# Environment:
#   LANTERN_APPLE_OUT        disk-backed results parent (default: ./.build/apple-check)
#   IOS_DESTINATION          default: platform=iOS Simulator,name=iPhone 16
#   IPAD_DESTINATION         default: platform=iOS Simulator,name=iPad (A16)
#   TVOS_DESTINATION         default: platform=tvOS Simulator,name=Apple TV
#   LANTERN_FIXTURE_ORIGIN   isolated fixture server for UI journeys (optional; skipped without it)
set -eu
cd "$(dirname "$0")/.."
usage() {
  printf '%s\n' 'Usage: scripts/check.sh [core|ios|tvos|all] (default: all)'
}
if [ "$#" -gt 1 ]; then usage >&2; exit 2; fi
what=${1:-all}
case $what in
  core|ios|tvos|all) ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
out_parent=${LANTERN_APPLE_OUT:-$PWD/.build/apple-check}
mkdir -p "$out_parent"
# Preserve earlier logs and xcresult bundles, including failed runs.
out=$(mktemp -d "$out_parent/run.XXXXXXXX")
printf '%s\n' "$what" > "$out/mode.txt"
printf '%s\n' running > "$out/status.txt"
check_finished=false
trap 'check_exit=$?; if [ "$check_finished" != true ]; then printf "%s\n" failed > "$out/status.txt"; fi; trap - 0; exit "$check_exit"' 0
printf 'Results: %s\n' "$out"
ios=${IOS_DESTINATION:-platform=iOS Simulator,name=iPhone 16}
ipad=${IPAD_DESTINATION:-platform=iOS Simulator,name=iPad (A16)}
tvos=${TVOS_DESTINATION:-platform=tvOS Simulator,name=Apple TV}
if [ -n "${LANTERN_FIXTURE_ORIGIN:-}" ]; then
  export TEST_RUNNER_LANTERN_FIXTURE_ORIGIN="$LANTERN_FIXTURE_ORIGIN"
  printf '%s\n' 'configured: server-dependent UI journeys use the supplied isolated fixture' > "$out/fixture-scope.txt"
else
  # XCTest guards test for a missing value; exporting an empty string defeats them.
  unset TEST_RUNNER_LANTERN_FIXTURE_ORIGIN
  printf '%s\n' 'absent: server-dependent UI journeys are skipped' > "$out/fixture-scope.txt"
fi
if [ -n "${LANTERN_FIXTURE_PROFILE:-}" ]; then
  export TEST_RUNNER_LANTERN_FIXTURE_PROFILE="$LANTERN_FIXTURE_PROFILE"
else
  unset TEST_RUNNER_LANTERN_FIXTURE_PROFILE
fi

run() {
  check_name=$1
  shift
  check_log="$out/$check_name.log"
  if [ "$check_name" = toolchain ]; then check_log="$out/toolchain.txt"; fi
  printf '== %s\n' "$check_name"
  if "$@" > "$check_log" 2>&1; then
    printf '%s\tpassed\n' "$check_name" >> "$out/checks.txt"
    printf '   ok (%s)\n' "$check_log"
  else
    printf '%s\tfailed\n' "$check_name" >> "$out/checks.txt"
    printf '   FAILED (%s)\n' "$check_log" >&2
    tail -40 "$check_log" >&2
    exit 1
  fi
}
collect_toolchain() {
  case $what in
    core|all) swift --version || return ;;
  esac
  case $what in
    ios|tvos|all) xcodebuild -version || return ;;
  esac
  case $what in
    ios|all) xcrun --show-sdk-version --sdk iphonesimulator || return ;;
  esac
  case $what in
    tvos|all) xcrun --show-sdk-version --sdk appletvsimulator || return ;;
  esac
  if command -v sw_vers >/dev/null 2>&1; then sw_vers || true; fi
}
run toolchain collect_toolchain

case $what in
core | all)
  run core-swift-test swift test --scratch-path "$out/spm"
  ;;
esac
case $what in
ios | all)
  run ios-build xcodebuild -project Lantern.xcodeproj -scheme Lantern-iOS -configuration Debug \
    -destination "$ios" -derivedDataPath "$out/dd-ios" CODE_SIGNING_ALLOWED=NO build
  run iphone-test xcodebuild -project Lantern.xcodeproj -scheme Lantern-iOS -destination "$ios" \
    -derivedDataPath "$out/dd-ios" -resultBundlePath "$out/iphone.xcresult" CODE_SIGNING_ALLOWED=NO test
  run ipad-test xcodebuild -project Lantern.xcodeproj -scheme Lantern-iOS -destination "$ipad" \
    -derivedDataPath "$out/dd-ios" -resultBundlePath "$out/ipad.xcresult" CODE_SIGNING_ALLOWED=NO test
  ;;
esac
case $what in
tvos | all)
  run tvos-build xcodebuild -project Lantern.xcodeproj -scheme Lantern-tvOS -configuration Debug \
    -destination "$tvos" -derivedDataPath "$out/dd-tvos" CODE_SIGNING_ALLOWED=NO build
  run tvos-test xcodebuild -project Lantern.xcodeproj -scheme Lantern-tvOS -destination "$tvos" \
    -derivedDataPath "$out/dd-tvos" -resultBundlePath "$out/tvos.xcresult" CODE_SIGNING_ALLOWED=NO test
  ;;
esac
find "$out" -name 'Lantern.app' -maxdepth 6 -type d -exec sh -c 'for a; do find "$a" -type f -exec shasum -a 256 {} + ; done' sh {} + \
  > "$out/app-hashes.txt" 2>/dev/null || true
printf '%s\n' passed > "$out/status.txt"
check_finished=true
printf 'Results, logs, toolchain and artifact hashes: %s\n' "$out"
