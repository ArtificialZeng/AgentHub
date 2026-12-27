#!/bin/sh
# Install AgentHub as a per-user LaunchAgent: starts at login, restarts automatically if it exits.
# Uninstall: sh scripts/uninstall-launchd.sh
set -e
LABEL=com.agenthub.hub
HUB_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DATA="${AGENTHUB_DATA:-$HOME/AgentHub-data}"
NODE="$(command -v node)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$HOME/Library/LaunchAgents" "$DATA/logs"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$NODE</string>
    <string>--disable-warning=ExperimentalWarning</string>
    <string>$HUB_DIR/src/main.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$HUB_DIR</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.local/bin</string>
    <key>AGENTHUB_DATA</key><string>$DATA</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$DATA/logs/hub.log</string>
  <key>StandardErrorPath</key><string>$DATA/logs/hub.log</string>
</dict></plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl enable "gui/$(id -u)/$LABEL"
echo "installed $PLIST"
echo "logs:    $DATA/logs/hub.log"
echo "restart: launchctl kickstart -k gui/$(id -u)/$LABEL"
