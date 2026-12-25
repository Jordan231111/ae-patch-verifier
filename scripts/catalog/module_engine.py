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
SUPPORTED = {"microg-sign-in-v1"}


def profile(spec):
    name = spec["engine"]
    if name not in SUPPORTED:
        raise ValueError("Unsupported Workshop engine")
    return INPUTS["moduleEngines"][name]


def recipe(spec):
    engine = profile(spec)
    companion = engine["companion"]
    # The verified companion's package and signing certificate are embedded, never its APK.
    return "/".join((f"v{SCHEMA}", spec["engine"], str(engine["revision"]),
                     INPUTS["anotherEdenPatcher"]["sha256"], INPUTS["sharedSigning"]["certificateSha256"],
                     spec["sourceSigner"], engine["packager"]["commit"],
                     companion["package"], str(companion["compatibility"])))


def unique_object(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError("Duplicate packaging field")
    return result


def requirements(apk, spec, variant):
    """Read a single bounded data entry. Only trusted catalog settings select code or URLs."""
    profile(spec)
    with zipfile.ZipFile(apk) as archive:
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
    if (doc["module"] != spec["modulePackage"] or doc["target"] != variant["packageName"]
            or doc["architecture"] != "arm64-v8a" or doc["architecture"] != variant["architecture"]):
        raise ValueError("Module, host or ABI does not match the catalog")
    if (doc["runtime"] != {"type": "lspatch", "mode": "embedded", "api": 102}
            or type(doc["runtime"]["api"]) is not int or doc["requires"] != [spec["engine"]]):
        raise ValueError("Unsupported runtime or integration requirements")
    native = doc["native"]
    if (not isinstance(native, dict) or set(native) != {"host", "module"}
            or not all(isinstance(name, str) and re.fullmatch(r"lib[A-Za-z0-9_+.-]{1,120}\.so", name)
                       for name in native.values())):
        raise ValueError("Invalid native library requirements")
    return doc, hashlib.sha256(raw).hexdigest()
