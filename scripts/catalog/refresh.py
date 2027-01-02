"""Prepare a visitor-requested APK set and publish its verified release receipt."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import base64
import errno
from itertools import repeat
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

from bundle import badging, certificate, digest, verify_bundle
from play_versions import play_version
from publish import current_request, bundle_name, delivery_dir, has_published_asset, ready_file
import module_engine


ROOT = Path(__file__).resolve().parents[2]
CATALOG = json.loads((ROOT / "catalog.json").read_bytes())["apps"]
INPUTS = json.loads((ROOT / "scripts/catalog/inputs.json").read_bytes())


def child_env(*extra):
    names = {"PATH", "HOME", "LANG", "TMPDIR", "ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME", *extra}
    return {name: value for name, value in os.environ.items() if name in names}


def download_original(package, target, root, locale="en-US"):
    folder = root / "play"
    subprocess.run([sys.executable, ROOT / "scripts/download-play-apks.py", "--package", package,
                    "--architecture", "arm64-v8a", "--locale", locale, "--expected-version", target["version"],
                    "--expected-version-code", str(target["code"] or 0), "--metadata-source", target["source"],
                    "--regional", "--fast-transfer", "--output", folder], check=True, timeout=690,
                   env=child_env("GPLAYDL_API_KEY", "GPLAYDL_GLOBAL_EMAIL", "GPLAYDL_JP_EMAIL", "PLAY_EMAIL"))
    return folder


def original_for_module(package, target, root, locale):
    cache = os.environ.get("VERIFIED_SOURCE_DIR")
    if cache and os.environ.get("SOURCE_CACHE_HIT") == "true":
        folder = Path(cache)
        # Recheck each restored APK and its publisher in build_apks, just as on a cache miss.
        if folder.is_symlink() or any(p.is_symlink() for p in folder.iterdir()):
            raise ValueError("Invalid source cache layout")
        # The public listing can lag a same-name Play rollout.
        observed = play_version(package, locale, root)
        cached = json.loads((folder / "manifest.json").read_bytes())
        if ("SOURCE_KIND=google-play" in (folder / "source.env").read_text().splitlines()
                and all(cached.get(k) == observed[k] for k in ("package_name", "version_name", "version_code"))):
            print("GPlayDL confirmed the cached publisher APKs. Rechecking signatures.", flush=True)
            return folder
    return download_original(package, target, root, locale)


def cache_originals(source, manifest, kind):
    cache = os.environ.get("VERIFIED_SOURCE_DIR")
    if not cache or os.environ.get("SOURCE_CACHE_HIT") == "true":
        return
    # Store only the validated, public APKs and their minimal manifest. Never cache the
    # working directory, service responses, signed URLs, private tools or signing data.
    folder = Path(cache)
    folder.mkdir(parents=True, exist_ok=True)
    public = {k: manifest[k] for k in ("package_name", "version_code", "version_name")}
    public["split_apks"] = []
    for split in manifest["split_apks"]:
        name = split["file"]
        if not re.fullmatch(r"[A-Za-z0-9._-]+\.apk", name) or (source / name).is_symlink():
            raise ValueError("Invalid source cache member")
        public["split_apks"].append({"id": split["id"], "file": name})
        shutil.copyfile(source / name, folder / name)
    (folder / "manifest.json").write_text(json.dumps(public))
    (folder / "source.env").write_text(f"SOURCE_KIND={kind}\n")


def private_file(args, env, dest, expected):
    with dest.open("wb") as out:
        subprocess.run(["gh", *args], stdout=out, stderr=subprocess.PIPE, check=True, timeout=100, env=env)
    if digest(dest) != expected:
        raise ValueError("Private build input checksum mismatch")


def download_companion(destination, selected):
    with urllib.request.urlopen(selected["url"], timeout=100) as response, destination.open("wb") as stream:
        shutil.copyfileobj(response, stream)
    if digest(destination) != selected["sha256"]:
        raise ValueError("The companion differs from the selected recipe")
    return ["--google-companion", destination]


def queue_tools(pool, packager, env, tools):
    tools.mkdir()
    downloads = []
    for name, fingerprint in packager["files"].items():
        route = f'repos/{packager["repository"]}/contents/tools/{name}?ref={packager["commit"]}'
        downloads.append(pool.submit(private_file, ["api", route, "-H", "Accept: application/vnd.github.raw+json"],
                                     env, tools / name, fingerprint))
    return downloads


def stage_patcher(root):
    patcher = INPUTS["anotherEdenPatcher"]
    if digest(ROOT / patcher["file"]) != patcher["sha256"]:
        raise ValueError("The checkout patcher differs from the selected recipe")
    patcher_dir = root / "artifacts/lspatch"
    patcher_dir.mkdir(parents=True)
    shutil.copyfile(ROOT / patcher["file"], patcher_dir / Path(patcher["file"]).name)
    helper = root / "tools/download-lspatch.sh"
    helper.chmod(0o700)
    subprocess.run([helper], env=child_env(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=True, timeout=100)


def verified_originals(package, target, root, source_signer, locale):
    folder = download_original(package, target, root, locale)
    manifest = json.loads((folder / "manifest.json").read_bytes())
    if manifest.get("expansions") or any(folder.rglob("*.obb")):
        raise ValueError("The source has expansion files outside the installable APK set")
    if manifest["package_name"] != package or target["version"] not in ("unknown", manifest["version_name"]):
        raise ValueError("Source manifest disagrees with the intended release")
    apks = []
    for split in manifest["split_apks"]:
        name = split["file"]
        if not re.fullmatch(r"[\w.-]+\.apk", name, re.ASCII) or not (folder / name).is_file():
            raise ValueError("Invalid source APK filename")
        apks.append(folder / name)
    with ThreadPoolExecutor(max_workers=4) as workers:
        if any(cert != source_signer for cert in workers.map(certificate, apks, repeat(28))):
            raise ValueError("Source app signer changed")
    return apks


def signer_env(identity):
    signing = {**child_env(), **identity.result()}
    if signing["TEMPLATE_CERT_SHA256"] != INPUTS["sharedSigning"]["certificateSha256"]:
        raise ValueError("Configured signer differs from the selected shared identity")
    return signing


def module_release(target, spec):
    sha, checksum = target.get("module"), target.get("moduleDigest")
    if not re.fullmatch(r"[a-f0-9]{40}", sha or "") or not re.fullmatch(r"[a-f0-9]{64}", checksum or ""):
        raise ValueError("The requested module release is missing its commit or checksum")
    tag = target.get("moduleTag", f"module-{sha}")
    asset = target.get("moduleAsset", spec["moduleAsset"])
    legacy = bool(spec.get("legacyModuleAsset")) and asset == spec["legacyModuleAsset"]
    if (asset != spec["moduleAsset"] and not legacy) or (
            tag != f"module-{sha}" and not (legacy and tag == f"workshop-input-{checksum[:20]}")):
        raise ValueError("Unexpected module release tag or asset")
    return sha, checksum, tag, asset


def module_version(module):
    version = badging(module, "aapt2")[1]
    if not re.fullmatch(r"[\w.+-]+", version, re.ASCII):
        raise ValueError("Invalid release APK version")
    return version


def build_described_module(target, variant, root, output, identity):
    spec = INPUTS[target["app"]]
    engine = module_engine.profile(spec)
    if variant["id"] != target.get("variant", variant["id"]):
        raise ValueError("Selected variant does not match the release")
    release = dict(spec, moduleAsset=module_engine.asset_for(spec, variant))
    sha, checksum, tag, asset = module_release(target, release)
    repository = spec.get("repository") or os.environ["AE_MODULE_REPO"]
    patcher = INPUTS["anotherEdenPatcher"]
    recipe = module_engine.recipe(spec)
    if target.get("recipe") != recipe:
        raise ValueError("The requested module or signing recipe changed")
    module = root / asset
    started = time.monotonic()
    env = {**child_env(), "GH_TOKEN": os.environ["MODULE_READ_TOKEN"]}
    with ThreadPoolExecutor(max_workers=6) as pool:
        locale = "ja-JP" if variant.get("region") == "japan" else "en-US"
        validator = pool.submit(module_engine.load, "module_contract")
        original = pool.submit(original_for_module, variant["packageName"], target, root, locale)
        companion = (pool.submit(download_companion, root / "companion.apk", engine["companion"])
                     if engine["companion"] else None)
        prebuilt = pool.submit(private_file, ["release", "download", tag, "-R", repository,
                                              "-p", asset, "-O", "-"], env, module, checksum)
        downloads = queue_tools(pool, engine["packager"], env, root / "tools")
        prebuilt.result()
        validator.result()
        reading = time.monotonic()
        requirements, requirements_digest = module_engine.requirements(module, spec, variant)
        print(f"Module requirements read in {(time.monotonic() - reading) * 1000:.2f} ms.", flush=True)
        if spec.get("provenance"):
            module_engine.provenance(module, sha, module_version(module))
        for download in downloads:
            download.result()
        stage_patcher(root)
        companion_args = companion.result() if companion else []
        source = original.result()
    manifest = json.loads((source / "manifest.json").read_bytes())
    if target["version"] not in ("unknown", manifest["version_name"]) or (
            target["code"] and int(target["code"]) != int(manifest["version_code"])):
        raise ValueError("The source release changed during delivery")
    if "SOURCE_KIND=google-play" not in (source / "source.env").read_text().splitlines():
        raise ValueError("Expected a Google Play delivery")
    kind = "google-play"
    prepared = time.monotonic()
    print(f"Original app and signed prebuilt ready in {prepared - started:.2f}s.", flush=True)
    signing = signer_env(identity)
    # The pinned producer also checks its local distribution certificate file.
    (root / "gradle").mkdir()
    (root / "gradle/signing-certificate.sha256").write_text(signing["TEMPLATE_CERT_SHA256"] + "\n")
    subprocess.run([sys.executable, ROOT / "scripts/catalog/build_apks.py", "--app", target["app"],
                    "--variant", variant["id"],
                    "--source", source, "--source-kind", kind, "--module", module, "--module-sha", sha,
                    "--module-digest", checksum, *companion_args,
                    "--patcher", ROOT / patcher["file"], "--output", output,
                    "--sdk", Path(os.environ["ANDROID_HOME"]) / "build-tools/37.0.0",
                    "--version-code", str(manifest["version_code"]), "--version-name", manifest["version_name"],
                    "--source-cert", spec["sourceSigner"], "--module-cert", signing["TEMPLATE_CERT_SHA256"]],
                   check=True, env=signing, timeout=480)
    print(f"Signed bundle produced in {time.monotonic() - prepared:.2f}s.", flush=True)
    cache_originals(source, manifest, kind)
    return {"moduleDigest": checksum, "moduleSha": sha, "moduleVersion": module_version(module),
            "recipe": recipe, "loaderBuild": patcher["build"],
            **({"companionDigest": engine["companion"]["sha256"]} if engine["companion"] else {}),
            "requirementsDigest": requirements_digest, "packagingSchema": requirements["schema"]}


def build_private(target, variant, root, output, identity):
    if INPUTS[target["app"]].get("engine"):
        return build_described_module(target, variant, root, output, identity)
    started = time.monotonic()
    spec = INPUTS[target["app"]]
    module_sha, module_digest, module_tag, module_asset = module_release(target, spec)
    package = variant["packageName"]
    env = {**child_env(), "GH_TOKEN": os.environ["MODULE_READ_TOKEN"]}
    module = root / "module.apk"
    tools = root / "tools"
    packager = spec["packager"]
    selected_recipe = [INPUTS["anotherEdenPatcher"]["sha256"],
                       INPUTS["sharedSigning"]["certificateSha256"], packager["commit"]]
    selected_recipe = "/".join(selected_recipe)
    if target.get("recipe") != selected_recipe:
        raise ValueError("The requested private recipe changed before this build started")
    with ThreadPoolExecutor(max_workers=4) as pool:
        originals = pool.submit(verified_originals, package, target, root, spec["sourceSigner"],
                                "ja-JP" if variant.get("region") == "japan" else "en-US")
        prebuilt = pool.submit(private_file, ["release", "download", module_tag,
                              "-R", spec["repository"], "-p", module_asset, "-O", "-"], env, module, module_digest)
        for download in queue_tools(pool, packager, env, tools):
            download.result()
        stage_patcher(root)
        prebuilt.result()
        apks = originals.result()
    prepared = time.monotonic()
    print(f"Original app and checked private inputs ready in {prepared - started:.2f}s.", flush=True)
    signing = signer_env(identity)
    # This is the existing pinned private packager. Only its final APK set may be published.
    archive_args = ["--fast-archive"] if packager["fastArchive"] else []
    packager_receipt = root / "packager-receipt.json"
    archive_args += ["--receipt", packager_receipt]
    subprocess.run([sys.executable, tools / "package-lspatch.py", "--module", module, "--output", output,
                    *archive_args, *apks],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=signing, timeout=480)
    print(f"Signed bundle produced in {time.monotonic() - prepared:.2f}s.", flush=True)
    receipt = json.loads(packager_receipt.read_bytes())
    if receipt["module_sha256"] != module_digest:
        raise ValueError("The packaged module does not match the requested checksum")
    version = module_version(module)
    return {"moduleSha": module_sha, "moduleDigest": module_digest, "moduleVersion": version, "recipe": selected_recipe}


def previous_digest(target, current, background):
    previous = target["previous"]
    if current.get("sha256") == previous:
        return previous
    # A serialized job may start after the preceding recipe finished publishing.
    # Rebase only a still-current request. The final write still uses compare-and-swap.
    if background and current_request(target["variant"], target["key"]):
        return current.get("sha256")
    raise ValueError("The requested release has already changed")


def prepare(target, existing, identity=None):
    app = next(a for a in CATALOG if a["id"] == target["app"] and not a.get("statusUrl"))
    variant = next(v for v in app["variants"] if v["id"] == target["variant"])
    if not re.fullmatch(r"[a-f0-9]{64}", target["key"]):
        raise ValueError("Invalid release identity")
    current = ready_file()[0].get(variant["id"], variant)
    verify_only = os.getenv("VERIFY_ONLY") == "true"
    if current.get("requestKey") == target["key"] and not verify_only and has_published_asset(variant["id"], current):
        print("This release is already available.")
        return
    previous = previous_digest(target, current, not verify_only and bool(INPUTS.get(app["id"], {}).get("engine")))
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        if existing:
            if target["module"] != os.environ["MODULE_SHA"] or app["id"] in INPUTS:
                raise ValueError("The build does not match the requested module identity")
            output = Path(os.environ["OUT"])
            metadata = {"moduleSha": target["module"], "recipe": target["recipe"],
                        "moduleVersion": module_version(Path(os.environ["MODULE_APK"]))}
            checksum = digest(Path(os.environ["MODULE_APK"]))
            if checksum != target.get("moduleDigest"):
                raise ValueError("The module APK changed after the download was requested")
            metadata["moduleDigest"] = checksum
        else:
            output = root / "bundle.apks"
            metadata = build_private(target, variant, root, output, identity)
        verify_args = (output, variant["packageName"], None if target["version"] == "unknown" else target["version"],
                       INPUTS["sharedSigning"]["certificateSha256"], target["code"])
        started = time.monotonic()
        receipt = verify_bundle(*verify_args)
        print(f"Finished file and Android signatures verified in {time.monotonic() - started:.2f}s.", flush=True)
        if receipt["versionCode"] < current.get("versionCode", 1):
            raise ValueError("The delivered app is older than the published version")
        if verify_only:
            print(f'Verified {variant["id"]} {receipt["version"]} ({receipt["versionCode"]}).')
            return
        directory = delivery_dir()
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        final = directory / bundle_name(variant["id"], receipt["version"])
        # Only the verified bundle is in the upload step's exact file path.
        try:
            os.link(output, final)
        except OSError as error:
            if error.errno != errno.EXDEV:
                raise
            shutil.copyfile(output, final)
        record = {**receipt, **metadata, "requestKey": target["key"]}
        (directory / "receipt.json").write_text(json.dumps({
            "variant": variant["id"], "previous": previous, "record": record
        }))
        with open(os.environ["GITHUB_OUTPUT"], "a") as out:
            print(f"file={final}", file=out)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["private", "existing"])
    args = parser.parse_args()
    target = json.loads(os.environ["CANDIDATE"])
    if args.command == "existing":
        prepare(target, True)
    else:
        sys.path.insert(0, str(ROOT / "scripts"))
        from setup_shared_signing import NAMES, stage_signing

        # Keep signing data out of store, repository and upload processes. Check the
        # certificate while fetching the receipt and originals, then join before signing.
        values = {name: os.environ.pop(name, "") for name in NAMES}
        with ThreadPoolExecutor(max_workers=1) as worker:
            identity = worker.submit(stage_signing, values)
            prepare(target, False, identity)
