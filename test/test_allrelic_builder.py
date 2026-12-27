import copy
import importlib.util
from pathlib import Path
import tempfile
import unittest
import zipfile
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("allrelic_builder", Path(__file__).resolve().parents[1] / "scripts/catalog/build_apks.py")
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


class AllRelicInputTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.source = Path(self.temp.name)
        for name in ["com.AllRelic.apk", "config.arm64_v8a.apk"]:
            (self.source / name).write_bytes(b"apk")
        self.manifest = dict(package_name="com.AllRelic", version_code="148", version_name="1.2.4",
                             split_apks=[dict(id="base", file="com.AllRelic.apk"),
                                         dict(id="config.arm64_v8a", file="config.arm64_v8a.apk")])

    def validate(self, manifest=None):
        return builder.source_splits(manifest or self.manifest, self.source, "148", "1.2.4")

    def test_only_oversized_downloads_compress_the_base_and_all_bytes_round_trip(self):
        output = self.source / "download.apks"
        bundle = self.source / "bundle"
        bundle.mkdir()
        contents = {"base.apk": b"base" * 1024, "config.arm64_v8a.apk": b"split", "manifest.json": b"{}"}
        for filename, data in contents.items():
            (bundle / filename).write_bytes(data)
        builder.write_download(bundle, output)
        stored_size = output.stat().st_size
        with zipfile.ZipFile(output) as archive:
            self.assertTrue(all(entry.compress_type == zipfile.ZIP_STORED for entry in archive.infolist()))
        for limit in (stored_size, len(contents["base.apk"])):
            with self.subTest(limit=limit), patch.object(builder, "RELEASE_ASSET_LIMIT", limit):
                builder.write_download(bundle, output)
                self.assertLess(output.stat().st_size, limit)
                with zipfile.ZipFile(output) as archive:
                    self.assertEqual({name: archive.read(name) for name in archive.namelist()}, contents)
                    for entry in archive.infolist():
                        expected = zipfile.ZIP_DEFLATED if entry.filename == "base.apk" else zipfile.ZIP_STORED
                        self.assertEqual(entry.compress_type, expected)
        with patch.object(builder, "RELEASE_ASSET_LIMIT", output.stat().st_size):
            with self.assertRaisesRegex(ValueError, "cannot fit"):
                builder.write_download(bundle, output)

    def test_complete_split_set_is_accepted(self):
        self.assertEqual(len(self.validate()), 2)

    def test_changed_version_package_or_abi_is_rejected(self):
        for key, value in [("version_code", "149"), ("version_name", "new"), ("package_name", "other")]:
            candidate = dict(self.manifest, **{key: value})
            with self.assertRaises(ValueError):
                self.validate(candidate)
        candidate = copy.deepcopy(self.manifest)
        candidate["split_apks"][1]["id"] = "config.armeabi_v7a"
        with self.assertRaises(ValueError):
            self.validate(candidate)

    def test_duplicate_missing_and_unsafe_splits_are_rejected(self):
        for split in [dict(id="base", file="config.arm64_v8a.apk"),
                      dict(id="config.arm64_v8a", file="../outside.apk"),
                      dict(id="config.arm64_v8a", file="missing.apk")]:
            candidate = copy.deepcopy(self.manifest)
            candidate["split_apks"][1] = split
            with self.assertRaises(ValueError):
                self.validate(candidate)
        (self.source / "unlisted.apk").write_bytes(b"apk")
        with self.assertRaisesRegex(ValueError, "Unlisted"):
            self.validate()

    def test_original_signer_is_pinned_without_confusing_the_source_stamp(self):
        pin = "a" * 64
        output = "V3.0 Signer: certificate SHA-256 digest: " + pin + "\nSource Stamp Signer: certificate SHA-256 digest: " + "b" * 64
        with patch.object(builder, "run", return_value=output):
            builder.certificate("apksigner", "base.apk", pin)
            with self.assertRaises(ValueError):
                builder.certificate("apksigner", "base.apk", "c" * 64)
        with patch.object(builder, "run", return_value=output + "\nSigner #2 certificate SHA-256 digest: " + "d" * 64):
            with self.assertRaises(ValueError):
                builder.certificate("apksigner", "base.apk", pin)


if __name__ == "__main__":
    unittest.main()
