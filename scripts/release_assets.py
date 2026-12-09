"""Publish an already validated desktop mirror directory using GitHub CLI."""

import argparse
import hashlib
import json
import re
import subprocess
import sys
import time
from pathlib import Path


def gh(*args, missing_ok=False):
    result = subprocess.run(["gh", *args], capture_output=True)
    if result.returncode:
        error = result.stderr.decode(errors="replace").strip()
        if missing_ok and "(HTTP 404)" in error:
            return None
        raise RuntimeError(error or f"gh {args[0]} failed")
    return result.stdout


def api(path, *args, missing_ok=False):
    body = gh("api", path, *args, missing_ok=missing_ok)
    return json.loads(body) if body else None


def expected_files(directory):
    expected = {}
    for file in sorted(directory.iterdir()):
        if file.is_symlink() or not file.is_file() or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]+", file.name):
            raise ValueError(f"Unexpected release entry: {file.name}")
        size = file.stat().st_size
        if size <= 0 or size >= 2**31:
            raise ValueError(f"Invalid GitHub asset size: {file.name}")
        with file.open("rb") as reader:
            digest = hashlib.file_digest(reader, "sha256").hexdigest()
        expected[file.name] = (size, "sha256:" + digest)
    for key in ("SHA256SUMS.txt", "release-manifest.json"):
        if key not in expected:
            raise ValueError(f"Missing {key}")
    verified = set()
    for line in (directory / "SHA256SUMS.txt").read_text(encoding="utf-8-sig").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64}) [ *]([A-Za-z0-9_.-]+)", line)
        if not match:
            raise ValueError("Invalid SHA256SUMS entry")
        digest, name = match.groups()
        if name in verified or name not in expected or expected[name][1] != "sha256:" + digest:
            raise ValueError(f"Conflicting checksum: {name}")
        verified.add(name)
    uncovered = set(expected) - verified - {"SHA256SUMS.txt", "status.png"}
    if uncovered:
        raise ValueError(f"Missing checksums for {sorted(uncovered)}")
    return expected


def asset_index(release, expected, complete):
    assets = {}
    for asset in release["assets"]:
        name = asset["name"]
        if name in assets or expected.get(name) != (asset["size"], asset["digest"]) or asset["state"] != "uploaded":
            raise ValueError(f"Unexpected or conflicting GitHub asset: {name}")
        assets[name] = asset
    if complete and set(assets) != set(expected):
        raise ValueError("GitHub release is missing assets")
    return assets


def verify_bytes(base, asset, expected):
    endpoint = f"{base}/releases/assets/{asset['id']}"
    for attempt in range(3):
        with subprocess.Popen(["gh", "api", "-H", "Accept: application/octet-stream", endpoint],
                              stdout=subprocess.PIPE) as process:
            digest = hashlib.sha256()
            size = 0
            while chunk := process.stdout.read(1024 * 1024):
                digest.update(chunk)
                size += len(chunk)
            if process.wait() == 0 and (size, "sha256:" + digest.hexdigest()) == expected:
                print(f"Verified download: {asset['name']} ({size:,} bytes)", flush=True)
                return
        if attempt < 2:
            time.sleep(2 ** attempt)
    raise ValueError(f"Failed GitHub download or hash check: {asset['name']}")


def find_release(base, tag):
    release = api(f"{base}/releases/tags/{tag}", missing_ok=True)
    if release:
        return release
    page = 1
    while True:
        rows = api(f"{base}/releases?per_page=100&page={page}")
        for row in rows:
            if row["tag_name"] == tag:
                return row
        if len(rows) < 100:
            return None
        page += 1


def reject_rollback(base, tag):
    latest = api(f"{base}/releases/latest", missing_ok=True)
    if not latest:
        return
    family, version = tag.rsplit("-", 1)
    latest_tag = latest["tag_name"]
    if latest_tag.startswith(family + "-") and re.fullmatch(r"v?\d+(?:\.\d+)+", latest_tag[len(family) + 1:]):
        latest_version = latest_tag[len(family) + 1:].lstrip("v")
        if tuple(map(int, latest_version.split("."))) > tuple(map(int, version.lstrip("v").split("."))):
            raise ValueError(f"A newer release is already live: {latest_tag}")


def run(args):
    if not re.fullmatch(r"[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+", args.repo):
        raise ValueError("Invalid repository")
    if not re.fullmatch(r"(codex-app-|claude-app-v)\d+(\.\d+)+", args.tag):
        raise ValueError("Invalid desktop release tag")
    expected = expected_files(args.directory)
    base = f"repos/{args.repo}"
    if not args.check_only:
        reject_rollback(base, args.tag)
    release = find_release(base, args.tag)
    if args.check_only and (not release or release["draft"]):
        raise ValueError("No published release for the requested tag")
    if not release:
        gh("release", "create", args.tag, "--repo", args.repo, "--draft", "--title",
           args.tag, "--notes-file", str(args.notes))
        release = find_release(base, args.tag)
    if not release or release["prerelease"] or release["tag_name"] != args.tag:
        raise ValueError("Unexpected release state")
    release_path = f"{base}/releases/{release['id']}"
    if release["draft"]:
        # GitHub can leave a zero-byte starter after an interrupted upload.
        for asset in release["assets"]:
            if asset["name"] in expected and asset["state"] == "starter" and asset["size"] == 0:
                api(f"{base}/releases/assets/{asset['id']}", "-X", "DELETE")
        release = api(release_path)
        existing = asset_index(release, expected, complete=False)
        for name in sorted(expected.keys() - existing.keys()):
            print(f"Uploading {name}", flush=True)
            for attempt in range(3):
                try:
                    gh("release", "upload", args.tag, str(args.directory / name), "--repo", args.repo)
                    break
                except RuntimeError:
                    current = api(release_path)
                    if not current["draft"]:
                        raise ValueError("Release changed during upload")
                    saved = next((a for a in current["assets"] if a["name"] == name), None)
                    if saved and saved["state"] == "uploaded" and (saved["size"], saved["digest"]) == expected[name]:
                        break
                    if attempt == 2 or (saved and (saved["size"] or saved["state"] != "starter")):
                        raise
                    if saved:
                        api(f"{base}/releases/assets/{saved['id']}", "-X", "DELETE")
                    time.sleep(2 ** attempt)
    release = api(release_path)
    assets = asset_index(release, expected, complete=True)
    for name, asset in assets.items():
        verify_bytes(base, asset, expected[name])
    if release["draft"]:
        verified = api(release_path)
        current = asset_index(verified, expected, complete=True)
        verified_ids = {name: asset["id"] for name, asset in current.items()}
        downloaded_ids = {name: asset["id"] for name, asset in assets.items()}
        if not verified["draft"] or verified["tag_name"] != args.tag or verified_ids != downloaded_ids:
            raise ValueError("Draft changed during verification")
        reject_rollback(base, args.tag)
        api(release_path, "-X", "PATCH", "-F", "draft=false", "-f", "make_latest=true",
            "-f", "body=" + args.notes.read_text(encoding="utf-8-sig"))
    final = api(f"{base}/releases/tags/{args.tag}")
    if final["draft"] or final["prerelease"] or final["id"] != release["id"]:
        raise ValueError("Publication state mismatch")
    asset_index(final, expected, complete=True)
    if release["draft"] and api(f"{base}/releases/latest")["id"] != final["id"]:
        raise ValueError("GitHub latest release failed readback")
    print(f"{final['html_url']} — verified {len(expected)} assets", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--notes", type=Path, required=True)
    parser.add_argument("--check-only", action="store_true", help="Verify an existing published release without writes")
    try:
        run(parser.parse_args())
    except (RuntimeError, ValueError, OSError) as error:
        sys.exit(str(error))
