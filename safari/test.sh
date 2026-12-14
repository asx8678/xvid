#!/bin/sh
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
node --test Tests/web.mjs
plutil -lint App/Info.plist Extension/Info.plist App/App.entitlements Extension/Extension.entitlements xHelper.xcodeproj/project.pbxproj
xmllint --noout xHelper.xcodeproj/xcshareddata/xcschemes/xHelper.xcscheme
xcrun swiftc -swift-version 5 -enable-bare-slash-regex -parse-as-library Shared/*.swift App/Downloads.swift Tests/Native.swift -o "$work/native"
"$work/native"
