"""Collect one complete stable Codex release from the Microsoft Store and OpenAI."""

import argparse
import base64
import concurrent.futures
import hashlib
import json
import mmap
import os
from pathlib import Path
import plistlib
import re
import struct
import subprocess
import sys
import uuid
import xml.etree.ElementTree as ET
import zipfile
from datetime import timezone
from email.utils import parsedate_to_datetime

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.exceptions import InvalidSignature
from PIL import Image, ImageDraw, ImageFont

BASE = "https://persistent.oaistatic.com/codex-app-prod/"
SPARKLE = "{http://www.andymatuschak.org/xml-namespaces/sparkle}"
SPARKLE_KEY = "mNfr1v9t63BfgDtlw4C8lRvSY6uMggIXABDOCi3tS6k="
WINDOWS = Path(__file__).with_name("windows_assets.mjs")
CONTROL_FILES = {"SHA256SUMS.txt", "SHA256SUMS-windows.txt", "SHA256SUMS-macos.txt",
                 "release-manifest.json", "status.png"}


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_text(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    stage = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        stage.write_bytes(value.encode("utf-8"))
        stage.replace(path)
    finally:
        stage.unlink(missing_ok=True)


def curl(url, *args):
    if not url.startswith(BASE) or not re.fullmatch(r"[A-Za-z0-9_.-]+", url[len(BASE):]):
        raise ValueError("Unexpected OpenAI asset URL")
    result = subprocess.run(["curl", "--silent", "--show-error", "--fail", "--proto", "=https",
                             "--connect-timeout", "20", "--max-time", "1800", "--retry", "3",
                             "--retry-delay", "2", "--retry-all-errors", *args, url], capture_output=True)
    if result.returncode:
        raise ValueError(f"OpenAI request failed for {url[len(BASE):]} (curl {result.returncode})")
    return result.stdout


def windows_data(*args):
    result = subprocess.run(["node", str(WINDOWS), *map(str, args)], stdout=subprocess.PIPE, check=True)
    return json.loads(result.stdout)


def positive_size(value):
    size = int(value)
    if not 0 < size < 2**31:
        raise ValueError(f"Invalid release asset length {value}")
    return size


def appcast_asset(entry, expected_source, name):
    if entry is None or entry.get("url") != BASE + expected_source:
        raise ValueError(f"Official appcast is missing the expected artifact {name}")
    signature = entry.get(SPARKLE + "edSignature", "")
    if len(base64.b64decode(signature, validate=True)) != 64:
        raise ValueError(f"Invalid Sparkle signature for {name}")
    return {"name": name, "url": entry.get("url"), "size": positive_size(entry.get("length")),
            "signature": signature}


def mac_source(arch, version):
    feed_url = BASE + ("appcast.xml" if arch == "arm64" else "appcast-x64.xml")
    feed = ET.fromstring(curl(feed_url))
    items = [item for item in feed.findall("channel/item")
             if item.findtext(SPARKLE + "shortVersionString") == version]
    if len(items) != 1:
        raise ValueError(f"Waiting for one matching macOS {arch} entry for {version} (found {len(items)})")
    item = items[0]
    hardware = item.findtext(SPARKLE + "hardwareRequirements")
    if hardware and hardware not in (arch, "x86_64" if arch == "x64" else arch):
        raise ValueError(f"Unexpected hardware requirement for macOS {arch}")
    build = item.findtext(SPARKLE + "version")
    if not build or not build.isdecimal():
        raise ValueError(f"Invalid Sparkle build for macOS {arch}")
    archive = appcast_asset(item.find("enclosure"), f"ChatGPT-darwin-{arch}-{version}.zip",
                            f"Codex-darwin-{arch}-{version}.zip")
    deltas = []
    for entry in item.findall(SPARKLE + "deltas/enclosure"):
        previous = entry.get(SPARKLE + "deltaFrom", "")
        if not previous.isdecimal() or int(previous) >= int(build):
            raise ValueError(f"Invalid delta base version for macOS {arch}")
        name = f"ChatGPT{build}-{previous}-{arch}.delta"
        delta = appcast_asset(entry, name, name)
        delta["deltaFrom"] = previous
        deltas.append(delta)
    dmg_url = BASE + f"ChatGPT-{version}-{arch}.dmg"
    headers = curl(dmg_url, "--head").decode("iso-8859-1")
    fields = {k.lower(): v.strip() for k, _, v in (line.partition(":") for line in headers.splitlines()) if _}
    dmg = {"name": f"Codex-mac-{arch}.dmg", "url": dmg_url,
           "size": positive_size(fields["content-length"]), "etag": fields.get("etag", ""),
           "lastModified": fields.get("last-modified", "")}
    return {"architecture": arch, "appVersion": version, "build": build, "appcastUrl": feed_url,
            "officialPublishedAt": item.findtext("pubDate"), "dmg": dmg, "zip": archive,
            "deltas": sorted(deltas, key=lambda d: int(d["deltaFrom"]))}


def mac_assets(source):
    return [source["dmg"], source["zip"], *source["deltas"]]


def discover(version):
    official = windows_data("probe")
    release = official["release"]
    version = version or release["releaseVersion"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version) or release["releaseVersion"] != version:
        raise ValueError(f"Windows upstream serves {release['releaseVersion']}, requested {version}")
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        mac = dict(zip(("arm64", "x64"), pool.map(lambda a: mac_source(a, version), ("arm64", "x64"))))
    win_names = [pkg["packageFullName"] + ".Msix" for pkg in official["windows"].values()]
    names = [*win_names, *(item["name"] for s in mac.values() for item in mac_assets(s)), *CONTROL_FILES]
    if len(set(names)) != len(names):
        raise ValueError("Duplicate upstream artifact")
    result = {"version": version, "tag": "codex-app-" + version, "windowsPackageVersion": release["buildVersion"],
              "windowsManifest": release, "windows": official["windows"], "macos": mac, "assets": sorted(names)}
    result["fingerprint"] = hashlib.sha256(json.dumps(result, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return result


def fetch_mac(asset, output):
    path = output / asset["name"]
    # An unsigned DMG is freshly fetched from the official version-specific URL. Cached signed
    # artifacts are checked against the current signed feed before they are accepted.
    stage = path.with_name(path.name + "." + uuid.uuid4().hex + ".part")
    candidate = path
    if "signature" not in asset or not path.is_file() or path.stat().st_size != asset["size"]:
        candidate = stage
    try:
        for attempt in range(2):
            if candidate == stage:
                curl(asset["url"], "--output", str(stage))
            if candidate.stat().st_size != asset["size"]:
                raise ValueError(f"Wrong size for {path.name}")
            if "signature" in asset:
                try:
                    with candidate.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
                        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(SPARKLE_KEY))
                        key.verify(base64.b64decode(asset["signature"]), data)
                except InvalidSignature:
                    if candidate == path and attempt == 0:
                        candidate = stage
                        continue
                    raise ValueError(f"Invalid Sparkle signature for {path.name}") from None
            else:
                with candidate.open("rb") as stream:
                    stream.seek(-512, os.SEEK_END)
                    if stream.read(4) != b"koly":
                        raise ValueError(f"Invalid DMG trailer for {path.name}")
            if candidate == stage:
                stage.replace(path)
            print(f"Verified {path.name}", file=sys.stderr, flush=True)
            return
    finally:
        stage.unlink(missing_ok=True)


def verify_mac_zip(output, source):
    with zipfile.ZipFile(output / source["zip"]["name"]) as archive:
        candidates = [n for n in archive.namelist() if re.fullmatch(r"[^/]+\.app/Contents/Info\.plist", n)]
        if len(candidates) != 1:
            raise ValueError("Missing macOS app identity")
        info = plistlib.loads(archive.read(candidates[0]))
        if (info["CFBundleIdentifier"], info["CFBundleShortVersionString"], str(info["CFBundleVersion"]),
            info["SUPublicEDKey"]) != ("com.openai.codex", source["appVersion"], source["build"], SPARKLE_KEY):
            raise ValueError(f"Incorrect bundle identity or build in {source['zip']['name']}")
        binary = candidates[0].removesuffix("Info.plist") + "MacOS/" + info["CFBundleExecutable"]
        with archive.open(binary) as stream:
            magic, cpu = struct.unpack("<II", stream.read(8))
        if magic != 0xFEEDFACF or cpu != {"x64": 0x01000007, "arm64": 0x0100000C}[source["architecture"]]:
            raise ValueError(f"Wrong Mach-O architecture in {source['zip']['name']}")


def windows_identity(path, pkg, version):
    with zipfile.ZipFile(path) as archive:
        identity = ET.fromstring(archive.read("AppxManifest.xml")).find("{*}Identity")
        if identity is None or (identity.get("Name"), identity.get("ProcessorArchitecture"), identity.get("Version")) != (
                "OpenAI.Codex", pkg["architecture"], pkg["version"]):
            raise ValueError(f"Unexpected Appx identity in {path.name}")
        with archive.open("app/resources/app.asar") as stream:
            _, length, _, size = struct.unpack("<IIII", stream.read(16))
            if not 0 < size <= length - 8 <= 16 * 1024 * 1024:
                raise ValueError("Invalid ASAR index length")
            entry = json.loads(stream.read(length - 8)[:size])["files"]["package.json"]
            if not 0 < entry["size"] < 2 * 1024 * 1024:
                raise ValueError("Invalid embedded package metadata length")
            stream.seek(8 + length + int(entry["offset"]))
            app = json.loads(stream.read(entry["size"]))
        if app.get("name") != "openai-codex-electron" or app.get("version") != version:
            raise ValueError(f"Incorrect internal app version in {path.name}")
        pattern = re.compile(rb"local buildversion: ([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?)\nplatform:")
        with archive.open("app/resources/codex.exe") as binary:
            tail = b""
            while chunk := binary.read(2**20):
                data = tail + chunk
                match = pattern.search(data)
                if match:
                    return match[1].decode("ascii")
                tail = data[-128:]
    return None


def make_status(path, plan):
    image = Image.new("RGB", (900, 220), "#172233")
    draw = ImageDraw.Draw(image)
    for y, line, size in [(26, "Codex  " + plan["version"], 42),
                          (106, "Windows   x64  /  ARM64", 25),
                          (154, "macOS       Apple Silicon  /  Intel", 25)]:
        draw.text((36, y), line, fill="white", font=ImageFont.load_default(size=size))
    image.save(path, format="PNG")


def release_notes(version, windows, mac, repo):
    base = ""
    if repo and re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", repo):
        base = f"https://github.com/{repo}/releases/download/codex-app-{version}/"

    def installer(name):
        return f"[`{name}`]({base}{name})" if base else f"`{name}`"

    lines = [f"## Codex {version}", "", "本版包含微软商店的 Windows 安装包和 OpenAI 发布的 macOS 安装包、完整更新包、差量包。",
             "", "| 平台 | 安装包 | 平台包版本 / build | 后端版本 |", "|---|---|---|---|"]
    if base:
        lines[0:0] = [f"![Codex {version}]({base}status.png)", ""]
    for arch in ("x64", "arm64"):
        pkg = windows[arch]
        label = "ARM64" if arch == "arm64" else "x64"
        lines.append(f"| Windows {label} | {installer(pkg['assetName'])} | {pkg['version']} | {pkg['backendVersion'] or ''} |")
    for arch, label in [("arm64", "Apple Silicon"), ("x64", "Intel")]:
        lines.append(f"| macOS {label} | {installer(mac[arch]['dmg']['name'])} | {mac[arch]['build']} | |")
    count = sum(len(source["deltas"]) for source in mac.values())
    lines.extend(["", f"macOS 两种架构共提供 2 个完整更新 ZIP 和 {count} 个 Sparkle 差量文件。",
                  f"下载后可使用 {installer('SHA256SUMS.txt')} 核对 SHA-256。{installer('release-manifest.json')} 记录各架构的版本和官方来源。",
                  "", "### English", "",
                  f"Official stable installers for Windows x64, Windows ARM64, macOS Apple Silicon and macOS Intel. "
                  f"Includes two full macOS update ZIP archives and {count} Sparkle deltas.",
                  "Verify your download with `SHA256SUMS.txt`. See `release-manifest.json` for upstream metadata."])
    return "\n".join(lines) + "\n"


def collect(plan, output, notes):
    output.mkdir(parents=True, exist_ok=True)
    if notes.resolve().parent == output.resolve():
        raise ValueError("Release notes must be outside the assets directory")
    extras = {p.name for p in output.iterdir()} - set(plan["assets"])
    if extras:
        raise ValueError(f"Unexpected assets in output directory: {sorted(extras)}")
    version = plan["version"]
    mac = plan["macos"]
    mac_items = [item for s in mac.values() for item in mac_assets(s)]
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        windows_job = pool.submit(windows_data, "collect", version, output)
        list(pool.map(lambda item: fetch_mac(item, output), mac_items))
        if windows_job.result()["windows"] != plan["windows"]:
            raise ValueError("Windows catalog changed during collection. Retry sync.")
    for source in mac.values():
        verify_mac_zip(output, source)
    windows = {}
    for arch, pkg in plan["windows"].items():
        name = pkg["packageFullName"] + ".Msix"
        backend = windows_identity(output / name, pkg, version)
        windows[arch] = {**pkg, "appVersion": version, "backendVersion": backend, "assetName": name,
                         "status": "downloadable", "downloadable": True, "currentForCodexVersion": True}
    windows_names = [s["assetName"] for s in windows.values()]
    hashes = {n: sha256(output / n) for n in windows_names + [a["name"] for a in mac_items]}
    for pkg in windows.values():
        if hashes[pkg["assetName"]] != pkg["sha256"]:
            raise ValueError(f"Microsoft catalog hash mismatch for {pkg['assetName']}")
    for source in mac.values():
        for item in mac_assets(source):
            item["sha256"] = hashes[item["name"]]
        source["appcast"] = {"shortVersionString": version, "version": source["build"],
                             "enclosureUrl": source["zip"]["url"], "enclosureLength": source["zip"]["size"],
                             "enclosureSignature": source["zip"]["signature"], "deltas": source["deltas"]}
        source.update(bundleShortVersion=version, bundleVersion=source["build"], downloadable=True,
                      status="downloadable", currentForCodexVersion=True, url=source["dmg"]["url"],
                      contentLength=source["dmg"]["size"], sha256=source["dmg"]["sha256"])
    # Keep generated assets stable across retries of a partial draft upload.
    upstream_date = max(parsedate_to_datetime(source["officialPublishedAt"]) for source in mac.values())
    manifest = {"schemaVersion": 1, "officialMacPublishedAt": upstream_date.astimezone(timezone.utc).isoformat(),
                "codexVersion": version, "sourceFingerprint": plan["fingerprint"],
                "sources": {"windows": {"productId": plan["windowsManifest"]["storeProductId"],
                                        "version": plan["windowsPackageVersion"], "appVersion": version,
                                        "backendVersion": windows["x64"]["backendVersion"],
                                        "updateManifest": plan["windowsManifest"], "architectures": windows},
                            "macos": mac},
                "derived": {"codexVersion": version, "platformCompleteness": "complete",
                            "includeWindows": True, "includeMacos": True,
                            "includeWindowsX64": True, "includeWindowsArm64": True,
                            "includeMacosArm64": True, "includeMacosX64": True,
                            "missingArchitectures": [], "missingPlatforms": []}}
    write_text(output / "release-manifest.json", json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    make_status(output / "status.png", plan)
    for filename, names in [("SHA256SUMS-macos.txt", [a["name"] for a in mac_items]),
                            ("SHA256SUMS-windows.txt", windows_names)]:
        write_text(output / filename, "".join(f"{hashes[n]}  {n}\n" for n in sorted(names)))
        hashes[filename] = sha256(output / filename)
    hashes["release-manifest.json"] = sha256(output / "release-manifest.json")
    write_text(output / "SHA256SUMS.txt", "".join(f"{h}  {n}\n" for n, h in sorted(hashes.items())))
    if set(p.name for p in output.iterdir()) != set(plan["assets"]):
        raise ValueError("Incomplete release directory")
    write_text(notes, release_notes(version, windows, mac, os.environ.get("GITHUB_REPOSITORY")))
    print(f"{plan['tag']}: verified {len(plan['assets'])} files", file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--probe", action="store_true")
    parser.add_argument("--version")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--notes", type=Path)
    args = parser.parse_args()
    if not args.probe and not (args.output and args.notes):
        parser.error("collection requires --output and --notes")
    plan = discover(args.version)
    if args.probe:
        print(json.dumps(plan, separators=(",", ":")))
    else:
        collect(plan, args.output, args.notes)


if __name__ == "__main__":
    main()
