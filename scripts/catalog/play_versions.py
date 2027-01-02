"""Resolve the current ARM64 release per regional Play package on the Actions runner."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from publish import BRANCH, api, read_record

ROOT = Path(__file__).resolve().parents[2]


def play_version(package, locale, root):
    output = root / "play-version"
    names = {"PATH", "HOME", "LANG", "TMPDIR", "GPLAYDL_API_KEY", "GPLAYDL_GLOBAL_EMAIL", "GPLAYDL_JP_EMAIL"}
    subprocess.run([sys.executable, ROOT / "scripts/download-play-apks.py", "--metadata-only", "--regional",
                    "--package", package, "--architecture", "arm64-v8a", "--locale", locale,
                    "--metadata-source", "google-play", "--output", output],
                   check=True, timeout=90, env={k: v for k, v in os.environ.items() if k in names})
    data = json.loads((output / "play-version.json").read_bytes())
    if (data["package_name"] != package or data["architecture"] != "arm64-v8a"
            or type(data["version_code"]) is not int or data["version_code"] < 1
            or not re.fullmatch(r"[\w.+-]{1,128}", data["version_name"], re.ASCII)):
        raise ValueError("Invalid Play version response")
    return data


def editions(catalog):
    # ReLevel checks Play independently on its own timer.
    return {(v["packageName"], "ja-JP" if v.get("region") == "japan" else "en-US")
            for app in catalog["apps"] if not app.get("statusUrl") for v in app["variants"]}


def update():
    catalog = json.loads((ROOT / "catalog.json").read_bytes())
    old, revision = read_record("play.json")
    observations = {}
    failed = []
    for package, locale in sorted(editions(catalog)):
        try:
            with tempfile.TemporaryDirectory() as tmp:
                result = play_version(package, locale, Path(tmp))
            observations[package] = {"versionName": result["version_name"], "versionCode": result["version_code"]}
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            failed.append(package)
            if package in old:
                observations[package] = old[package]
    if observations != old:
        content = json.dumps(observations, indent=2, sort_keys=True) + "\n"
        payload = {"branch": BRANCH, "message": "Refresh regional Play versions",
                   "content": base64.b64encode(content.encode()).decode()}
        if revision:
            payload["sha"] = revision
        api("contents/play.json", "PUT", payload)
    if failed:
        raise SystemExit("GPlayDL lookup unavailable for " + ", ".join(failed))


if __name__ == "__main__":
    update()
