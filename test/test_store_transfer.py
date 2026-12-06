import base64
import hashlib
import os
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts/catalog"
sys.path.insert(0, str(SCRIPTS))
import refresh


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("play_source", ROOT / "scripts/download-play-apks.py")
source = importlib.util.module_from_spec(spec)
with patch.object(sys, "path", [str(ROOT / "scripts"), *map(str, (ROOT / ".github/play-client").glob("*.whl")), *sys.path]):
    spec.loader.exec_module(source)


class StoreTransferTests(unittest.TestCase):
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

    def test_legacy_catalog_candidate_passes_the_exact_code_and_locale_to_play(self):
        selected = {"source": "apkpure", "version": "2.3.0", "code": "23446"}
        with patch.object(refresh.subprocess, "run") as run:
            folder = refresh.download_original("game.example", selected, Path("fresh"), "ja-JP")
        self.assertEqual(folder, Path("fresh/play"))
        command = run.call_args.args[0]
        self.assertEqual(command[command.index("--locale") + 1], "ja-JP")
        self.assertEqual(command[command.index("--expected-version-code") + 1], "23446")
        self.assertIn("--apkpure-fallback", command)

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
