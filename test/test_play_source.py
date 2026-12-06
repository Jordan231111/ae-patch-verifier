import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("play_source", ROOT / "scripts/download-play-apks.py")
source = importlib.util.module_from_spec(spec)
with patch.object(sys, "path", [str(ROOT / "scripts"), *map(str, (ROOT / ".github/play-client").glob("*.whl")), *sys.path]):
    spec.loader.exec_module(source)


class RegionalDelivery(unittest.TestCase):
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
