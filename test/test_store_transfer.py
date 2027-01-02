import base64
import hashlib
import json
import os
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts/catalog"
sys.path.insert(0, str(SCRIPTS))
import refresh
import play_versions


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("play_source", ROOT / "scripts/download-play-apks.py")
source = importlib.util.module_from_spec(spec)
with patch.object(sys, "path", [str(ROOT / "scripts"), *sys.path]):
    spec.loader.exec_module(source)


class StoreTransferTests(unittest.TestCase):
    def test_scheduled_check_records_only_public_version_fields_once_per_package(self):
        catalog = json.loads((ROOT / "catalog.json").read_bytes())
        editions = play_versions.editions(catalog)
        self.assertNotIn(("work.ponix.relevel", "en-US"), editions)
        for app in catalog["apps"]:
            if app.get("statusUrl"):
                continue
            for v in app["variants"]:
                locale = "ja-JP" if v.get("region") == "japan" else "en-US"
                self.assertIn((v["packageName"], locale), editions)
        fake = dict(version_name="1.2", version_code=42, ignored="private")
        with patch.object(play_versions, "play_version", return_value=fake) as resolve, \
                patch.object(play_versions, "read_record", return_value=({}, None)) as current, \
                patch.object(play_versions, "api") as publish:
            play_versions.update()
            self.assertEqual(resolve.call_count, len(editions))
            path, method, payload = publish.call_args.args
            self.assertEqual((path, method, payload["branch"]), ("contents/play.json", "PUT", "workshop-ready"))
            records = json.loads(base64.b64decode(payload["content"]))
            self.assertEqual(records, {p: dict(versionName="1.2", versionCode=42) for p, _ in editions})
            current.return_value = (records, "old")
            play_versions.update()
            publish.assert_called_once()
            fake["version_code"] += 1
            play_versions.update()
            self.assertEqual(publish.call_count, 2)
            self.assertEqual(publish.call_args.args[2]["sha"], "old")

    def test_play_probe_verifies_the_package_and_excludes_github_credentials(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, GH_TOKEN="private"), \
                patch.object(play_versions.subprocess, "run") as run:
            root = Path(tmp)
            output = root / "play-version"
            output.mkdir()
            data = dict(package_name="game", architecture="arm64-v8a", version_name="1.0", version_code=42)
            (output / "play-version.json").write_text(json.dumps(data))
            self.assertEqual(play_versions.play_version("game", "ja-JP", root), data)
            self.assertNotIn("GH_TOKEN", run.call_args.kwargs["env"])
            self.assertIn("--metadata-only", run.call_args.args[0])
            self.assertIn("--regional", run.call_args.args[0])
            with self.assertRaises(ValueError):
                play_versions.play_version("wrong", "ja-JP", root)

    def test_first_success_stops_recovery_and_only_a_complete_source_is_committed(self):
        for locale, failures, expected in [
            ("ja-JP", 0, ["jp"]), ("en-US", 0, ["us"]),
            ("ja-JP", 1, ["jp", "us"]), ("en-US", 2, ["us", "jp", "mirror"]),
        ]:
            with self.subTest(locale=locale, failures=failures), tempfile.TemporaryDirectory() as tmp:
                output = Path(tmp) / "source"
                output.mkdir()
                calls = []

                def play(args, arch, email, stage):
                    calls.append(email)
                    stage.mkdir()
                    if len(calls) <= failures:
                        (stage / "partial").touch()
                        raise source.Unavailable("unavailable")
                    (stage / "base.apk").touch()

                def mirror(command, **kwargs):
                    calls.append("mirror")
                    self.assertEqual(command[-3:-1], ["12", "1.2"])
                    stage = command[-1]
                    stage.mkdir()
                    (stage / "base.apk").touch()

                args = ["download-play-apks.py", "--package", "game.example", "--architecture", "arm64-v8a",
                        "--locale", locale, "--output", str(output), "--metadata-source", "apkpure",
                        "--expected-version-code", "12", "--expected-version", "1.2", "--apkpure-fallback"]
                with patch.object(sys, "argv", args), patch.dict(os.environ, GPLAYDL_JP_EMAIL="jp", GPLAYDL_GLOBAL_EMAIL="us"), \
                        patch.object(source, "download_play", side_effect=play), \
                        patch.object(source.subprocess, "run", side_effect=mirror), \
                        patch.object(source.subprocess, "check_output", side_effect=AssertionError("Redundant version lookup")):
                    source.main()
                self.assertEqual(calls, expected)
                self.assertEqual(list(output.iterdir()), [output / "base.apk"])

    def test_catalog_uses_the_regional_play_account_without_a_mirror(self):
        selected = {"source": "google-play", "version": "unknown", "code": None}
        with patch.object(refresh.subprocess, "run") as run:
            folder = refresh.download_original("game.example", selected, Path("fresh"), "ja-JP")
        self.assertEqual(folder, Path("fresh/play"))
        command = run.call_args.args[0]
        self.assertEqual(command[command.index("--locale") + 1], "ja-JP")
        self.assertEqual(command[command.index("--expected-version-code") + 1], "0")
        self.assertIn("--regional", command)
        self.assertNotIn("--apkpure-fallback", command)

    def test_newest_device_code_is_used_even_for_same_name_updates(self):
        args = SimpleNamespace(package="game", metadata_only=False, locale="en-US",
                               expected_version="unknown", expected_version_code=0)
        details = SimpleNamespace(package="game", version_code=102, version_string="1.2")
        with patch.object(source, "ensure_auth", return_value="fixture"), \
                patch.object(source, "get_details", return_value=details), \
                patch.object(source, "purchase", return_value="test"), patch.object(source, "get_delivery") as fetch:
            source.play_metadata(args, "arm64", "us")
            self.assertEqual(fetch.call_args.args[1], 102)
            args.expected_version_code = 101
            with self.assertRaises(source.Unavailable):
                source.play_metadata(args, "arm64", "us")
            fetch.assert_called_once()

    def test_failed_regional_delivery_never_substitutes_a_mirror(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = ["download-play-apks.py", "--package", "game.example", "--architecture", "arm64-v8a",
                    "--regional", "--metadata-source", "google-play", "--output", tmp]
            with patch.object(sys, "argv", args), patch.dict(os.environ, GPLAYDL_GLOBAL_EMAIL="us", GPLAYDL_JP_EMAIL="jp"), \
                    patch.object(source, "download_play", side_effect=source.Unavailable) as fetch, \
                    patch.object(source.subprocess, "run") as run:
                with self.assertRaisesRegex(SystemExit, "GPlayDL"):
                    source.main()
                self.assertEqual([c.args[2] for c in fetch.call_args_list], ["us", "jp"])
                run.assert_not_called()

    def test_play_fallback_requires_a_matching_mirror_version_before_downloading(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = ["download-play-apks.py", "--package", "game.example", "--architecture", "arm64-v8a",
                    "--expected-version", "2.3.0", "--metadata-source", "google-play", "--output", tmp,
                    "--apkpure-fallback"]
            with patch.object(sys, "argv", args), patch.dict(os.environ, GPLAYDL_GLOBAL_EMAIL="us"), \
                    patch.object(source, "download_play", side_effect=source.Unavailable), \
                    patch.object(source.subprocess, "check_output", return_value=b'{"versionName":"2.4.0","versionCode":"23447"}'), \
                    patch.object(source.subprocess, "run") as run:
                with self.assertRaisesRegex(SystemExit, "does not have the requested version"):
                    source.main()
                run.assert_not_called()

    def test_slow_source_resumes_only_unfinished_files_and_checks_play_hashes(self):
        body = b"original signed split"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rows = [{"url": "https://example.test/" + name, "raw": root / name, "final": root / name,
                     "gzipped": False, "cookies": [], "sha256": base64.urlsafe_b64encode(hashlib.sha256(body).digest()).decode()}
                    for name in ("base.apk", "split.apk")]
            def run(args, **options):
                if "--save-session" in args:
                    self.assertIn("--lowest-speed-limit=512K", args)
                    rows[0]["raw"].write_bytes(body)
                    Path(args[args.index("--save-session") + 1]).write_text(rows[1]["url"] + "\n  out=split.apk\n")
                    return subprocess.CompletedProcess(args, 5)
                saved = Path(args[args.index("--input-file") + 1]).read_text()
                self.assertNotIn("base.apk", saved)
                self.assertIn("split.apk", saved)
                self.assertFalse(any("--lowest-speed-limit" in arg for arg in args))
                rows[1]["raw"].write_bytes(body)
                return subprocess.CompletedProcess(args, 0)
            with patch.object(source.subprocess, "run", side_effect=run):
                source.download_with_aria(rows, root, fast_transfer=True)
                self.assertFalse(list(root.glob("aria2-*")))
                rows[1]["sha256"] = "wrong"
                with self.assertRaisesRegex(RuntimeError, "Play hash mismatch"):
                    source.download_with_aria(rows, root, fast_transfer=True)
