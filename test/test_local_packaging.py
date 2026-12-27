"""The local client supplies inputs to the same catalog builder as the hosted worker."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts/catalog"))
import package_local as local


class LocalPackagingTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.app, self.variant = local.EDITIONS["summonerswar-arm64-release"]
        self.spec = local.module_engine.INPUTS[self.app]

    def args(self, **overrides):
        values = dict(variant=self.variant["id"], module=self.root / "release.apk", module_sha=None,
                      output=self.root / "out.apks", receipt=self.root / "receipt.json",
                      service_process_compat=False, google_companion=None, apks=[])
        values.update(overrides)
        return argparse.Namespace(**values)

    def test_catalog_decides_which_editions_use_the_shared_engine(self):
        expected = {v["id"] for a in local.refresh.CATALOG
                    if local.module_engine.INPUTS.get(a["id"], {}).get("engine") for v in a["variants"]}
        self.assertEqual(set(local.EDITIONS), expected)
        with self.assertRaisesRegex(ValueError, "companion"):
            local.package(self.args(variant="grandsummoners-arm64-release"))
        with self.assertRaisesRegex(ValueError, "no registered service"):
            local.package(self.args(variant="grandsummoners-arm64-release", service_process_compat=True))

    def test_only_manifest_identities_are_used_and_required_asset_is_checked(self):
        identity = dict(name=self.variant["packageName"], versionCode="94300", versionName="9.4.3")
        ids = [dict(identity, split="config.arm64_v8a"), identity, dict(identity, split="asset_base")]
        files = [self.root / name for name in ("one.apk", "two.apk", "three.apk")]
        for path in files:
            path.write_bytes(b"original")
        with patch.object(local.build_apks, "badging", side_effect=ids):
            folder = self.root / "source"
            m = local.stage_source(folder, files, self.variant, "aapt2")
        self.assertTrue((folder / "base.apk").samefile(files[1]))
        self.assertEqual(json.loads((folder / "manifest.json").read_text()), m)
        parts = local.build_apks.source_splits(m, folder, "94300", "9.4.3", identity["name"],
                                              self.spec["requiredSplits"])
        self.assertEqual([d["id"] for d in parts], ["config.arm64_v8a", "base", "asset_base"])
        (folder / "asset_base.apk").unlink()
        m["split_apks"].pop()
        with self.assertRaisesRegex(ValueError, "asset_base"):
            local.build_apks.source_splits(m, folder, "94300", "9.4.3", identity["name"],
                                           self.spec["requiredSplits"])
        self.assertEqual(files[2].read_bytes(), b"original")
        for forged in (identity, dict(identity, split="../escape"), dict(identity, name="other.package")):
            with patch.object(local.build_apks, "badging", side_effect=[identity, forged]), self.assertRaises(ValueError):
                local.stage_source(self.root / "bad", files[:2], self.variant, "aapt2")
        self.assertFalse((self.root / "bad").exists())

    def test_no_missing_or_tampered_tool_can_run(self):
        engine = local.module_engine.profile(self.spec)
        file = next(iter(engine["packager"]["files"]))
        with patch.dict(os.environ, WORKSHOP_TOOLS_DIR=str(self.root)), \
                patch.object(local.workshop_client, "download", side_effect=AssertionError("offline")), \
                patch.object(local.refresh, "stage_patcher") as stage:
            for case, message in [("absent", "Missing pinned"), ("tampered", "checksum mismatch")]:
                work = self.root / case
                work.mkdir()
                if case == "tampered":
                    (self.root / file).write_bytes(b"wrong")
                with self.assertRaisesRegex(ValueError, message):
                    local.stage_tools(work, engine)
            stage.assert_not_called()

    def test_verified_output_and_receipt_use_the_final_digest(self):
        args = self.args()
        args.module.write_bytes(b"signed module")
        sha = "a" * 40
        digest = hashlib.sha256(b"download").hexdigest()
        def build(request):
            self.assertEqual(request.module.read_bytes(), args.module.read_bytes())
            self.assertEqual(request.module_sha, sha)
            self.assertEqual(request.source_kind, "local")
            self.assertEqual(request.app, self.app)
            self.assertEqual(request.variant, self.variant["id"])
            self.assertEqual(request.source_cert, self.spec["sourceSigner"])
            request.output.write_bytes(b"download")
            return dict(bundle_sha256="b" * 64, service_process={"process": ":example"})
        with patch.dict(os.environ, ANDROID_HOME="/sdk"), \
                patch.object(local.build_apks, "signing_environment",
                             return_value={"TEMPLATE_CERT_SHA256": self.variant["signer"]}), \
                patch.object(local, "stage_source", return_value={"version_code": "94300", "version_name": "9.4.3"}), \
                patch.object(local, "stage_tools"), patch.object(local.module_engine, "build_metadata",
                             return_value={"moduleCommit": sha}), patch.object(local.build_apks, "build", side_effect=build), \
                patch.object(local.bundle, "verify_bundle", side_effect=ValueError("signer")) as verify:
            with self.assertRaisesRegex(ValueError, "signer"):
                local.package(args)
            self.assertFalse(args.output.exists())
            self.assertFalse(args.receipt.exists())
            verify.side_effect = None
            verify.return_value = {"sizeBytes": 8, "sha256": digest}
            local.package(args)
            report = json.loads(args.receipt.read_text())
            self.assertEqual(report["bundle_sha256"], local.bundle.digest(args.output))
            self.assertEqual(report["producer_bundle_sha256"], "b" * 64)
            self.assertEqual(report["recipe"], local.module_engine.recipe(self.spec))
            self.assertEqual(report["service_process_compat"], ":example")
            with self.assertRaisesRegex(ValueError, "new output"):
                local.package(args)

    def test_commit_required_if_the_module_has_no_provenance(self):
        with self.assertRaisesRegex(ValueError, "module-sha"):
            local.module_revision("unused", {}, None)
        self.assertEqual(local.module_revision("unused", {}, "f" * 40), "f" * 40)
