"""Versioned, declarative interface between signed modules and Workshop."""
import json
from pathlib import Path
import zipfile

from workshop_client import LOCK, load


INPUTS = json.loads(Path(__file__).with_name("inputs.json").read_bytes())
DESCRIPTOR = "assets/packaging.json"
MAX_DESCRIPTOR_BYTES = 16 * 1024
SCHEMA = 1
SUPPORTED = {"embedded-v1", "microg-sign-in-v1", "microg-credentials-v1", "microg-play-games-v1", "microg-legacy-v1"}


def profile(spec):
    name = spec["engine"]
    if name not in SUPPORTED:
        raise ValueError("Unsupported Workshop engine")
    engine = {**INPUTS["moduleHost"], **INPUTS["moduleEngines"][name]}
    engine["packager"] = {**engine["packager"], "commit": LOCK["commit"],
                          "files": {k: v for k, v in LOCK["files"].items() if k != "prepare_workshop.py"}}
    if name == "embedded-v1":
        engine["companion"] = None
    return engine


def recipe(spec):
    engine = profile(spec)
    companion = engine["companion"]
    # The verified companion's package and signing certificate are embedded, never its APK.
    fields = [f"v{SCHEMA}", spec["engine"], str(engine["revision"]), str(engine["signatureLevel"]),
              INPUTS["anotherEdenPatcher"]["sha256"], INPUTS["sharedSigning"]["certificateSha256"],
              spec["sourceSigner"], engine["packager"]["commit"]]
    if companion:
        fields.extend([companion["package"], str(companion["compatibility"])])
    if "serviceProcess" in spec:
        service = spec["serviceProcess"]
        fields.extend(["service", service["package"], service["versionCode"], service["versionName"],
                       service["service"], service["process"]])
    if spec.get("requiredSplits"):
        fields.extend(["splits", *sorted(set(spec["requiredSplits"]))])
    return "/".join(fields)


def requirements(apk, spec, variant):
    """Apply catalog policy to the same bounded descriptor used by every producer."""
    expected = [spec["engine"]] if profile(spec)["companion"] else []
    with zipfile.ZipFile(apk) as archive:
        doc, digest = load("module_contract").descriptor(archive)
    targets = doc["target"] if isinstance(doc["target"], list) else [doc["target"]]
    if (doc["module"] != spec["modulePackage"] or variant["packageName"] not in targets
            or doc["architecture"] != variant["architecture"]):
        raise ValueError("Module, host or ABI does not match the catalog")
    if doc["requires"] != expected:
        raise ValueError("Unsupported integration for this edition")
    if spec.get("requireNativeLibraries") and None in doc["native"].values():
        raise ValueError("Missing native library requirements")
    return doc, digest


def build_metadata(apk):
    """Read the bounded build record. Callers must also validate the signed APK."""
    with zipfile.ZipFile(apk) as archive:
        entry = "assets/module-build.json"
        if archive.namelist().count(entry) != 1 or not 0 < archive.getinfo(entry).file_size <= MAX_DESCRIPTOR_BYTES:
            raise ValueError("Missing module build provenance")
        return json.loads(archive.read(entry), object_pairs_hook=load("module_contract").unique)


def provenance(apk, commit, version):
    """Match a signed module-build receipt to the requested source revision."""
    meta = build_metadata(apk)
    if (not isinstance(meta, dict) or type(meta.get("schema")) is not int or meta["schema"] != 1
            or meta.get("moduleCommit") != commit
            or meta.get("versionName") != version or meta.get("worktreeDirty") is not False
            or meta.get("abi") != "arm64-v8a"):
        raise ValueError("Signed module provenance differs from the selected release")


def asset_for(spec, variant):
    return spec["debugAsset"] if variant.get("flavor") == "debug" else spec["moduleAsset"]
