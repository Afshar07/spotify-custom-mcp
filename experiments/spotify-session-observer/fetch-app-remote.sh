#!/usr/bin/env bash
# Fetch the official binary SDK; don't commit or redistribute its standalone AAR.
set -euo pipefail
cd "$(dirname "$0")"
dir=app/libs
file="$dir/spotify-app-remote-release-0.8.0.aar"
sha=b5a6dd880eaf01f63a871cba9ef7af77c341f8a94ffc8fdf2e9021f9a9d4c198
mkdir -p "$dir"
if [[ -f "$file" ]] && printf '%s  %s\n' "$sha" "$file" | sha256sum --check --status; then
  exit 0
fi
tmp=$(mktemp "$dir/.app-remote.XXXXXX")
trap 'rm -f "$tmp"' EXIT
curl --fail --location --silent --show-error --retry 2 --max-time 60 \
  https://github.com/spotify/android-sdk/releases/download/v0.8.0-appremote_v2.1.0-auth/spotify-app-remote-release-0.8.0.aar -o "$tmp"
printf '%s  %s\n' "$sha" "$tmp" | sha256sum --check --status
mv "$tmp" "$file"
