#!/usr/bin/env python3
"""Package and strictly verify youtube-danmaku/dist/youtube-danmaku.zip."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import posixpath
import re
import sys
import zipfile
from html.parser import HTMLParser
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
EXT_DIR = ROOT_DIR / "extension"
DIST_DIR = ROOT_DIR / "dist"
ZIP_PATH = DIST_DIR / "youtube-danmaku.zip"

FIXED_ZIP_DATETIME = (2026, 1, 1, 0, 0, 0)
ALLOWED_PERMISSIONS = {"storage"}
VERSION_RE = re.compile(r"^\d+(?:\.\d+){0,3}$")
ALLOWED_MATCH_PREFIXES = (
    "https://www.youtube.com/",
    "https://youtube.com/",
)
FORBIDDEN_JS_PATTERNS = (
    re.compile(r"\binnerHTML\b"),
    re.compile(r"\bouterHTML\b"),
    re.compile(r"\binsertAdjacentHTML\b"),
    re.compile(r"\bdocument\.write\s*\("),
    re.compile(r"\beval\s*\("),
    re.compile(r"\bnew\s+Function\b"),
    re.compile(r"\bfetch\s*\("),
    re.compile(r"\bXMLHttpRequest\b"),
    re.compile(r"\bWebSocket\b"),
)


class LocalAssetParser(HTMLParser):
    """Collects local stylesheet and script references from popup HTML."""

    def __init__(self) -> None:
        super().__init__()
        self.refs: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = dict(attrs)
        if tag == "script" and attr_map.get("src"):
            self.refs.append(attr_map["src"])
        elif tag == "link" and attr_map.get("href"):
            self.refs.append(attr_map["href"])


def normalize_rel_posix(path_str: str) -> str:
    if "\\" in path_str:
        raise AssertionError(f"Unsafe backslash in path: {path_str!r}")
    if path_str.startswith("/"):
        raise AssertionError(f"Absolute path not allowed: {path_str!r}")
    norm = posixpath.normpath(path_str)
    if norm in ("", ".") or norm.startswith("../") or norm == "..":
        raise AssertionError(f"Path traversal not allowed: {path_str!r}")
    return norm


def collect_expected_runtime_files(ext_dir: Path, manifest: dict) -> set[str]:
    expected: set[str] = {"manifest.json"}

    for cs in manifest.get("content_scripts", []):
        for key in ("js", "css"):
            for item in cs.get(key, []):
                expected.add(normalize_rel_posix(item))

    action = manifest.get("action") or {}
    popup_rel = action.get("default_popup")
    if popup_rel:
        popup_norm = normalize_rel_posix(popup_rel)
        expected.add(popup_norm)
        popup_path = ext_dir / popup_norm
        if not popup_path.is_file():
            raise AssertionError(f"Referenced popup file missing on disk: {popup_norm}")
        parser = LocalAssetParser()
        parser.feed(popup_path.read_text(encoding="utf-8"))
        popup_dir = posixpath.dirname(popup_norm)
        for ref in parser.refs:
            lower = ref.strip().lower()
            if lower.startswith(("http://", "https://", "//", "data:", "javascript:")):
                raise AssertionError(f"Remote or unsafe asset reference in {popup_norm}: {ref!r}")
            joined = posixpath.normpath(posixpath.join(popup_dir, ref))
            expected.add(normalize_rel_posix(joined))

    icons = manifest.get("icons") or {}
    for icon_path in icons.values():
        expected.add(normalize_rel_posix(icon_path))

    background = manifest.get("background") or {}
    if "service_worker" in background:
        expected.add(normalize_rel_posix(background["service_worker"]))

    return expected


def build_deterministic_zip_bytes(ext_dir: Path, runtime_files: set[str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel in sorted(runtime_files):
            src_path = ext_dir / rel
            if not src_path.is_file():
                raise AssertionError(f"Runtime file missing on disk: {rel}")
            data = src_path.read_bytes()
            info = zipfile.ZipInfo(filename=rel, date_time=FIXED_ZIP_DATETIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            zf.writestr(info, data)
    return buf.getvalue()


def ensure_packaged_zip(ext_dir: Path, zip_path: Path) -> bool:
    manifest_path = ext_dir / "manifest.json"
    if not manifest_path.is_file():
        raise AssertionError(f"manifest.json not found at {manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    runtime_files = collect_expected_runtime_files(ext_dir, manifest)
    zip_bytes = build_deterministic_zip_bytes(ext_dir, runtime_files)

    zip_path.parent.mkdir(parents=True, exist_ok=True)
    if zip_path.is_file() and zip_path.read_bytes() == zip_bytes:
        return False
    zip_path.write_bytes(zip_bytes)
    return True


def verify_manifest(manifest: dict) -> None:
    if manifest.get("manifest_version") != 3:
        raise AssertionError(f"Expected manifest_version 3, got {manifest.get('manifest_version')!r}")

    name = manifest.get("name")
    if not isinstance(name, str) or not name.strip():
        raise AssertionError("Manifest name must be a non-empty string")

    version = manifest.get("version")
    if not isinstance(version, str) or not VERSION_RE.match(version):
        raise AssertionError(f"Manifest version is invalid: {version!r}")

    permissions = set(manifest.get("permissions", []))
    unexpected_perms = permissions - ALLOWED_PERMISSIONS
    if unexpected_perms:
        raise AssertionError(f"Unexpected permissions in manifest: {sorted(unexpected_perms)}")

    if manifest.get("host_permissions"):
        raise AssertionError(f"host_permissions should not be set: {manifest.get('host_permissions')!r}")
    if manifest.get("optional_host_permissions"):
        raise AssertionError("optional_host_permissions should not be set")
    if manifest.get("externally_connectable"):
        raise AssertionError("externally_connectable should not be set")

    content_scripts = manifest.get("content_scripts")
    if not isinstance(content_scripts, list) or len(content_scripts) == 0:
        raise AssertionError("Manifest must define YouTube-scoped content_scripts")

    has_live_chat_frame = False
    has_live_chat_replay_frame = False

    for idx, cs in enumerate(content_scripts):
        matches = cs.get("matches", [])
        if not matches:
            raise AssertionError(f"content_scripts[{idx}] has empty matches")
        for pattern in matches:
            if not isinstance(pattern, str) or not pattern.startswith(ALLOWED_MATCH_PREFIXES):
                raise AssertionError(f"Unscoped match pattern in content_scripts[{idx}]: {pattern!r}")
            if "<all_urls>" in pattern:
                raise AssertionError("Broad <all_urls> match pattern is forbidden")
            if cs.get("all_frames") is True:
                if "live_chat_replay" in pattern:
                    has_live_chat_replay_frame = True
                elif "live_chat" in pattern:
                    has_live_chat_frame = True

    if not has_live_chat_frame:
        raise AssertionError("Manifest must include all_frames: true content script for live_chat*")
    if not has_live_chat_replay_frame:
        raise AssertionError("Manifest must include all_frames: true content script for live_chat_replay*")

    action = manifest.get("action") or {}
    if not action.get("default_popup"):
        raise AssertionError("Manifest action.default_popup must be defined")


def verify_zip_package(ext_dir: Path, zip_path: Path) -> dict:
    if not zip_path.is_file():
        raise AssertionError(f"ZIP file does not exist: {zip_path}")
    size_bytes = zip_path.stat().st_size
    if size_bytes <= 0:
        raise AssertionError("ZIP file is empty")
    if not zipfile.is_zipfile(zip_path):
        raise AssertionError(f"File is not a valid ZIP archive: {zip_path}")

    with zipfile.ZipFile(zip_path, "r") as zf:
        bad_member = zf.testzip()
        if bad_member is not None:
            raise AssertionError(f"CRC check failed for ZIP entry: {bad_member}")

        infos = zf.infolist()
        if not infos:
            raise AssertionError("ZIP archive contains no entries")

        seen_names: set[str] = set()
        for info in infos:
            entry = info.filename
            if entry in seen_names:
                raise AssertionError(f"Duplicate entry in ZIP: {entry}")
            seen_names.add(entry)

            if entry.endswith("/"):
                raise AssertionError(f"Unexpected directory entry in ZIP: {entry}")

            normalized = normalize_rel_posix(entry)
            if normalized != entry:
                raise AssertionError(f"Non-normalized path in ZIP: {entry!r} vs {normalized!r}")

            parts = entry.split("/")
            for part in parts:
                if part.startswith(".") or part == "__MACOSX":
                    raise AssertionError(f"Hidden or OS metadata file in ZIP: {entry}")

            # Reject symlinks stored in zip
            unix_mode = (info.external_attr >> 16) & 0o170000
            if unix_mode == 0o120000:
                raise AssertionError(f"Symlink entry forbidden in ZIP: {entry}")

        if "manifest.json" not in seen_names:
            raise AssertionError("manifest.json must be located at the root of the ZIP archive")

        manifest_bytes = zf.read("manifest.json")
        manifest = json.loads(manifest_bytes.decode("utf-8"))
        verify_manifest(manifest)

        expected_files = collect_expected_runtime_files(ext_dir, manifest)

        missing = expected_files - seen_names
        if missing:
            raise AssertionError(f"Missing runtime files in ZIP: {sorted(missing)}")

        extraneous = seen_names - expected_files
        if extraneous:
            raise AssertionError(f"Extraneous or non-runtime files found in ZIP: {sorted(extraneous)}")

        # Exact byte-for-byte equality and static safety checks
        for rel in sorted(expected_files):
            disk_path = ext_dir / rel
            if not disk_path.is_file():
                raise AssertionError(f"Runtime file missing on disk: {disk_path}")
            zip_data = zf.read(rel)
            disk_data = disk_path.read_bytes()
            if zip_data != disk_data:
                raise AssertionError(f"Byte mismatch between ZIP entry and disk file: {rel}")

            if rel.endswith(".js"):
                text = zip_data.decode("utf-8")
                for pattern in FORBIDDEN_JS_PATTERNS:
                    if rel == "src/shared/vod-comments.js" and pattern.pattern == r"\bfetch\s*\(":
                        # VOD uses the explicitly allowlisted same-origin watch/next endpoints only.
                        if text.count("win.fetch(") != 1 or "redirect:'error'" not in text or "credentials:'same-origin'" not in text:
                            raise AssertionError("Unexpected VOD network call configuration")
                        continue
                    if pattern.search(text):
                        raise AssertionError(f"Forbidden pattern {pattern.pattern} in runtime JS: {rel}")

        # Verify no extra files exist inside extension/ directory that weren't accounted for
        disk_ext_files = {
            p.relative_to(ext_dir).as_posix()
            for p in ext_dir.rglob("*")
            if p.is_file() and not any(part.startswith(".") for part in p.relative_to(ext_dir).parts)
        }
        unreferenced_ext_files = disk_ext_files - expected_files
        if unreferenced_ext_files:
            raise AssertionError(
                f"Unreferenced files in extension/ directory: {sorted(unreferenced_ext_files)}"
            )

    sha256 = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    return {
        "zip_path": str(zip_path.relative_to(ROOT_DIR.parent)),
        "version": manifest["version"],
        "entry_count": len(expected_files),
        "entries": sorted(expected_files),
        "size_bytes": size_bytes,
        "sha256": sha256,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Package and verify youtube-danmaku MV3 ZIP")
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Verify existing ZIP without writing or updating it",
    )
    args = parser.parse_args(argv)

    updated = False
    if not args.verify_only:
        updated = ensure_packaged_zip(EXT_DIR, ZIP_PATH)

    summary = verify_zip_package(EXT_DIR, ZIP_PATH)
    summary["rebuilt"] = updated
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except AssertionError as exc:
        print(f"VERIFICATION FAILED: {exc}", file=sys.stderr)
        raise SystemExit(1)
