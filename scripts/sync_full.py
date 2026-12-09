"""Check official Codex inventory, collect all assets and promote one verified release."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

from release_assets import api, find_release, gh, run


def verified_metadata(base, asset):
    if asset["size"] > 2 * 1024 * 1024:
        raise ValueError("Release metadata exceeds the expected size")
    content = gh("api", "-H", "Accept: application/octet-stream", f"{base}/releases/assets/{asset['id']}")
    if len(content) != asset["size"] or "sha256:" + hashlib.sha256(content).hexdigest() != asset["digest"]:
        raise ValueError(f"Metadata download failed verification: {asset['name']}")
    return content


def already_published(base, probe):
    release = find_release(base, probe["tag"])
    if not release or release["draft"]:
        return False
    if release["prerelease"] or release["tag_name"] != probe["tag"]:
        raise ValueError("Unexpected published release identity")
    expected = set(probe["assets"])
    assets = {a["name"]: a for a in release["assets"]}
    if set(assets) != expected or len(assets) != len(release["assets"]):
        raise ValueError("Published tag conflicts with the complete official inventory")
    if any(a["state"] != "uploaded" or not a["size"] or not re.fullmatch("sha256:[a-f0-9]{64}", a["digest"] or "") for a in assets.values()):
        raise ValueError("Published assets are incomplete")
    manifest = json.loads(verified_metadata(base, assets["release-manifest.json"]))
    if manifest.get("sourceFingerprint") != probe["fingerprint"]:
        raise ValueError("Official sources changed for this published version")
    listed = set()
    for line in verified_metadata(base, assets["SHA256SUMS.txt"]).decode("utf-8-sig").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64}) [ *]([A-Za-z0-9_.-]+)", line)
        if not match:
            raise ValueError("Invalid checksum list")
        digest, name = match.groups()
        if name in listed or name not in assets or assets[name]["digest"] != "sha256:" + digest:
            raise ValueError(f"Checksum differs from GitHub asset: {name}")
        listed.add(name)
    if expected - listed - {"SHA256SUMS.txt", "status.png"}:
        raise ValueError("Published checksum inventory is incomplete")
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY"), required=not os.environ.get("GITHUB_REPOSITORY"))
    parser.add_argument("--version")
    args = parser.parse_args()
    collector = [sys.executable, str(Path(__file__).with_name("collect_codex.py"))]
    version_option = ["--version", args.version] if args.version else []
    probe = json.loads(subprocess.check_output([*collector, "--probe", *version_option]))
    if already_published("repos/" + args.repo, probe):
        print(f"Verified complete inventory, unchanged: {probe['tag']}")
        return
    with tempfile.TemporaryDirectory(prefix="codex-mirror-") as staging:
        directory = Path(staging) / "assets"
        notes = Path(staging) / "release-notes.md"
        env = {**os.environ, "GITHUB_REPOSITORY": args.repo}
        subprocess.run([*collector, "--version", probe["version"], "--output", str(directory), "--notes", str(notes)], check=True, env=env)
        manifest = json.loads((directory / "release-manifest.json").read_bytes())
        if manifest.get("sourceFingerprint") != probe["fingerprint"] or {p.name for p in directory.iterdir()} != set(probe["assets"]):
            raise ValueError("Official inventory changed during collection")
        run(argparse.Namespace(repo=args.repo, directory=directory, tag=probe["tag"], notes=notes, check_only=False))


if __name__ == "__main__":
    main()
