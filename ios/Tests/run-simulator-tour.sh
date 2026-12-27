#!/bin/sh
# Pictures of every screen from the iOS Simulator: builds the app with the project's scheme, creates a simulator of its
# own (default: an iPhone 14, on the newest installed iOS runtime), starts the app there and lets it walk through
# itself against a development hub (AgentHub/UI/DebugTour.swift), then removes that simulator again. No window opens.
#   Tests/run-simulator-tour.sh <scratch dir> <file with the pairing URI of a development hub> [device type]
# Start the hub first, from the repository root:  AGENTHUB_DATA=<dir> DEV_PORT=7811 node scripts/dev-hub.ts
# Pictures go to <scratch dir>/sim-tour: NN-name.png is the app's window, device-NN-name.png the whole device
# (status bar, keyboard, home indicator). The pairing file is a secret: passed by path, never printed.
# Needs an iOS simulator runtime (Xcode > Settings > Components); without one use run-catalyst-tour.sh.
HERE=$(cd "$(dirname "$0")" && pwd)
IOS=$(dirname "$HERE")
SCRATCH=${1:?usage: run-simulator-tour.sh <scratch dir> <pairing-uri file> [device type]}
PAIR=${2:?usage: run-simulator-tour.sh <scratch dir> <pairing-uri file> [device type]}
TYPE=${3:-iPhone 14}
mkdir -p "$SCRATCH" || exit 1
SCRATCH=$(cd "$SCRATCH" && pwd)
OUT="$SCRATCH/sim-tour"
cd "$IOS" || exit 1
xcodebuild -project AgentHub.xcodeproj -scheme AgentHub -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$SCRATCH/sim-dd" CODE_SIGNING_ALLOWED=NO ONLY_ACTIVE_ARCH=YES ARCHS="$(uname -m)" build > "$SCRATCH/sim-build.log" 2>&1 \
  || { grep -E "error|BUILD" "$SCRATCH/sim-build.log"; exit 1; }
APP="$SCRATCH/sim-dd/Build/Products/Debug-iphonesimulator/AgentHub.app"
rm -rf "${OUT:?}" "${SCRATCH:?}/sim-tour-data"
mkdir -p "$OUT"
UDID=$(xcrun simctl create "AgentHub tour $$" "$TYPE") || exit 1
trap 'xcrun simctl shutdown "$UDID" >/dev/null 2>&1; xcrun simctl delete "$UDID" >/dev/null 2>&1; rm -rf "${SCRATCH:?}/sim-tour-data"' EXIT
xcrun simctl boot "$UDID" || exit 1
xcrun simctl bootstatus "$UDID" -b > /dev/null 2>&1
xcrun simctl install "$UDID" "$APP" || exit 1
SIMCTL_CHILD_AGENTHUB_TOUR_OUT="$OUT" SIMCTL_CHILD_AGENTHUB_TOUR_PAIRING="$PAIR" SIMCTL_CHILD_AGENTHUB_TOUR_BASE="$SCRATCH/sim-tour-data" SIMCTL_CHILD_AGENTHUB_TOUR_HOLD=1 \
  xcrun simctl launch --console-pty "$UDID" com.agenthub.app > "$SCRATCH/sim-tour.log" 2>&1 &
LAUNCH=$!
START=$(date +%s)
while kill -0 "$LAUNCH" 2>/dev/null; do
  for m in "$OUT"/hold-*; do
    [ -e "$m" ] || continue
    xcrun simctl io "$UDID" screenshot "$OUT/device-${m##*/hold-}.png" > /dev/null 2>&1
    rm -f "$m"
  done
  if [ $(( $(date +%s) - START )) -gt 360 ]; then echo "tour: taking too long, stopping the app"; xcrun simctl terminate "$UDID" com.agenthub.app; break; fi
  sleep 0.3
done
wait "$LAUNCH"
grep "^tour:" "$SCRATCH/sim-tour.log" | tail -3
grep -q "^tour: done" "$SCRATCH/sim-tour.log"
