"""Fingerprints of runtime files, captured at process startup."""
from hashlib import sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SERVER = sorted(p.name for p in ROOT.glob("*.py") if not p.name.startswith("test_"))
GATEWAY = ["scripts/" + name for name in (
    "muse_browser_gateway.mjs", "chrome_profiles.mjs", "browser_media_files.mjs",
    "muse_worker_profiles.mjs",
)]


def fingerprint(files):
    digest = sha256()
    for name in files:
        digest.update((ROOT / name).read_bytes().replace(b"\r\n", b"\n"))
    return digest.hexdigest()[:16]


SERVER_BUILD = fingerprint(SERVER)
