#!/bin/sh
# Pictures of every screen without an iPhone or a simulator: builds the app as a Mac Catalyst debug build (nothing in
# the project is changed for it), starts it, and lets it walk through itself against a development hub
# (AgentHub/UI/DebugTour.swift). A window opens on this Mac for about a minute and closes by itself.
#   Tests/run-catalyst-tour.sh <scratch dir> <file with the pairing URI of a development hub>
# Start the hub first, from the repository root:  AGENTHUB_DATA=<dir> DEV_PORT=7811 node scripts/dev-hub.ts
# The pictures are written to <scratch dir>/tour. The pairing file is a secret: passed by path, never printed.
HERE=$(cd "$(dirname "$0")" && pwd)
IOS=$(dirname "$HERE")
SCRATCH=${1:?usage: run-catalyst-tour.sh <scratch dir> <pairing-uri file>}
PAIR=${2:?usage: run-catalyst-tour.sh <scratch dir> <pairing-uri file>}
mkdir -p "$SCRATCH" || exit 1
SCRATCH=$(cd "$SCRATCH" && pwd)
cd "$IOS" || exit 1
xcodebuild -project AgentHub.xcodeproj -target AgentHub -sdk macosx -configuration Debug \
  SUPPORTS_MACCATALYST=YES SDK_VARIANT=iosmac ARCHS="$(uname -m)" CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= \
  SYMROOT="$SCRATCH/catalyst/sym" OBJROOT="$SCRATCH/catalyst/obj" build > "$SCRATCH/catalyst-build.log" 2>&1 \
  || { grep -E "error:|BUILD" "$SCRATCH/catalyst-build.log"; exit 1; }
rm -rf "$SCRATCH/tour" "$SCRATCH/tour-data"
AGENTHUB_TOUR_OUT="$SCRATCH/tour" AGENTHUB_TOUR_PAIRING="$PAIR" AGENTHUB_TOUR_BASE="$SCRATCH/tour-data" \
  "$SCRATCH/catalyst/sym/Debug-maccatalyst/AgentHub.app/Contents/MacOS/AgentHub"
rc=$?
rm -rf "$SCRATCH/tour-data"
exit $rc
