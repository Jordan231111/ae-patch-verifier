#!/usr/bin/env bash
# Process the validated config splits while the separate base APK is being packaged.
set -euo pipefail
source_dir=$1
output_dir=$2
base=$3
shift 3

for name in "$@"; do
  [[ "$name" =~ ^[A-Za-z0-9._-]+\.apk$ && "$name" != "$base" ]]
  apksigner sign --v4-signing-enabled false \
    --ks "$TEMPLATE_KS_PATH" --ks-pass env:TEMPLATE_KS_PASS \
    --ks-key-alias "$TEMPLATE_KEY_ALIAS" --key-pass env:TEMPLATE_KEY_PASS \
    --out "$output_dir/$name" "$source_dir/$name"
done
