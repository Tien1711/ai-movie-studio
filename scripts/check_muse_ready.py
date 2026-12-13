"""Read-only release check for the local Studio and its Chrome pool."""
import argparse
import json
import os
import sys
import time
from pathlib import Path

import httpx
from dotenv import load_dotenv


def check(port, expected):
    root = Path(__file__).resolve().parents[1]
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    from studio_build import SERVER_BUILD, GATEWAY, fingerprint
    load_dotenv(root / ".env")
    target = json.loads((root / "chrome-muse-profile" / "manifest.json").read_text("utf8"))["version"]
    key = os.getenv("STUDIO_API_KEY")
    with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False, timeout=20,
                      headers={"X-API-Key": key} if key else {}) as client:
        health = client.get("/api/health").raise_for_status().json()
        pool = client.get("/api/settings/muse/chrome-profiles").raise_for_status().json()
    profiles = pool["profiles"]
    errors = []
    for label, actual, wanted in (
        ("Studio", health.get("studio_build"), SERVER_BUILD),
        ("Gateway", pool.get("gateway_build"), fingerprint(GATEWAY)),
    ):
        if actual != wanted:
            errors.append(f"{label} runtime {actual or 'unknown'} differs from disk {wanted}")
    if not (health.get("studio") and health.get("muse2api") and health.get("muse_provider") == "browser"
            and pool.get("pool") and health.get("muse_pool")):
        errors.append("Studio, Muse Browser or profile pool unavailable")
    timeout = health.get("script_timeout_seconds")
    value = f"{timeout}s" if timeout is not None else "unknown"
    print(f"Studio {port} | script timeout {value} | target {target}")
    if timeout != 360 or pool.get("extension_target") != target:
        errors.append("Studio runtime does not match this release")
    if len(profiles) != expected or len({p["id"] for p in profiles}) != expected:
        errors.append(f"Expected {expected} paired profiles, found {len(profiles)}")
    for p in profiles:
        version = p.get("extension_version", "?")
        ok = (p.get("online") and p.get("ready") and not p.get("recovering")
              and not p.get("reload") and version == target)
        print(p["name"], version, "ready" if ok else "check", "busy" if p.get("busy") else "")
        if not ok:
            errors.append(f'{p["name"]} needs attention')
    for message in errors:
        print(message)
    return not errors


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--expected", type=int, default=5)
    parser.add_argument("--wait", type=float, default=0, help="Allow startup time in seconds")
    args = parser.parse_args()
    until = time.monotonic() + min(120, max(0, args.wait))
    while True:
        try:
            if check(args.port, args.expected):
                raise SystemExit(0)
        except (httpx.HTTPError, OSError, KeyError, ValueError) as error:
            print(f"Studio check failed: {error}")
        if time.monotonic() >= until:
            raise SystemExit(1)
        time.sleep(3)
