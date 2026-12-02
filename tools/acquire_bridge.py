"""Fetch and verify the AuroraView Web SDK event_bridge.js asset."""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import tarfile
import tempfile
import urllib.request
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_VERSION_FILE = ROOT / ".auroraview-sdk-version"
DEFAULT_OUTPUT = ROOT / "dist" / "event_bridge.js"
SDK_REPO = "try-auroraview/auroraview-web-sdk"
MAX_ARCHIVE_BYTES = 16 * 1024 * 1024
MAX_BRIDGE_BYTES = 2 * 1024 * 1024
BRIDGE_MEMBER = "core/event_bridge.js"
CHUNK_SIZE = 1024 * 1024


def request(url: str):
    return urllib.request.urlopen(
        urllib.request.Request(url, headers={"User-Agent": "auroraview-offscreen-maintainer"}),
        timeout=60,
    )


def read_sdk_version(version: str | None = None, version_file: Path = DEFAULT_VERSION_FILE) -> str:
    value = version_file.read_text(encoding="utf-8").strip() if version is None else version.strip()
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?", value):
        raise ValueError(f"Unsupported SDK version: {value!r}")
    return value


def parse_checksum_line(text: str, filename: str) -> str:
    matches = []
    for line in text.splitlines():
        parts = line.strip().split()
        if len(parts) == 2 and parts[1].lstrip("*") == filename:
            matches.append(parts[0].lower())
    if len(matches) != 1 or not re.fullmatch(r"[0-9a-f]{64}", matches[0]):
        raise ValueError(f"Checksum file does not contain a unique SHA256 for {filename}")
    return matches[0]


def _download_bounded(url: str, destination: Path, limit: int) -> bytes:
    digest = hashlib.sha256()
    total = 0
    with request(url) as response, destination.open("wb") as stream:
        while chunk := response.read(min(CHUNK_SIZE, limit - total + 1)):
            total += len(chunk)
            if total > limit:
                raise ValueError(f"Download exceeds size limit ({limit} bytes): {url}")
            digest.update(chunk)
            stream.write(chunk)
    return digest.hexdigest().encode("ascii")


def extract_bridge(archive_path: Path, output: Path) -> Path:
    """Safely extract core/event_bridge.js from a verified SDK assets tarball."""
    with tarfile.open(archive_path, "r:gz") as archive:
        target_member = None
        for member in archive.getmembers():
            raw_name = member.name.removeprefix("./")
            normalized = PurePosixPath(raw_name)
            if (
                not member.name
                or "\\" in member.name
                or ":" in member.name
                or normalized.is_absolute()
                or any(part in {"", ".", ".."} for part in raw_name.split("/"))
            ):
                raise ValueError(f"Unsafe SDK archive member: {member.name}")
            if member.issym() or member.islnk():
                raise ValueError(f"SDK archive must not contain links: {member.name}")
            clean = normalized.as_posix()
            if clean == BRIDGE_MEMBER:
                if not member.isfile() or member.size <= 0 or member.size > MAX_BRIDGE_BYTES:
                    raise ValueError(f"Invalid {BRIDGE_MEMBER} entry in SDK archive")
                target_member = member
        if target_member is None:
            raise ValueError(f"SDK archive is missing {BRIDGE_MEMBER}")
        extracted = archive.extractfile(target_member)
        if extracted is None:
            raise ValueError(f"Could not read {BRIDGE_MEMBER} from SDK archive")
        payload = extracted.read(MAX_BRIDGE_BYTES + 1)
    if len(payload) > MAX_BRIDGE_BYTES:
        raise ValueError(f"{BRIDGE_MEMBER} exceeds size limit")
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=output.name + ".", dir=output.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(payload)
        Path(temporary).replace(output)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return output


def acquire_bridge(
    *,
    version: str | None = None,
    version_file: Path = DEFAULT_VERSION_FILE,
    output: Path = DEFAULT_OUTPUT,
    repo: str = SDK_REPO,
) -> Path:
    resolved_version = read_sdk_version(version, version_file)
    archive_name = f"sdk-assets-v{resolved_version}.tar.gz"
    base_url = f"https://github.com/{repo}/releases/download/sdk-v{resolved_version}"
    with tempfile.TemporaryDirectory(prefix="auroraview-sdk-") as temporary:
        workdir = Path(temporary)
        checksum_path = workdir / f"{archive_name}.sha256"
        archive_path = workdir / archive_name
        _download_bounded(f"{base_url}/{archive_name}.sha256", checksum_path, 4096)
        expected = parse_checksum_line(checksum_path.read_text(encoding="utf-8"), archive_name)
        actual = _download_bounded(f"{base_url}/{archive_name}", archive_path, MAX_ARCHIVE_BYTES)
        if actual.decode("ascii") != expected:
            raise ValueError(f"SHA256 mismatch for {archive_name}")
        return extract_bridge(archive_path, output)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", help="SDK version (defaults to .auroraview-sdk-version)")
    parser.add_argument("--version-file", type=Path, default=DEFAULT_VERSION_FILE)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    path = acquire_bridge(
        version=args.version,
        version_file=args.version_file,
        output=args.output,
    )
    print(path)


if __name__ == "__main__":
    main()
