#!/usr/bin/env python3

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
import json
import os
import re
import shlex
import subprocess
import tempfile
import time
from pathlib import Path

from catalog.play_client import load_play_client

load_play_client()

from gplaydl.api import AuthExpiredError, PlayAPIError, get_delivery, get_details, purchase
from gplaydl.auth import DispenserError, ensure_auth
from httpx import TransportError

from catalog.bundle import badging


class Unavailable(RuntimeError):
    """Play could not supply the requested release within the APK set contract."""


def play_digest(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return base64.urlsafe_b64encode(digest.digest()).decode().rstrip("=")


def download_with_aria(files, output: Path, fast_transfer=False) -> None:
    input_file = output / "aria2-input"
    lines = []
    for item in files:
        lines.extend([item["url"], f"  out={item['raw'].name}"])
        if item["cookies"]:
            cookie = "; ".join(f"{value['name']}={value['value']}" for value in item["cookies"])
            lines.append(f"  header=Cookie: {cookie}")
    with os.fdopen(os.open(input_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as stream:
        stream.write("\n".join(lines) + "\n")

    base = [
        "aria2c", "--dir", str(output),
        "--quiet=true", "--summary-interval=0",
        # Keep small language/density splits out of a second transfer wave.
        "--max-concurrent-downloads=8" if fast_transfer and len(files) > 4 else "--max-concurrent-downloads=4",
        "--max-connection-per-server=16",
        "--split=16", "--file-allocation=none",
        "--allow-overwrite=true", "--auto-file-renaming=false"
    ]
    remaining = output / "aria2-unfinished"
    started = time.monotonic()
    try:
        fetch = input_file
        if fast_transfer:
            # Reconnect a slow CDN range instead of waiting on the last few MiB.
            result = subprocess.run([*base, "--input-file", str(input_file), "--min-split-size=1M",
                                     "--lowest-speed-limit=512K", "--auto-save-interval=1", "--max-tries=1",
                                     "--connect-timeout=5", "--timeout=6", "--save-session", str(remaining)])
            if result.returncode == 0:
                fetch = None
            elif remaining.is_file() and remaining.stat().st_size:
                fetch = remaining
                print("[source] Resuming unfinished Play transfers without a speed floor.", flush=True)
        if fetch:
            subprocess.run([*base, "--input-file", str(fetch), "--min-split-size=2M",
                            "--max-tries=3", "--retry-wait=2", "--connect-timeout=20", "--timeout=120"], check=True)
        if fast_transfer:
            print(f"[source] Transferred {len(files)} Play files in {time.monotonic() - started:.2f}s.", flush=True)
    finally:
        input_file.unlink(missing_ok=True)
        remaining.unlink(missing_ok=True)

    def verify_download(item):
        raw = item["raw"]
        final = item["final"]
        if item["gzipped"]:
            digest = hashlib.sha256()
            with gzip.open(raw, "rb") as source, final.open("wb") as destination:
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(chunk)
                    destination.write(chunk)
            raw.unlink()
            actual = base64.urlsafe_b64encode(digest.digest()).decode().rstrip("=")
        else:
            actual = play_digest(final)
        if actual != item["sha256"].rstrip("="):
            raise Unavailable(f"Google Play hash mismatch for {final.name}")

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(verify_download, files))


def play_metadata(args, arch, email):
    for attempt in range(2):
        try:
            auth = ensure_auth(arch=arch, email=email, force_refresh=bool(attempt))
            if not auth:
                raise Unavailable("No Play session available")
            app = get_details(args.package, auth)
            if app.package != args.package or not app.version_code or not app.version_string:
                raise Unavailable("Play did not return a release for this account and device")
            code = args.expected_version_code or app.version_code
            if args.metadata_only:
                return app, app.version_code, None
            if code == app.version_code and args.expected_version not in ("unknown", app.version_string):
                raise Unavailable("Play does not offer the requested version to this account")
            delivery = get_delivery(args.package, code, auth, purchase(args.package, code, auth), locales=[args.locale])
            return app, code, delivery
        except (AuthExpiredError, TransportError):
            if attempt:
                raise
        except DispenserError as error:
            if attempt or error.status not in (502, 503, 504):
                raise
        except PlayAPIError as error:
            if attempt or not re.search(r"HTTP 50[0234]\)", str(error)):
                raise


def download_play(args, arch, email, output):
    started = time.monotonic()
    app, code, delivery = play_metadata(args, arch, email)
    if args.metadata_only:
        output.mkdir(parents=True, exist_ok=True)
        metadata = {"package_name": args.package, "version_code": app.version_code,
                    "version_name": app.version_string, "architecture": args.architecture}
        (output / "play-version.json").write_text(json.dumps(metadata, separators=(",", ":")))
        print(json.dumps(metadata))
        return
    if args.fast_transfer:
        print(f"[source] Play delivery metadata ready in {time.monotonic() - started:.2f}s.", flush=True)
    if delivery.additional_files:
        raise Unavailable("Google Play returned OBB or asset files outside the APKS contract")

    output.mkdir(parents=True, exist_ok=True)
    files = []

    def add_file(name, url, gzipped_url, sha256, cookies):
        if not re.fullmatch(r"[A-Za-z0-9._-]+\.apk", name) or not sha256:
            raise Unavailable("Invalid Google Play file metadata")
        use_gzip = bool(gzipped_url)
        final = output / name
        files.append({
            "url": gzipped_url if use_gzip else url,
            "raw": output / f"{name}.gz" if use_gzip else final,
            "final": final,
            "gzipped": use_gzip,
            "sha256": sha256,
            "cookies": cookies,
        })

    add_file("base.apk", delivery.download_url, delivery.gzipped_url, delivery.sha256, delivery.cookies)
    split_entries = []
    for split in sorted(delivery.splits, key=lambda value: value.name):
        add_file(f"{split.name}.apk", split.url, split.gzipped_url, split.sha256, [])
        split_entries.append({"id": split.name, "file": f"{split.name}.apk"})

    expected_split = f"config.{args.architecture.replace('-', '_')}"
    if expected_split not in {entry["id"] for entry in split_entries}:
        raise Unavailable(f"Google Play split set is missing {expected_split}")

    if len({f["final"] for f in files}) != len(files):
        raise Unavailable("Duplicate Play split filename")
    download_with_aria(files, output, args.fast_transfer)
    version = app.version_string
    if code != app.version_code:
        # Details describes the current release even when delivery serves an older pinned code.
        package, version, actual_code, split, _ = badging(output / "base.apk")
        if (package, actual_code, split) != (args.package, code, "") or args.expected_version not in ("unknown", version):
            raise Unavailable("The pinned Play APK does not match the requested release")
    manifest = {
        "package_name": args.package,
        "version_code": code,
        "version_name": version,
        "split_apks": [{"id": "base", "file": "base.apk"}, *split_entries],
    }
    (output / "manifest.json").write_text(json.dumps(manifest, separators=(",", ":")))
    (output / "source.env").write_text(
        f"VERSION_CODE={shlex.quote(str(code))}\n"
        f"VERSION_NAME={shlex.quote(version)}\n"
        "SOURCE_KIND=google-play\n"
    )
    print(f"[source] Google Play delivered {version} code={code} with {len(files)} parallel files")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--package", required=True)
    parser.add_argument("--architecture", required=True, choices=("arm64-v8a", "x86_64"))
    parser.add_argument("--locale", default="en-US")
    parser.add_argument("--account-email", default="")
    parser.add_argument("--expected-version", default="unknown")
    parser.add_argument("--expected-version-code", type=int, default=0)
    parser.add_argument("--metadata-source", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--fast-transfer", action="store_true", help="Recover slow on-demand CDN transfers using partial files")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--metadata-only", action="store_true", help="Check the current Play version without acquiring the app")
    mode.add_argument("--apkpure-fallback", action="store_true", help="Allow an exact-version mirror after Play delivery fails")
    args = parser.parse_args()
    arch = {"arm64-v8a": "arm64", "x86_64": "x86_64"}[args.architecture]
    if args.expected_version_code < 0:
        parser.error("version code must be nonnegative")
    if not args.apkpure_fallback:
        download_play(args, arch, args.account_email or None, args.output)
        return

    jp = os.environ.get("GPLAYDL_JP_EMAIL")
    us = os.environ.get("GPLAYDL_GLOBAL_EMAIL") or os.environ.get("PLAY_EMAIL")
    primary, secondary = (jp, us) if args.locale == "ja-JP" else (us, jp)
    primary = args.account_email or primary
    if not primary:
        raise SystemExit("The selected region's GPlayDL account is not configured")
    if args.output.exists() and any(args.output.iterdir()):
        raise SystemExit("The source output directory must be empty")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    for email in dict.fromkeys(filter(None, (primary, secondary))):
        with tempfile.TemporaryDirectory(dir=args.output.parent) as temp:
            stage = Path(temp) / "play"
            try:
                download_play(args, arch, email, stage)
            except DispenserError as error:
                if error.status in (502, 503, 504):
                    break
                if error.status not in (404, 429):
                    raise SystemExit(f"GPlayDL authentication service returned HTTP {error.status}") from None
            except (TransportError, subprocess.CalledProcessError):
                # The API or CDN transfer already exhausted its network recovery.
                break
            except (PlayAPIError, Unavailable, gzip.BadGzipFile, EOFError) as error:
                print(f"[source] Play delivery unavailable ({type(error).__name__}).", flush=True)
            else:
                stage.replace(args.output)
                return

    print("[source] Play could not supply the requested release. Trying APKPure.", flush=True)
    scripts = Path(__file__).resolve().parent
    code, version = args.expected_version_code, args.expected_version
    if not code:
        latest = json.loads(subprocess.check_output(["node", scripts / "catalog/lookup.js", args.package]))
        if version not in ("unknown", latest["versionName"]):
            raise SystemExit("APKPure does not have the requested version")
        code, version = latest["versionCode"], latest["versionName"] or "unknown"
    with tempfile.TemporaryDirectory(dir=args.output.parent) as temp:
        stage = Path(temp) / "mirror"
        subprocess.run(["bash", scripts / "download-apkpure-xapk.sh", args.package, args.architecture,
                        str(code), version, stage], check=True)
        stage.replace(args.output)


if __name__ == "__main__":
    try:
        main()
    except (DispenserError, PlayAPIError, TransportError, Unavailable) as error:
        # Upstream diagnostics can contain account names or signed delivery URLs.
        raise SystemExit(f"Google Play request failed ({type(error).__name__})") from None
