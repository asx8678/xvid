#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
app="$work/Receiver.app"
sender="$app/Contents/Helpers/Sender.app"
xcrun swiftc -swift-version 5 -enable-bare-slash-regex -parse-as-library \
    Shared/*.swift Extension/Observation.swift Tests/Handoff.swift -o "$work/Probe"
bundle() {
    mkdir -p "$1/Contents/MacOS"
    cp "$work/Probe" "$1/Contents/MacOS/Probe"
    info="$1/Contents/Info.plist"
    cp App/Info.plist "$info"
    plutil -replace CFBundleExecutable -string Probe "$info"
    plutil -replace CFBundleIdentifier -string "$2" "$info"
    plutil -remove UTExportedTypeDeclarations "$info"
    codesign --force --sign - --timestamp=none --entitlements "$3" "$1"
}
cp App/App.entitlements "$work/Receiver.entitlements"
plutil -remove 'com\.apple\.security\.network\.client' "$work/Receiver.entitlements"
plutil -remove 'com\.apple\.security\.files\.downloads\.read-write' "$work/Receiver.entitlements"
bundle "$sender" local.xHelper.HandoffTest.Sender Extension/Extension.entitlements
bundle "$app" local.xHelper.HandoffTest "$work/Receiver.entitlements"
"$sender/Contents/MacOS/Probe"
