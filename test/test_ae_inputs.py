"""The regional and debug editions share publisher assets and independently bind modules."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts/catalog"))
import module_engine as engine
import refresh


class MultiEditionTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.apk = Path(work.name) / "module.apk"
        self.spec = engine.INPUTS["anothereden"]
        self.variants = next(a["variants"] for a in refresh.CATALOG if a["id"] == "anothereden")
        self.doc = dict(schema=1, target=list(dict.fromkeys(v["packageName"] for v in self.variants)),
                        module=self.spec["modulePackage"], architecture="arm64-v8a",
                        native=dict(host="libapp.so", module="libnative.so"),
                        runtime=dict(type="lspatch", mode="embedded", api=102), requires=[self.spec["engine"]])
        self.source = dict(schema=1, abi="arm64-v8a", moduleCommit="b" * 40, versionName="1.0", worktreeDirty=False)

    def write(self, doc=None, source=None, tool=False):
        with zipfile.ZipFile(self.apk, "w") as archive:
            archive.writestr(engine.DESCRIPTOR, json.dumps(self.doc if doc is None else doc))
            archive.writestr("assets/module-build.json", json.dumps(self.source if source is None else source))
            if tool:
                archive.writestr("assets/host-tools/PrepareMicrog.java", b"unexpected")

    def test_all_regional_editions_choose_their_own_asset(self):
        self.write()
        self.assertEqual(len(self.variants), 4)
        for v in self.variants:
            self.assertEqual(engine.requirements(self.apk, self.spec, v)[0], self.doc)
            self.assertEqual(engine.asset_for(self.spec, v), f'app-{v["flavor"]}.apk')
        engine.provenance(self.apk, "b" * 40, "1.0")

    def test_cross_region_and_duplicate_scope_rejected(self):
        for targets in ([self.doc["target"][1]], [], self.doc["target"] * 2, ["../bad.apk"], None):
            self.write(dict(self.doc, target=targets))
            with self.assertRaises(ValueError):
                engine.requirements(self.apk, self.spec, self.variants[0])

    def test_wrong_profile_and_old_executable_contract_rejected(self):
        self.write(dict(self.doc, requires=["microg-credentials-v1"]))
        with self.assertRaisesRegex(ValueError, "integration"):
            engine.requirements(self.apk, self.spec, self.variants[0])
        self.write(tool=True)
        with self.assertRaisesRegex(ValueError, "host tools"):
            engine.requirements(self.apk, self.spec, self.variants[0])

    def test_provenance_must_match_the_requested_release(self):
        for change in (dict(moduleCommit="a" * 40), dict(versionName="old"), dict(worktreeDirty=True),
                       dict(abi="x86"), dict(schema=2)):
            self.write(source={**self.source, **change})
            with self.assertRaisesRegex(ValueError, "provenance"):
                engine.provenance(self.apk, "b" * 40, "1.0")

    def test_missing_provenance_rejected(self):
        with zipfile.ZipFile(self.apk, "w") as archive:
            archive.writestr(engine.DESCRIPTOR, json.dumps(self.doc))
        with self.assertRaisesRegex(ValueError, "provenance"):
            engine.provenance(self.apk, "b" * 40, "1.0")

    def test_every_registered_recipe_agrees_with_the_service(self):
        for name, spec in engine.INPUTS.items():
            if not isinstance(spec, dict) or "engine" not in spec:
                continue
            result = subprocess.check_output(["node", "-e",
                'process.stdout.write(require("./api/_shared/recipes").recipe(process.argv[1]))', name],
                cwd=ROOT, text=True)
            self.assertEqual(engine.recipe(spec), result)
            self.assertNotEqual(engine.recipe(dict(spec, sourceSigner="0" * 64)), result)
        self.assertEqual(engine.profile(engine.INPUTS["epicconquest"])["signatureLevel"], 0)
        self.assertEqual(engine.profile(self.spec)["signatureLevel"], 2)
