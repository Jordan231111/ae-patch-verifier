"""Load the pinned pure Python Play client directly from the checkout."""

import hashlib
import json
from pathlib import Path
import re
import sys


def verified_wheels(root):
    folder = root / ".github/play-client"
    lock = (folder / "requirements.txt").read_bytes()
    expected = json.loads((root / "scripts/catalog/inputs.json").read_bytes())["playClientLock"]
    if hashlib.sha256(lock).hexdigest() != expected:
        raise ValueError("Wrong Play client lock file")

    pins = set()
    for row in lock.decode().splitlines():
        if not row or row.startswith("#"):
            continue
        match = re.fullmatch(r"[\w.-]+==[\w.-]+ --hash=sha256:([a-f0-9]{64})", row)
        if not match or match[1] in pins:
            raise ValueError("Invalid Play client lock entry")
        pins.add(match[1])

    # These exact universal wheels contain pure Python, including the CA bundle.
    # Do not add any paths before validating the complete set.
    paths = sorted(folder.glob("*.whl"))
    for path in paths:
        if not path.name.endswith(("-py3-none-any.whl", "-py2.py3-none-any.whl")) or path.is_symlink():
            raise ValueError("Expected a universal Play client wheel")
        with path.open("rb") as source:
            actual = hashlib.file_digest(source, "sha256").hexdigest()
        if actual not in pins:
            raise ValueError("Unrecognized Play client wheel")
        pins.remove(actual)
    if not paths or pins:
        raise ValueError("Missing Play client wheel")
    return paths


def load_play_client():
    sys.path[:0] = map(str, verified_wheels(Path(__file__).resolve().parents[2]))
