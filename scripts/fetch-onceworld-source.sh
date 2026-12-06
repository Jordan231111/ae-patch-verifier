#!/usr/bin/env bash
# Sourced by the workflow in its own background process.
set -Eeuo pipefail

version=$EXPECTED_VERSION_NAME
if [[ "$version" == unknown ]]; then version=${FALLBACK_VERSION_NAME:-unknown}; fi
bash scripts/install-play-client.sh
python3 scripts/download-play-apks.py \
  --package "$PACKAGE_NAME" --architecture "$ARCHITECTURE" --locale en-US \
  --account-email "${GPLAYDL_ACCOUNT_EMAIL:-}" --expected-version "$version" \
  --expected-version-code "${FALLBACK_VERSION_CODE:-0}" --metadata-source "$METADATA_SOURCE" \
  --fast-transfer --apkpure-fallback --output "$WORK/xapk"

source "$WORK/xapk/source.env"
export VERSION_CODE VERSION_NAME SOURCE_KIND
printf 'VERSION_CODE=%s\nVERSION_NAME=%s\nSOURCE_KIND=%s\n' \
  "$VERSION_CODE" "$VERSION_NAME" "$SOURCE_KIND" >> "$GITHUB_ENV"
