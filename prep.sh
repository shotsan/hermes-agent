#!/bin/bash
# Public signed release only. Nothing is signed or modified here.
set -euo pipefail
sw_vers; sysctl -n machdep.cpu.brand_string hw.ncpu hw.memsize; csrutil status; df -h / | tail -1; stat -f 'console user %Su' /dev/console
B=https://hermes-assets.nousresearch.com/releases/tag/rc.2-v1.1.0/HermesBundled-1.1.0-mac-arm64.zip
curl -fsS --retry 3 -o "$RUNNER_TEMP/old.zip" "$B"; shasum -a 256 "$RUNNER_TEMP/old.zip"
mkdir "$RUNNER_TEMP/old"; ditto -x -k "$RUNNER_TEMP/old.zip" "$RUNNER_TEMP/old"; rm "$RUNNER_TEMP/old.zip"
APP="/Applications/Hermes Agent.app"
mv "$RUNNER_TEMP/old/Hermes Agent.app" "$APP"
codesign --verify --deep --strict "$APP" && echo "codesign ok"
codesign -dv "$APP" 2>&1 | grep -E 'Identifier'
codesign -dv "$APP" 2>&1 | grep -qx 'TeamIdentifier=763K57MW7Z'
spctl -a -vv -t exec "$APP" 2>&1
/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$APP/Contents/Info.plist"
du -sh "$APP"; find "$APP" -type f | wc -l; df -h / | tail -1
