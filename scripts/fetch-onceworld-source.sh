#!/usr/bin/env bash
# Sourced by the workflow in its own background process.
set -Eeuo pipefail

python3 scripts/download-play-apks.py \
  --package "$PACKAGE_NAME" --architecture "$ARCHITECTURE" --locale en-US \
  --account-email "${GPLAYDL_ACCOUNT_EMAIL:-}" --metadata-source google-play \
  --fast-transfer --regional --output "$WORK/xapk"

source "$WORK/xapk/source.env"
export VERSION_CODE VERSION_NAME SOURCE_KIND
printf 'VERSION_CODE=%s\nVERSION_NAME=%s\nSOURCE_KIND=%s\n' \
  "$VERSION_CODE" "$VERSION_NAME" "$SOURCE_KIND" >> "$GITHUB_ENV"
