import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts/catalog"))
import bundle
import build_apks
import refresh


class DeliveryChecks(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)
        self.spec = refresh.INPUTS["grandsummoners"]
        self.variant = next(a for a in refresh.CATALOG if a["id"] == "grandsummoners")["variants"][0]
        self.target = dict(app="grandsummoners", version=self.variant["version"], code=self.variant["versionCode"],
                           module=self.spec["moduleSha256"], recipe=refresh.INPUTS["anotherEdenPatcher"]["sha256"]
                           + "/" + self.variant["signer"])

    def test_new_build_uses_japanese_store_and_exact_private_release_without_compiling(self):
        play = self.root / "play"
        play.mkdir()
        (play / "manifest.json").write_text(json.dumps(dict(version_name=self.target["version"],
                                                            version_code=self.target["code"])))
        (play / "source.env").write_text("SOURCE_KIND=google-play\n")
        env = {"MODULE_READ_TOKEN": "fixture", "ANDROID_HOME": "/sdk"}
        signer = {"TEMPLATE_CERT_SHA256": self.variant["signer"]}
        with patch.dict(os.environ, env), patch.object(refresh, "signer_env", return_value=signer), \
                patch.object(refresh, "download_original", return_value=play) as obtain, \
                patch.object(refresh, "private_file") as private, patch.object(refresh.subprocess, "run") as build:
            info = refresh.build_private(self.target, self.variant, self.root, self.root / "out.apks")
            obtain.assert_called_once_with(self.variant["packageName"], self.target, self.root, "ja-JP")
            self.assertEqual(private.call_args.args[0], ["release", "download", self.spec["moduleTag"],
                             "-R", self.spec["repository"], "-p", "app-release.apk", "-O", "-"])
            self.assertEqual(info["moduleDigest"], self.spec["moduleSha256"])
            self.assertEqual("module-" + info["moduleSha"], self.spec["moduleTag"])
            self.assertEqual(build.call_args.kwargs["env"], signer)
            args = build.call_args.args[0]
            self.assertEqual(args[args.index("--source-kind") + 1], "google-play")
            self.assertEqual(args[args.index("--source-cert") + 1], self.spec["sourceSigner"])
            self.assertEqual(args[args.index("--app") + 1], "grandsummoners")
            self.assertEqual(build_apks.HOSTS["grandsummoners"][0], self.variant["packageName"])
            with self.assertRaisesRegex(ValueError, "source release changed"):
                refresh.build_private(dict(self.target, code=1), self.variant, self.root, self.root / "out.apks")
            self.assertEqual(build.call_count, 1)

    def test_changed_prebuilt_or_recipe_cannot_start_delivery(self):
        with patch.object(refresh, "download_original") as download:
            for key in ["recipe", "module"]:
                with self.assertRaisesRegex(ValueError, "module or signing recipe"):
                    refresh.build_private(dict(self.target, **{key: "wrong"}), self.variant, self.root, self.root / "out.apks")
            download.assert_not_called()

    def test_archive_signatures_and_full_bundle_digest_are_required(self):
        path = self.root / "fixture.apks"
        with zipfile.ZipFile(path, "w") as archive:
            for name in ("base.apk", "config.arm64_v8a.apk", "config.ja.apk"):
                archive.writestr(name, name.encode())

        def identity(apk):
            self.assertEqual(apk.read_bytes(), apk.name.encode())
            return ("game", "1.2", 12, "" if apk.name == "base.apk" else apk.stem, 23)

        with patch.object(bundle, "badging", side_effect=identity), patch.object(bundle, "certificate", return_value="pin") as cert:
            result = bundle.verify_bundle(path, "game", "1.2", "pin", 12)
            self.assertEqual(result["sha256"], hashlib.sha256(path.read_bytes()).hexdigest())
            self.assertEqual(cert.call_count, 3)
            cert.side_effect = lambda apk, _: "foreign" if apk.name == "config.ja.apk" else "pin"
            with self.assertRaisesRegex(ValueError, "Split does not match"):
                bundle.verify_bundle(path, "game", "1.2", "pin", 12)
