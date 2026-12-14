#!/bin/sh
# Development only: the same Swift sources, Info.plists and entitlements as Xcode.
set -eu
cd "$(dirname "$0")"
out="$HOME/Library/Developer/Xcode/DerivedData/xHelper-local"
mkdir -p "$out"
work=$(mktemp -d "$out/build.XXXXXX")
trap 'rm -rf "$work"' EXIT
app="$work/xHelper.app"
ext="$app/Contents/PlugIns/xHelperExtension.appex"
mkdir -p "$app/Contents/MacOS" "$ext/Contents/MacOS"
cp App/Info.plist "$app/Contents/"
cp Extension/Info.plist "$ext/Contents/"
./stage.sh "$ext/Contents/Resources"
compile() {
    xcrun swiftc -swift-version 5 -enable-bare-slash-regex -target "$(uname -m)-apple-macosx14.0" \
        -sdk "$(xcrun --sdk macosx --show-sdk-path)" -parse-as-library -emit-executable Shared/*.swift "$@"
}
compile -module-name xHelper App/*.swift -o "$app/Contents/MacOS/xHelper"
compile -application-extension -module-name xHelperExtension -Xlinker -e -Xlinker _NSExtensionMain \
    Extension/*.swift -o "$ext/Contents/MacOS/xHelperExtension"
codesign --force --sign - --timestamp=none --entitlements Extension/Extension.entitlements "$ext"
codesign --force --sign - --timestamp=none --entitlements App/App.entitlements "$app"
codesign --verify --deep --strict --verbose=2 "$app"
if [ -e "$out/xHelper.app" ]; then
    [ "$(plutil -extract CFBundleIdentifier raw "$out/xHelper.app/Contents/Info.plist")" = local.xHelper.Safari ] || exit 1
    mv "$out/xHelper.app" "$work/previous.app"
fi
mv "$app" "$out/"
printf '%s\n' "$out/xHelper.app"
