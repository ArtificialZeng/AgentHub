#!/bin/sh
# Builds the protocol core (AgentHub/Core, no UI) for macOS together with Tests/main.swift and runs it.
#   Tests/run-core-test.sh <scratch dir> [file with the pairing URI of a development hub] [the same of a second hub]
# Without the second argument only the local part runs (encryption, models, cache, the MQTT client against a broker
# inside the test). For the full run start a throw-away hub first, from the repository root:
#   AGENTHUB_DATA=<dir> DEV_PORT=7811 node scripts/dev-hub.ts      -> it writes <dir>/pairing-uri.txt
# A second hub (other folder, other port, DEV_NAME="Dev Mac 2") adds the checks with two paired computers.
# The pairing file is a secret: it is passed by path and never printed.
HERE=$(cd "$(dirname "$0")" && pwd)
IOS=$(dirname "$HERE")
SCRATCH=${1:?usage: run-core-test.sh <scratch dir> [pairing-uri file]}
PAIR=${2:--}
mkdir -p "$SCRATCH" || exit 1
swiftc -swift-version 5 -O "$IOS"/AgentHub/Core/*.swift "$HERE/main.swift" -o "$SCRATCH/coretest" || exit 1
node --disable-warning=ExperimentalWarning "$HERE/crypto-vectors.mjs" make "$SCRATCH/crypto-vectors.json" || exit 1
rm -f "$SCRATCH/sealed-by-swift.json"
"$SCRATCH/coretest" "$PAIR" "$SCRATCH" "$SCRATCH/crypto-vectors.json" ${3:+"$3"}
rc=$?
node --disable-warning=ExperimentalWarning "$HERE/crypto-vectors.mjs" check "$SCRATCH/sealed-by-swift.json" || rc=1
rm -f "$SCRATCH/crypto-vectors.json" "$SCRATCH/sealed-by-swift.json"
exit $rc
