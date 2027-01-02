#!/usr/bin/env python3
"""Package the ARM64 split set for a supported host with its signed prebuilt."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import module_engine
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from shared_signing import signing_environment
import re
import shutil
import subprocess
import tempfile
import zipfile

# AllRelic uses the original adapter until its first self-describing release.
PACKAGE, MODULE = "com.AllRelic", "com.arkit.core"
PATCHER_SHA256 = module_engine.INPUTS["anotherEdenPatcher"]["sha256"]
DESCRIBED = [name for name, spec in module_engine.INPUTS.items() if isinstance(spec, dict) and spec.get("engine")]
RELEASE_ASSET_LIMIT = 2 * 1024**3  # A GitHub Release asset must be strictly smaller than 2 GiB.


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha256(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def run(*args):
    result = subprocess.run([str(arg) for arg in args], text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(f"{Path(str(args[0])).name} failed: {result.stdout}\n{result.stderr}")
    return result.stdout


def certificate(apksigner, apk, expected):
    require(re.fullmatch(r"[0-9a-f]{64}", expected) is not None, "Invalid certificate pin")
    output = run(apksigner, "verify", "--print-certs", apk)
    digests = {line.rsplit(": ", 1)[-1].lower() for line in output.splitlines()
               if "certificate SHA-256 digest:" in line and not line.startswith("Source Stamp")}
    require(digests == {expected}, f"Unexpected APK signing identity: {Path(apk).name}")


def badging(aapt, apk):
    output = run(aapt, "dump", "badging", apk)
    line = next((line for line in output.splitlines() if line.startswith("package: ")), "")
    values = dict(re.findall(r"(\w+)='([^']*)'", line))
    require(values.get("name"), f"Missing Android package identity: {apk}")
    return values


def source_splits(manifest, source, version_code, version_name, package=PACKAGE, required=()):
    require(manifest.get("package_name") == package, "Wrong XAPK package")
    require(str(manifest.get("version_code")) == str(version_code), "Wrong XAPK versionCode")
    require(manifest.get("version_name") == version_name, "Wrong XAPK version name")
    require(not manifest.get("expansions") and not any(source.rglob("*.obb")), "External assets are unsupported")
    splits = manifest.get("split_apks")
    require(isinstance(splits, list) and len(splits) > 1, "Missing split set")
    ids, files = set(), set()
    for split in splits:
        require(isinstance(split, dict), "Invalid split descriptor")
        name, split_id = split.get("file", ""), split.get("id", "")
        require(isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9._-]+\.apk", name), "Unsafe split path")
        require(isinstance(split_id, str) and split_id and split_id not in ids and name not in files,
                "Missing or duplicate split identity")
        require((source / name).is_file(), f"Missing split: {name}")
        require(split_id == "base" or name != "base.apk", "Split would overwrite the base")
        ids.add(split_id)
        files.add(name)
    require("base" in ids and "config.arm64_v8a" in ids, "Missing base or ARM64 split")
    for split in required:
        require(split in ids, f"Missing required game split: {split}")
    require(not ids.intersection({"config.armeabi_v7a", "config.x86", "config.x86_64"}), "Mixed architecture split set")
    require(files == {p.name for p in source.glob("*.apk")}, "Unlisted APK in source split set")
    return splits


def verify_allrelic_module(apk):
    with zipfile.ZipFile(apk) as archive:
        entries = archive.namelist()
        require(len(entries) == len(set(entries)), "Duplicate module ZIP entries")
        require("assets/xposed_init" not in entries, "Classic Xposed module is unsupported")
        props = dict(line.split("=", 1) for line in archive.read("META-INF/xposed/module.prop").decode().splitlines()
                     if "=" in line and not line.startswith("#"))
        require(props.get("id") == MODULE and props.get("minApiVersion") == "102"
                and props.get("targetApiVersion") == "102", "Expected ARKit API 102 module")
        require(archive.read("META-INF/xposed/java_init.list").decode().strip() == MODULE + ".ModuleEntry",
                "Wrong ARKit entry point")
        require(archive.read("META-INF/xposed/scope.list").decode().strip() == PACKAGE, "Wrong ARKit scope")
        native = [entry for entry in entries if entry.startswith("lib/") and entry.endswith(".so")]
        require(native and all(entry.startswith("lib/arm64-v8a/") for entry in native), "Wrong module ABI")
        for entry in entries:
            if re.fullmatch(r"classes\d*\.dex", entry):
                require(b"de/robv/android/xposed" not in archive.read(entry), "Classic Xposed API in module")


def verify_embedded(base, source_base, module, module_id):
    with zipfile.ZipFile(base) as archive:
        require(archive.testzip() is None, "Corrupt patched base")
        config = json.loads(archive.read("assets/lspatch/config.json"))
        require(config.get("useManager") is False and config.get("sigBypassLevel") == 2,
                "Wrong integrated LSPatch configuration")
        lsp = config.get("lspConfig", {})
        require(lsp.get("API_CODE") == 102 and lsp.get("VERSION_CODE") == 487
                and lsp.get("VERSION_NAME") == "1.2", "Wrong LSPatch runtime")
        modules = [name for name in archive.namelist() if name.startswith("assets/lspatch/modules/")]
        require(modules == [f"assets/lspatch/modules/{module_id}.apk"], "Wrong embedded module set")
        for entry, path in [(modules[0], module), ("assets/lspatch/origin.apk", source_base)]:
            with archive.open(entry) as stream:
                require(hashlib.file_digest(stream, "sha256").hexdigest() == sha256(path),
                        f"Embedded input changed: {entry}")


def service_options(spec, host):
    if "serviceProcess" not in spec:
        return []
    service = spec["serviceProcess"]
    # build() has already checked the publisher, base identity and every split.
    require(spec["engine"] == "embedded-v1" and host and len(host) == 4
            and host[0] == service["package"] and host[3] == "arm64-v8a"
            and re.fullmatch(r"[1-9][0-9]*", host[1] or "") and host[2] and host[2] != "unknown",
            "Service compatibility is not qualified for this host build")
    return ["--service-process-compat", service["package"], host[1],
            service["service"], service["process"]]


def verify_service_receipt(spec, result, manifest_digest, host):
    if "serviceProcess" not in spec:
        require("service_process" not in result, "Unexpected service process receipt")
        return
    require(result.get("service_process") == dict(spec["serviceProcess"], versionCode=host[1],
                                                  isolatedProcess=False, exported=False,
                                                  manifest_sha256=manifest_digest),
            "Prepared base has different service settings")


def prepare_host_set(spec, module, original, companion, dest, work, host_certificate,
                       *, parts, descriptor_sha, host=None):
    """Only a pinned producer may prepare the complete host. No APK supplies code."""
    engine = module_engine.profile(spec)
    selected = engine["companion"]
    if selected:
        require(companion and companion.is_file() and sha256(companion) == selected["sha256"],
                "Missing or changed MicroG companion")
    else:
        require(companion is None, "Unexpected companion for plain embedded module")
    tools = module.parent / "tools"
    for name, fingerprint in engine["packager"]["files"].items():
        require(sha256(tools / name) == fingerprint, "Host producer checksum mismatch")
    archive, receipt = work / "host.apks", work / "host.json"
    options = ["--google-companion", companion] if selected else []
    options.extend(service_options(spec, host))
    run(sys.executable, "-I", tools / "package-lspatch.py", "--module", module, *options,
        "--output", archive, "--receipt", receipt, original, *(path for path, _ in parts.values()))
    result = json.loads(receipt.read_bytes())
    auth = result.get("google_auth") or {}
    require(result.get("bundle_sha256") == sha256(archive)
            and result.get("original_base_sha256") == sha256(original)
            and result.get("module_sha256") == sha256(module)
            and result.get("certificate_sha256") == host_certificate
            and result.get("packaging_schema") == module_engine.SCHEMA
            and result.get("requirements_sha256") == descriptor_sha
            and result.get("signature_level") == engine["signatureLevel"], "Host packaging receipt mismatch")
    if selected:
        require(auth.get("profile") == spec["engine"]
                and auth.get("provider") == selected["package"]
                and auth.get("companion_sha256") == selected["sha256"]
                and auth.get("companion_certificate_sha256") == host_certificate
                and auth.get("publisher_certificate_sha256") == spec["sourceSigner"],
                "MicroG authentication receipt mismatch")
    else:
        require("google_auth" not in result, "Unexpected host authentication metadata")
    mapping = {"base.apk": "base.apk", **{"split_" + key + ".apk": name for key, (_, name) in parts.items()}}
    with zipfile.ZipFile(archive) as bundle:
        require(sorted(bundle.namelist()) == sorted(mapping), "Prepared split set differs from the original")
        for entry, name in mapping.items():
            with bundle.open(entry) as src, (dest / name).open("xb") as output:
                shutil.copyfileobj(src, output, length=1024 * 1024)
    with zipfile.ZipFile(dest / "base.apk") as base:
        names = [n for n in base.namelist() if n.startswith("assets/lspatch/modules/")]
        require(names == ["assets/lspatch/modules/" + spec["modulePackage"] + ".apk"]
                and hashlib.sha256(base.read(names[0])).hexdigest() == sha256(module),
                "Prepared base embeds the wrong module")
        manifest_digest = hashlib.sha256(base.read("AndroidManifest.xml")).hexdigest()
        verify_service_receipt(spec, result, manifest_digest, host)
        if selected:
            require(manifest_digest == auth.get("manifest_sha256"), "Prepared base has different host settings")
        config = json.loads(base.read("assets/lspatch/config.json"))
        require(config.get("useManager") is False and config.get("sigBypassLevel") == engine["signatureLevel"]
                and config.get("lspConfig", {}).get("VERSION_CODE") == module_engine.INPUTS["anotherEdenPatcher"]["build"]
                and config.get("lspConfig", {}).get("API_CODE") == 102
                and "assets/lspatch/so/arm64-v8a/liblspatch.so" in base.namelist(),
                "Prepared base has different loader settings")
    return manifest_digest, result


def write_download(bundle, pending):
    files = sorted(bundle.iterdir())
    # Keep the usual stored archive whenever it fits. Near the limit, ZIP headers
    # can tip the result over even when the sum of the input sizes would fit.
    oversized = sum(path.stat().st_size for path in files) >= RELEASE_ASSET_LIMIT
    for compress_base in ([True] if oversized else [False, True]):
        with zipfile.ZipFile(pending, "w", compression=zipfile.ZIP_STORED) as archive:
            for path in files:
                if compress_base and path.name == "base.apk":
                    archive.write(path, path.name, compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
                else:
                    archive.write(path, path.name)
        if pending.stat().st_size < RELEASE_ASSET_LIMIT:
            with zipfile.ZipFile(pending) as archive:
                require(archive.testzip() is None, "Final split bundle integrity failed")
            return
    raise ValueError("Verified split set cannot fit in a GitHub Release asset")


def build(args):
    spec = module_engine.INPUTS.get(args.app, {})
    if args.app == "allrelic":
        package_name, module_id, library = PACKAGE, MODULE, "libil2cpp.so"
    else:
        catalog = json.loads((Path(__file__).resolve().parents[2] / "catalog.json").read_bytes())
        app = next(a for a in catalog["apps"] if a["id"] == args.app)
        variant = next(v for v in app["variants"] if v["id"] == args.variant)
        require(sha256(args.module) == args.module_digest, "Module differs from the selected release")
        require(args.source_cert == spec["sourceSigner"], "Publisher differs from the catalog")
        contract, descriptor_sha = module_engine.requirements(args.module, spec, variant)
        package_name, module_id, library = variant["packageName"], contract["module"], contract["native"]["host"]
    signing = signing_environment()
    os.environ.update({name: value for name, value in signing.items() if name.startswith("TEMPLATE_")})
    host_certificate = signing["TEMPLATE_CERT_SHA256"]
    source, module, patcher, output = [Path(value).resolve() for value in
                                        [args.source, args.module, args.patcher, args.output]]
    require(re.fullmatch(r"[0-9a-f]{40}", args.module_sha), "Invalid module commit")
    require(re.fullmatch(r"[1-9][0-9]*", args.version_code), "Invalid versionCode")
    require(not output.exists(), "Output already exists; refusing to replace a published bundle")
    require(sha256(patcher) == PATCHER_SHA256, "LSPatch JAR integrity check failed")
    sdk = Path(args.sdk).resolve()
    apksigner, zipalign, aapt = [sdk / tool for tool in ["apksigner", "zipalign", "aapt2"]]
    manifest = json.loads((source / "manifest.json").read_text())
    splits = source_splits(manifest, source, args.version_code, args.version_name, package_name,
                           spec.get("requiredSplits", ()))
    base_name = next(split["file"] for split in splits if split["id"] == "base")

    def verify_original(split):
        apk = source / split["file"]
        certificate(apksigner, apk, args.source_cert)
        package = badging(aapt, apk)
        require(package.get("name") == package_name and package.get("versionCode") == args.version_code,
                "Split Android package/version does not match XAPK manifest")
        if split["id"] == "base":
            require(not package.get("split") and package.get("versionName") == args.version_name, "Wrong base identity")
        else:
            require(package.get("split") == split["id"], "Wrong Android split identity")
        with zipfile.ZipFile(apk) as archive:
            names = archive.namelist()
            require(len(names) == len(set(names)) and "assets/lspatch/config.json" not in names,
                    "Expected an unmodified publisher APK")
            require(archive.testzip() is None, "Corrupt source APK")
            native = [name for name in archive.namelist() if name.startswith("lib/") and name.endswith(".so")]
            require(all(name.startswith("lib/arm64-v8a/") for name in native), "Unexpected native source ABI")
            return f"lib/arm64-v8a/{library}" in native

    def verify_prebuilt():
        certificate(apksigner, module, args.module_cert)
        identity = badging(aapt, module)
        require(identity.get("name") == module_id, "Wrong Android module package")
        if args.app == "allrelic":
            verify_allrelic_module(module)
        else:
            if spec.get("provenance"):
                module_engine.provenance(module, args.module_sha, identity["versionName"])
            with zipfile.ZipFile(module) as archive:
                require(package_name in archive.read("META-INF/xposed/scope.list").decode().splitlines(),
                        "Module does not support this host")
                required = contract["native"]["module"]
                if required:
                    require("lib/arm64-v8a/" + required in archive.namelist(), "Missing native ARM64 module")
                else:
                    require(not any(n.startswith("lib/") and n.endswith(".so") for n in archive.namelist()),
                            "Unexpected native payload in Java-only module")

    with ThreadPoolExecutor(max_workers=4) as pool:
        prebuilt = pool.submit(verify_prebuilt)
        engines = list(pool.map(verify_original, splits))
        require(library is None or any(engines), "Required ARM64 engine is missing")
        prebuilt.result()

    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="catalog-package-", dir=output.parent) as temp:
        work = Path(temp)
        key = Path(signing["TEMPLATE_KS_PATH"])
        bundle = work / "bundle"
        bundle.mkdir()
        normalized = {**manifest, "split_apks": [], "split_configs": []}
        normalized.pop("icon", None)

        host_receipt = None
        if args.app in DESCRIBED:
            parts = {part["id"]: (source / part["file"], part["file"]) for part in splits if part["id"] != "base"}
            host_manifest, host_receipt = prepare_host_set(
                spec, module, source / base_name, args.google_companion, bundle, work,
                host_certificate, parts=parts, descriptor_sha=descriptor_sha,
                host=(package_name, args.version_code, args.version_name, variant["architecture"]))

        def patch_and_sign(split, name, original):
            if split["id"] == "base":
                run("java", "-cp", patcher, Path(__file__).resolve().parents[1] / "RunLspatch.java", patcher, key,
                    source / base_name, "-m", module, "-o", work / "patched", "-l", "2", "-f")
                candidates = list((work / "patched").glob("*-lspatched.apk"))
                require(len(candidates) == 1, "Patcher did not produce exactly one base APK")
                original = candidates[0]
            aligned = work / (name + ".aligned")
            run(zipalign, "-f", "-P", "16", "4", original, aligned)
            run(apksigner, "sign", "--v4-signing-enabled", "false", "--alignment-preserved", "true",
                "--ks", key, "--ks-pass", "env:TEMPLATE_KS_PASS", "--ks-key-alias", signing["TEMPLATE_KEY_ALIAS"], "--key-pass", "env:TEMPLATE_KEY_PASS",
                "--out", bundle / name, aligned)

        def sign_split(split):
            name = "base.apk" if split["id"] == "base" else split["file"]
            if args.app == "allrelic":
                patch_and_sign(split, name, source / split["file"])
            certificate(apksigner, bundle / name, host_certificate)
            identity = badging(aapt, bundle / name)
            require(identity.get("name") == package_name and identity.get("versionCode") == args.version_code
                    and identity.get("split", "base") == split["id"],
                    "Patched Android package identity changed")
            # The pinned multi-ABI loader can leave unused architectures unaligned; ARM64
            # and all other package entries must pass the Android alignment check.
            alignment = subprocess.run([str(zipalign), "-c", "-P", "16", "-v", "4", str(bundle / name)],
                                       text=True, capture_output=True)
            bad = [line for line in alignment.stdout.splitlines() if "(BAD - " in line]
            require(all(re.search(r"assets/lspatch/so/(armeabi-v7a|x86|x86_64)/liblspatch\.so \(BAD - ", line)
                        for line in bad), "Patched APK alignment failed")
            require(alignment.returncode == 0 or (alignment.returncode == 1 and bad), "zipalign verification failed")
            return name

        # Start the slower base first. Independent splits can finish while the base is packaged.
        ordered = sorted(splits, key=lambda split: split["id"] != "base")
        with ThreadPoolExecutor(max_workers=4) as pool:
            names = list(pool.map(sign_split, ordered))
        for split, name in zip(ordered, names):
            normalized["split_apks"].append({"file": name, "id": split["id"]})
            if split["id"] != "base":
                normalized["split_configs"].append(split["id"])
        if args.app == "allrelic":
            verify_embedded(bundle / "base.apk", source / base_name, module, module_id)
        normalized["total_size"] = sum(p.stat().st_size for p in bundle.glob("*.apk"))
        (bundle / "manifest.json").write_text(json.dumps(normalized, ensure_ascii=False) + "\n")
        info = {"schema": 1, "packageName": package_name, "architecture": "arm64-v8a",
                "source": args.source_kind,
                "versionCode": args.version_code, "versionName": args.version_name,
                "moduleSha": args.module_sha, "moduleSha256": sha256(module), "moduleCertSha256": args.module_cert,
                "sourceCertSha256": args.source_cert, "hostCertSha256": host_certificate,
                "lspatchSha256": PATCHER_SHA256, "api": 102, "runtimeValidated": False,
                "apks": {p.name: sha256(p) for p in sorted(bundle.glob("*.apk"))}}
        if args.app in DESCRIBED:
            info.update(hostManifestSha256=host_manifest, profile=spec["engine"],
                        packagingSchema=contract["schema"],
                        requirementsDigest=descriptor_sha, recipe=module_engine.recipe(spec))
            if args.google_companion:
                info["companionSha256"] = sha256(args.google_companion)
            if "serviceProcess" in spec:
                info.update(originalBaseSha256=sha256(source / base_name),
                            serviceProcess=dict(spec["serviceProcess"], versionCode=args.version_code,
                                                versionName=args.version_name, isolatedProcess=False, exported=False))
        (bundle / "build-info.json").write_text(json.dumps(info, indent=2) + "\n")
        pending = work / "download.apks"
        write_download(bundle, pending)
        shutil.move(pending, output)
    return host_receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", choices=["allrelic", *DESCRIBED], default="allrelic")
    parser.add_argument("--variant")
    parser.add_argument("--module-digest")
    parser.add_argument("--google-companion", type=Path)
    parser.add_argument("--source-kind", choices=["google-play", "apkpure"], required=True)
    for name in ["source", "module", "patcher", "output", "sdk", "module-sha", "version-code", "version-name",
                 "source-cert", "module-cert"]:
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    build(args)
    output = Path(args.output).resolve()
    print(json.dumps({"output": str(output), "sizeBytes": output.stat().st_size, "sha256": sha256(output)}))


if __name__ == "__main__":
    main()
