import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import warnings
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts/catalog"))
import module_engine as engine
import build_apks
import refresh


class ModuleEngineTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.spec = engine.INPUTS["grandsummoners"]
        self.variant = next(a for a in refresh.CATALOG if a["id"] == "grandsummoners")["variants"][0]
        self.descriptor = dict(schema=1, module=self.spec["modulePackage"], target=self.variant["packageName"],
                               architecture="arm64-v8a", requires=["microg-sign-in-v2"],
                               runtime=dict(type="lspatch", mode="embedded", api=102),
                               native=dict(host="libexample.so", module="libtest.so"))

    def parse(self, *entries):
        apk = self.root / "module.apk"
        with zipfile.ZipFile(apk, "w") as z:
            for entry in entries:
                z.writestr(engine.DESCRIPTOR, entry)
        return engine.requirements(apk, self.spec, self.variant)

    def test_signed_asset_must_identify_supported_requirements(self):
        raw = json.dumps(self.descriptor).encode()
        self.assertEqual(self.parse(raw), (self.descriptor, hashlib.sha256(raw).hexdigest()))
        for change in ({"target": "another.app"}, {"module": "unrelated"}, {"schema": True}, {"schema": 2},
                       {"runtime": {"type": "unknown"}}, {"architecture": "x86"},
                       {"native": {"module": "../library", "host": "libexample.so"}},
                       {"requires": []}, {"requires": ["microg-sign-in-v2", "unknown"]},
                       {"script": "unsupported"}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.parse(json.dumps({**self.descriptor, **change}))
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            for entries in [(), (raw, raw), (raw + b" " * 16384,), (b'{"schema":1,' + raw[1:],), (b"bad json",)]:
                with self.assertRaises(ValueError):
                    self.parse(*entries)

    def test_server_and_worker_agree_on_compatibility_identity(self):
        js = subprocess.check_output(["node", "-e",
            'process.stdout.write(require("./api/_shared/recipes").recipe("grandsummoners"))'], cwd=ROOT, text=True)
        self.assertEqual(engine.recipe(self.spec), js)
        inputs = copy.deepcopy(engine.INPUTS)
        with patch.object(engine, "INPUTS", inputs):
            current = engine.profile(self.spec)
            current["companion"].update(url="https://example.invalid/update.apk", sha256="e" * 64)
            self.assertEqual(engine.recipe(self.spec), js)
            for settings, key, value in [(current["companion"], "compatibility", 99),
                                         (current["companion"], "package", "other.provider"),
                                         (inputs["moduleEngines"][self.spec["engine"]], "revision", 42), (inputs["anotherEdenPatcher"], "sha256", "e" * 64)]:
                with patch.dict(settings, {key: value}):
                    self.assertNotEqual(engine.recipe(self.spec), js)

    def test_java_only_and_standard_modules_require_explicit_registration(self):
        plain = dict(self.descriptor, native=dict(host=None, module=None), requires=[])
        with self.assertRaises(ValueError):
            self.parse(json.dumps(plain))
        with self.assertRaises(ValueError):
            self.parse(json.dumps(dict(plain, requires=[self.spec["engine"]])))
        self.spec = dict(self.spec, engine="embedded-v1", requireNativeLibraries=False)
        self.assertEqual(self.parse(json.dumps(plain))[0], plain)
        self.assertIsNone(engine.profile(self.spec)["companion"])
        self.assertNotIn("app.morphe.android.gms", engine.recipe(self.spec))
        with self.assertRaises(ValueError):
            self.parse(json.dumps(self.descriptor))
        self.spec = dict(self.spec, engine="microg-sign-in-v2")
        self.assertIsNone(self.parse(json.dumps(dict(plain, requires=[self.spec["engine"]])))[0]["native"]["host"])

    def test_summoners_war_uses_the_shared_native_embedded_release(self):
        self.spec = engine.INPUTS["summonerswar"]
        app = next(a for a in refresh.CATALOG if a["id"] == "summonerswar")
        self.variant, = app["variants"]
        self.assertEqual(self.spec["moduleRef"], "main")
        self.assertEqual(engine.asset_for(self.spec, self.variant), "app-release.apk")
        self.assertTrue(self.spec["provenance"])
        self.assertIsNone(engine.profile(self.spec)["companion"])
        self.assertEqual(self.variant["signer"], engine.INPUTS["sharedSigning"]["certificateSha256"])
        descriptor = dict(self.descriptor, module="com.jordan.summonerswarmodule",
                          target="com.com2us.smon.normal.freefull.google.kr.android.common", requires=[],
                          native=dict(host="libc2ssmon.so", module="libswmodule.so"))
        self.assertEqual(self.parse(json.dumps(descriptor))[0], descriptor)
        for change in (dict(requires=["microg-sign-in-v2"]),
                       dict(native=dict(host=None, module="libswmodule.so")),
                       dict(native=dict(host="libc2ssmon.so", module=None))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.parse(json.dumps({**descriptor, **change}))
        js = subprocess.check_output(["node", "-e",
            'process.stdout.write(require("./api/_shared/recipes").recipe("summonerswar"))'], cwd=ROOT, text=True)
        self.assertEqual(engine.recipe(self.spec), js)
        self.assertTrue(js.startswith("v1/embedded-v1/2/2/"))
        self.assertIn("PrepareServiceProcess.java", engine.profile(self.spec)["packager"]["files"])
        self.assertIn(engine.LOCK["commit"], js)
        for field in self.spec["serviceProcess"]:
            changed = copy.deepcopy(self.spec)
            changed["serviceProcess"][field] += "x"
            self.assertNotEqual(engine.recipe(changed), js)

    def test_required_splits_change_the_recipe_only_when_the_set_changes(self):
        spec = engine.INPUTS["summonerswar"]
        changed = dict(spec, requiredSplits=[*spec["requiredSplits"], "extra_assets"])
        self.assertNotEqual(engine.recipe(spec), engine.recipe(changed))
        reordered = dict(changed, requiredSplits=["extra_assets", *spec["requiredSplits"], "extra_assets"])
        self.assertEqual(engine.recipe(changed), engine.recipe(reordered))
        self.assertEqual(engine.recipe(self.spec), engine.recipe(dict(self.spec, requiredSplits=[])))

    def test_service_process_uses_the_verified_version_for_each_arm64_release(self):
        spec = engine.INPUTS["summonerswar"]
        for code, version in [("94300", "9.4.3"), ("94400", "9.4.4"), ("1234567", "next")]:
            host = ("com.com2us.smon.normal.freefull.google.kr.android.common", code, version, "arm64-v8a")
            self.assertEqual(build_apks.service_options(spec, host), [
                "--service-process-compat", *host[:2], "com.inca.security.Service.AppGuardService", ":appguard_runtime"])
        for index, value in enumerate(("another.package", "0", "unknown", "x86_64")):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "not qualified"):
                build_apks.service_options(spec, (*host[:index], value, *host[index+1:]))
        with self.assertRaisesRegex(ValueError, "not qualified"):
            build_apks.service_options(dict(spec, engine="microg-sign-in-v2"), host)
        for name in build_apks.DESCRIBED:
            if name != "summonerswar":
                self.assertEqual(build_apks.service_options(engine.INPUTS[name], host), [])
        self.assertEqual(build_apks.service_options({"engine": "embedded-v1"}, host), [])

    def test_service_receipt_binds_settings_to_the_signed_manifest(self):
        spec = engine.INPUTS["summonerswar"]
        policy = spec["serviceProcess"]
        host = (policy["package"], "1234567", "next", "arm64-v8a")
        settings = dict(policy, versionCode=host[1])
        digest = "e" * 64
        settings.update(manifest_sha256=digest, exported=False, isolatedProcess=False)
        receipt = {"service_process": settings}
        build_apks.verify_service_receipt(spec, receipt, digest, host)
        with self.assertRaises(ValueError):
            build_apks.verify_service_receipt(self.spec, receipt, digest, host)
        with self.assertRaises(ValueError):
            build_apks.verify_service_receipt(spec, {}, digest, host)
        for change in [dict(process=":other"), dict(versionCode="94300"), dict(isolatedProcess=True),
                       dict(exported=True), dict(service="other.Service"), dict(manifest_sha256="a" * 64)]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                build_apks.verify_service_receipt(spec, {"service_process": {**settings, **change}}, digest, host)

    def test_original_cache_contains_only_validated_files_and_minimal_metadata(self):
        cache = self.root / "cache"
        (self.root / "base.apk").write_bytes(b"fixture")
        (self.root / "unrelated.log").write_text("omit-me")
        manifest = dict(package_name="sample", version_name="1", version_code=1,
                        split_apks=[dict(id="base", file="base.apk", extra="omit-me")], extra="omit-me")
        with patch.dict(os.environ, VERIFIED_SOURCE_DIR=str(cache), SOURCE_CACHE_HIT="false"):
            refresh.cache_originals(self.root, manifest, "google-play")
            self.assertEqual({f.name for f in cache.iterdir()}, {"base.apk", "manifest.json", "source.env"})
            self.assertNotIn("omit-me", (cache / "manifest.json").read_text())
            os.environ["SOURCE_CACHE_HIT"] = "true"
            with patch.object(refresh, "play_version", return_value=manifest) as latest, \
                    patch.object(refresh, "download_original", return_value=self.root) as download:
                self.assertEqual(refresh.original_for_module("sample", {}, self.root, "en-US"), cache)
                download.assert_not_called()
                latest.return_value = dict(manifest, version_code=2)
                self.assertEqual(refresh.original_for_module("sample", {}, self.root, "en-US"), self.root)
                download.assert_called_once()
                latest.return_value = manifest
                (cache / "source.env").write_text("SOURCE_KIND=apkpure\n")
                self.assertEqual(refresh.original_for_module("sample", {}, self.root, "en-US"), self.root)
                self.assertEqual(download.call_count, 2)
