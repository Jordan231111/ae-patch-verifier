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
import module_engine


class DeliveryChecks(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)
        self.spec = refresh.INPUTS["grandsummoners"]
        self.engine = module_engine.profile(self.spec)
        self.variant = next(a for a in refresh.CATALOG if a["id"] == "grandsummoners")["variants"][0]
        self.legacy_recipe = refresh.INPUTS["anotherEdenPatcher"]["sha256"] + "/" + self.variant["signer"]
        self.target = dict(app="grandsummoners", version="4.5.1", code=1434,
                           module="a" * 40, moduleDigest="b" * 64,
                           recipe=module_engine.recipe(self.spec))

    def test_new_build_uses_japanese_store_and_exact_private_release_without_compiling(self):
        play = self.root / "play"
        play.mkdir()
        (play / "manifest.json").write_text(json.dumps(dict(version_name=self.target["version"],
                                                            version_code=self.target["code"])))
        (play / "source.env").write_text("SOURCE_KIND=google-play\n")
        env = {"MODULE_READ_TOKEN": "fixture", "ANDROID_HOME": "/sdk"}
        signer = {"TEMPLATE_CERT_SHA256": self.variant["signer"]}
        companion_path = self.root / "companion.apk"
        with patch.dict(os.environ, env), patch.object(refresh, "signer_env", return_value=signer), \
                patch.object(module_engine, "requirements", return_value=({"schema": 1}, "d" * 64)), \
                patch.object(refresh, "stage_patcher"), \
                patch.object(refresh, "download_companion", return_value=["--google-companion", companion_path]) as login, \
                patch.object(refresh, "download_original", return_value=play) as obtain, \
                patch.object(refresh, "badging", return_value=("module", "1.2.3", 42, "", 29)), \
                patch.object(refresh, "private_file") as private, patch.object(refresh.subprocess, "run") as build:
            info = refresh.build_private(self.target, self.variant, self.root, self.root / "out.apks", None)
            obtain.assert_called_once_with(self.variant["packageName"], self.target, self.root, "ja-JP")
            release, = [call.args for call in private.call_args_list if call.args[0][0] == "release"]
            self.assertEqual(release[0], ["release", "download", "module-" + self.target["module"],
                             "-R", self.spec["repository"], "-p", "app-release.apk", "-O", "-"])
            self.assertEqual(release[-1], self.target["moduleDigest"])
            login.assert_called_once_with(companion_path, self.engine["companion"])
            self.assertEqual(info["companionDigest"], self.engine["companion"]["sha256"])
            self.assertEqual(info["requirementsDigest"], "d" * 64)
            self.assertEqual({call.args[2].name: call.args[3] for call in private.call_args_list
                              if call.args[0][0] == "api"}, self.engine["packager"]["files"])
            self.assertEqual(info["moduleDigest"], self.target["moduleDigest"])
            self.assertEqual(info["moduleSha"], self.target["module"])
            self.assertEqual(info["moduleVersion"], "1.2.3")
            self.assertEqual(build.call_args.kwargs["env"], signer)
            args = build.call_args.args[0]
            self.assertEqual(args[args.index("--google-companion") + 1], companion_path)
            self.assertEqual(args[args.index("--module-digest") + 1], self.target["moduleDigest"])
            self.assertEqual(args[args.index("--source-kind") + 1], "google-play")
            self.assertEqual(args[args.index("--source-cert") + 1], self.spec["sourceSigner"])
            self.assertEqual(args[args.index("--app") + 1], "grandsummoners")
            self.assertEqual(args[args.index("--variant") + 1], self.variant["id"])
            retry = self.root / "retry"
            retry.mkdir()
            with self.assertRaisesRegex(ValueError, "source release changed"):
                refresh.build_private(dict(self.target, code=1), self.variant, retry, retry / "out.apks", None)
            self.assertEqual(build.call_count, 1)

    def test_serialized_build_can_advance_only_if_the_request_is_still_current(self):
        target = dict(variant=self.variant["id"], previous="old", key="selected")
        with patch.object(refresh, "current_request", return_value=True) as active:
            self.assertEqual(refresh.previous_digest(target, {"sha256": "old"}, True), "old")
            active.assert_not_called()
            self.assertEqual(refresh.previous_digest(target, {"sha256": "completed"}, True), "completed")
            active.assert_called_once_with(self.variant["id"], "selected")
            with self.assertRaises(ValueError):
                refresh.previous_digest(target, {"sha256": "completed"}, False)
            active.return_value = False
            with self.assertRaises(ValueError):
                refresh.previous_digest(target, {"sha256": "completed"}, True)

    def test_changed_prebuilt_or_recipe_cannot_start_delivery(self):
        with patch.object(refresh, "download_original") as download:
            with self.assertRaisesRegex(ValueError, "recipe changed"):
                refresh.build_private(dict(self.target, recipe=self.legacy_recipe), self.variant, self.root,
                                      self.root / "out.apks", None)
            for key in ["recipe", "module", "moduleDigest", "moduleTag", "moduleAsset"]:
                with self.assertRaisesRegex(ValueError, "module"):
                    refresh.build_private(dict(self.target, **{key: "wrong"}), self.variant, self.root, self.root / "out.apks", None)
            download.assert_not_called()

    def test_grand_summoners_refuses_missing_or_changed_companion_before_signing(self):
        wrong = self.root / "wrong.apk"
        wrong.write_bytes(b"wrong companion")
        with patch.object(build_apks, "run") as package:
            for companion in (None, wrong):
                with self.assertRaisesRegex(ValueError, "companion"):
                    build_apks.prepare_host_set(self.spec, self.root / "module.apk", self.root / "base.apk",
                                                   companion, self.root / "out.apk", self.root, self.variant["signer"], parts={}, descriptor_sha="e" * 64)
            package.assert_not_called()

    def test_unprepared_base_is_never_copied_to_the_bundle(self):
        work = self.root
        dummy = work / "input.apk"
        dummy.write_bytes(b"fixture")
        sha = bundle.digest(dummy)
        engine = dict(self.engine, packager={"files": {}}, companion=dict(self.engine["companion"], sha256=sha))
        with zipfile.ZipFile(work / "host.apks", "w") as archive:
            archive.writestr("base.apk", b"unprepared")
        receipt = dict(bundle_sha256=bundle.digest(work / "host.apks"), module_sha256=sha,
                       original_base_sha256=sha, certificate_sha256=self.variant["signer"],
                       packaging_schema=1, signature_level=2, requirements_sha256="e" * 64)
        (work / "host.json").write_text(json.dumps(receipt))
        with patch.object(module_engine, "profile", return_value=engine), patch.object(build_apks, "run"):
            with self.assertRaisesRegex(ValueError, "authentication receipt"):
                build_apks.prepare_host_set(self.spec, dummy, dummy, dummy, work / "out.apk", work,
                                               self.variant["signer"], parts={}, descriptor_sha="e" * 64)
        self.assertFalse((work / "out.apk").exists())

    def test_legacy_workshop_release_must_match_the_selected_digest(self):
        rust = refresh.INPUTS["rustaxion"]
        tag = "workshop-input-" + self.target["moduleDigest"][:20]
        target = dict(self.target, moduleTag=tag, moduleAsset="module.apk")
        self.assertEqual(refresh.module_release(target, rust)[2:], (tag, "module.apk"))
        self.assertEqual(refresh.module_release(self.target, rust)[2:], ("module-" + self.target["module"], "app-release.apk"))
        with self.assertRaises(ValueError):
            refresh.module_release(dict(target, moduleDigest="c" * 64), rust)
        with self.assertRaises(ValueError):
            refresh.module_release(target, self.spec)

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

    def test_signer_check_is_required_before_packaging_and_never_passes_other_service_tokens(self):
        from concurrent.futures import Future
        signing = Future()
        signing.set_result({"TEMPLATE_CERT_SHA256": self.variant["signer"]})
        with patch.dict(os.environ, GH_TOKEN="fixture", MODULE_READ_TOKEN="other", GPLAYDL_API_KEY="fixture"):
            env = refresh.signer_env(signing)
            for name in ["GH_TOKEN", "MODULE_READ_TOKEN", "GPLAYDL_API_KEY"]:
                self.assertNotIn(name, env)
        wrong = Future()
        wrong.set_result({"TEMPLATE_CERT_SHA256": "0" * 64})
        with self.assertRaisesRegex(ValueError, "Configured signer"):
            refresh.signer_env(wrong)
        failed = Future()
        failed.set_exception(ValueError("Staging failed"))
        with self.assertRaisesRegex(ValueError, "Staging failed"):
            refresh.signer_env(failed)

    def test_store_loader_rejects_changed_missing_or_unpinned_wheels_before_import(self):
        from play_client import verified_wheels
        folder = self.root / ".github/play-client"
        folder.mkdir(parents=True)
        pins = self.root / "scripts/catalog/inputs.json"
        pins.parent.mkdir(parents=True)
        path = folder / "fixture-1-py3-none-any.whl"
        path.write_bytes(b"fixture")
        sha = hashlib.sha256(path.read_bytes()).hexdigest()
        lock = folder / "requirements.txt"
        lock.write_text(f"fixture==1 --hash=sha256:{sha}\n")
        pins.write_text(json.dumps({"playClientLock": hashlib.sha256(lock.read_bytes()).hexdigest()}))
        self.assertEqual(verified_wheels(self.root), [path])
        path.write_bytes(b"wrong")
        with self.assertRaises(ValueError):
            verified_wheels(self.root)
        path.unlink()
        with self.assertRaises(ValueError):
            verified_wheels(self.root)
        lock.write_bytes(b"")
        with self.assertRaises(ValueError):
            verified_wheels(self.root)
