"""Versioned, declarative interface between signed modules and Workshop."""
import hashlib
import json
from pathlib import Path
import re
import zipfile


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
    return "/".join(fields)


def unique_object(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError("Duplicate packaging field")
    return result


def requirements(apk, spec, variant):
    """Read a single bounded data entry. Only trusted catalog settings select code or URLs."""
    expected = [spec["engine"]] if profile(spec)["companion"] else []
    with zipfile.ZipFile(apk) as archive:
        names = archive.namelist()
        if len(set(names)) != len(names) or any(n.startswith("assets/host-tools/") for n in names):
            raise ValueError("Duplicate entries or executable host tools in the release")
        entries = [e for e in archive.infolist() if e.filename == DESCRIPTOR]
        if len(entries) != 1 or not 0 < entries[0].file_size <= MAX_DESCRIPTOR_BYTES:
            raise ValueError("Expected one bounded assets/packaging.json")
        raw = archive.read(entries[0])
    doc = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
    if not isinstance(doc, dict) or set(doc) != {
            "schema", "target", "module", "architecture", "runtime", "native", "requires"}:
        raise ValueError("Invalid or unsupported packaging fields")
    if type(doc["schema"]) is not int or doc["schema"] != SCHEMA:
        raise ValueError("Unsupported packaging schema")
    targets = doc["target"] if isinstance(doc["target"], list) else [doc["target"]]
    if (not targets or not all(isinstance(name, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+", name)
                               for name in targets) or len(set(targets)) != len(targets)
            or doc["module"] != spec["modulePackage"] or variant["packageName"] not in targets
            or doc["architecture"] != "arm64-v8a" or doc["architecture"] != variant["architecture"]):
        raise ValueError("Module, host or ABI does not match the catalog")
    if (doc["runtime"] != {"type": "lspatch", "mode": "embedded", "api": 102}
            or type(doc["runtime"]["api"]) is not int or doc["requires"] != expected):
        raise ValueError("Unsupported runtime or integration requirements")
    native = doc["native"]
    if (not isinstance(native, dict) or set(native) != {"host", "module"}
            or (spec.get("requireNativeLibraries") and None in native.values())
            or not all(name is None or isinstance(name, str) and re.fullmatch(r"lib[A-Za-z0-9_+.-]{1,120}\.so", name)
                       for name in native.values())):
        raise ValueError("Invalid native library requirements")
    return doc, hashlib.sha256(raw).hexdigest()


def provenance(apk, commit, version):
    """Match a signed module-build receipt to the requested source revision."""
    with zipfile.ZipFile(apk) as archive:
        entry = "assets/module-build.json"
        if entry not in archive.namelist() or not 0 < archive.getinfo(entry).file_size <= MAX_DESCRIPTOR_BYTES:
            raise ValueError("Missing module build provenance")
        meta = json.loads(archive.read(entry), object_pairs_hook=unique_object)
    if (not isinstance(meta, dict) or meta.get("schema") != 1 or meta.get("moduleCommit") != commit
            or meta.get("versionName") != version or meta.get("worktreeDirty") is not False
            or meta.get("abi") != "arm64-v8a"):
        raise ValueError("Signed module provenance differs from the selected release")


def asset_for(spec, variant):
    return spec["debugAsset"] if variant.get("flavor") == "debug" else spec["moduleAsset"]
