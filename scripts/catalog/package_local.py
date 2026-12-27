#!/usr/bin/env python3
"""Build a registered Workshop edition from a precompiled module and local APKs, offline."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_apks
import bundle
import module_engine
import refresh
import workshop_client


EDITIONS = {v["id"]: (a["id"], v) for a in refresh.CATALOG if a["id"] in build_apks.DESCRIBED
            for v in a["variants"]}


def local_tools():
    """Only use a local checkout or a complete local copy of the pinned producer."""
    if os.environ.get("WORKSHOP_TOOLS_DIR"):
        return Path(os.environ["WORKSHOP_TOOLS_DIR"]).resolve()
    lock = workshop_client.LOCK
    cache = Path.home() / ".cache/lsposed-workshop" / lock["commit"]
    if all((cache / name).is_file() for name in lock["files"] if name != "prepare_workshop.py"):
        return cache
    return refresh.ROOT.parent / "lsposed-universal-template/tools"


def stage_tools(root, engine):
    tools = root / "tools"
    tools.mkdir()
    for name in engine["packager"]["files"]:
        try:
            data = workshop_client.checked_bytes(name)
        except FileNotFoundError as error:
            raise ValueError(f"Missing pinned {name}. Set WORKSHOP_TOOLS_DIR to the local tools "
                             f"directory at {engine['packager']['commit']}") from error
        (tools / name).write_bytes(data)
    refresh.stage_patcher(root)
    (root / "gradle").mkdir()
    (root / "gradle/signing-certificate.sha256").write_text(
        module_engine.INPUTS["sharedSigning"]["certificateSha256"] + "\n")


def stage_source(folder, originals, variant, aapt):
    """Use signed manifest identities for names. Never write beside the supplied APKs."""
    parts = []
    seen = set()
    base = None
    for path in originals:
        identity = build_apks.badging(aapt, path)
        if identity["name"] != variant["packageName"]:
            raise ValueError("APK package differs from the selected edition")
        split = identity.get("split", "")
        if not split:
            base = identity
        elif not re.fullmatch(r"[A-Za-z0-9_.-]+", split) or split == "base":
            raise ValueError("Invalid Android split ID")
        key = split or "base"
        if key in seen:
            raise ValueError("Duplicate APK identity")
        seen.add(key)
        parts.append({"file": key + ".apk", "id": key})
    if not base:
        raise ValueError("Missing original base APK")
    manifest = dict(package_name=base["name"], version_name=base["versionName"],
                    version_code=base["versionCode"], split_apks=parts)
    folder.mkdir()
    for part, original in zip(parts, originals):
        (folder / part["file"]).symlink_to(original.resolve(strict=True))
    (folder / "manifest.json").write_text(json.dumps(manifest))
    # The shared builder rechecks every APK signature, split ID, version and ABI.
    return manifest


def module_revision(module, spec, supplied):
    if not supplied and spec.get("provenance"):
        meta = module_engine.build_metadata(module)
        supplied = meta.get("moduleCommit") if isinstance(meta, dict) else None
    if not isinstance(supplied, str) or not re.fullmatch(r"[0-9a-f]{40}", supplied):
        raise ValueError("Provide --module-sha with the module's full source commit")
    return supplied


def package(args):
    app, variant = EDITIONS[args.variant]
    spec = module_engine.INPUTS[app]
    engine = module_engine.profile(spec)
    if args.service_process_compat and "serviceProcess" not in spec:
        raise ValueError("This edition has no registered service adjustment")
    if bool(engine["companion"]) != bool(args.google_companion):
        raise ValueError("Supply --google-companion exactly for editions requiring a companion")
    output = args.output.absolute()
    receipt = args.receipt.absolute() if args.receipt else None
    if receipt and output.resolve() == receipt.resolve():
        raise ValueError("Bundle and receipt must be distinct")
    for dest in (output, receipt):
        if dest:
            if dest.exists() or dest.is_symlink():
                raise ValueError(f"Use a new output path: {dest}")
            dest.parent.mkdir(parents=True, exist_ok=True)

    sdk = Path(os.environ["ANDROID_HOME"]) / "build-tools/37.0.0"
    signing = build_apks.signing_environment()
    cert = module_engine.INPUTS["sharedSigning"]["certificateSha256"]
    if signing["TEMPLATE_CERT_SHA256"] != cert or variant["signer"] != cert:
        raise ValueError("Local signer differs from the Workshop edition")
    with tempfile.TemporaryDirectory(prefix="workshop-local-", dir=output.parent) as tmp:
        root = Path(tmp)
        module, source, candidate = root / "module.apk", root / "source", root / "candidate.apks"
        shutil.copyfile(args.module, module)
        manifest = stage_source(source, args.apks, variant, sdk / "aapt2")
        stage_tools(root, engine)
        revision = module_revision(module, spec, args.module_sha)
        host = build_apks.build(argparse.Namespace(
            app=app, variant=args.variant, source=source, source_kind="local", module=module,
            module_sha=revision, module_digest=bundle.digest(module), module_cert=cert,
            google_companion=args.google_companion, source_cert=spec["sourceSigner"],
            version_name=manifest["version_name"], version_code=manifest["version_code"],
            patcher=refresh.ROOT / module_engine.INPUTS["anotherEdenPatcher"]["file"],
            sdk=sdk, output=candidate))
        result = bundle.verify_bundle(candidate, variant["packageName"], manifest["version_name"],
                                      cert, manifest["version_code"])
        # The downloadable ZIP includes build-info and may use different compression.
        # Preserve the producer digest separately from the final archive digest.
        report = dict(host, producer_bundle_sha256=host["bundle_sha256"], bundle_sha256=result["sha256"],
                      size_bytes=result["sizeBytes"], module_commit=revision, variant=args.variant,
                      recipe=module_engine.recipe(spec))
        if "service_process" in host:
            report["service_process_compat"] = host["service_process"]["process"]
        if receipt:
            with tempfile.TemporaryDirectory(dir=receipt.parent) as staging:
                pending = Path(staging) / "receipt.json"
                pending.write_text(json.dumps(report, indent=2) + "\n")
                candidate.replace(output)
                pending.replace(receipt)
        else:
            candidate.replace(output)
    return {"bundle": str(output), **report}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--variant", required=True, choices=sorted(EDITIONS))
    parser.add_argument("--module", required=True, type=Path)
    parser.add_argument("--module-sha", help="Source commit for modules without embedded provenance")
    parser.add_argument("--google-companion", type=Path)
    parser.add_argument("--service-process-compat", action="store_true",
                        help="Require a registered service adjustment. The catalog selects it automatically.")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--receipt", type=Path)
    parser.add_argument("apks", nargs="+", type=Path, help="Original base and every required split")
    args = parser.parse_args()
    if not os.environ.get("ANDROID_HOME"):
        parser.error("Set ANDROID_HOME to the Android SDK directory")
    # Keep repository, store and CI credentials out of local packaging subprocesses.
    tools = local_tools()
    env = refresh.child_env("ANDROID_SIGNING_PROFILE", "TEMPLATE_KS_PATH", "TEMPLATE_KS_PASS",
                            "TEMPLATE_KEY_ALIAS", "TEMPLATE_KEY_PASS", "TEMPLATE_CERT_SHA256")
    os.environ.clear()
    os.environ.update(env, WORKSHOP_TOOLS_DIR=str(tools))
    os.environ["PATH"] = str(Path(env["ANDROID_HOME"]) / "build-tools/37.0.0") + os.pathsep + env["PATH"]
    try:
        print(json.dumps(package(args), indent=2))
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
