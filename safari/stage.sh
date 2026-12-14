#!/bin/sh
# Explicit allowlist shared by the CLT build and Apple's packager check.
set -eu
cd "$(dirname "$0")"
mkdir -p "$1/icons"
cp Web/manifest.json Web/background.js Web/content.js Web/content.css "$1/"
cp Web/icons/icon16.png Web/icons/icon48.png Web/icons/icon128.png "$1/icons/"
