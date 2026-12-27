#!/bin/sh
# Remove the AgentHub LaunchAgent (stops the running hub; data in ~/AgentHub-data is kept).
LABEL=com.agenthub.hub
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null && echo "stopped $LABEL" || echo "$LABEL was not loaded"
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist" && echo "removed plist"
