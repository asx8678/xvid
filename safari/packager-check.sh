#!/bin/sh
# Compare packaging diagnostics without overwriting the custom native targets.
set -eu
cd "$(dirname "$0")"
xcrun --find safari-web-extension-packager >/dev/null || {
    echo 'Full Xcode required. Set DEVELOPER_DIR to Xcode.app/Contents/Developer for this command.' >&2
    exit 1
}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
./stage.sh "$work/Web"
xcrun safari-web-extension-packager "$work/Web" --macos-only --swift --copy-resources \
    --app-name xHelper --bundle-identifier local.xHelper.Safari --no-open --no-prompt \
    --project-location "$work/Generated"
