#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Validate a privately staged archive before a node-tar consumer reads it.

Read archive records independently of node-tar. Reject ambiguous framing rather
than rewriting the archive, so every consumer can read the same staged bytes.
"""

import gzip
import json
import math
import os
import posixpath
import resource
import stat
import sys
import tarfile
import time
import zlib

BLOCK = 512
MAX_ENTRIES = 100_000
MAX_PATH_BYTES = 4096
MAX_DEPTH = 64
MAX_METADATA_BYTES = 1024 * 1024
MAX_TOTAL_METADATA_BYTES = 64 * 1024 * 1024
MAX_RESERVATION_WORK = 32 * 1024 * 1024
MAX_ARCHIVE_BYTES = 64 * 1024 * 1024 * 1024
MAX_MANIFEST_BYTES = 4 * 1024 * 1024
MAX_RATIO = 1100
MAX_SECONDS = 120
PAX_FIELDS = {
    "path", "linkpath", "size", "uid", "gid", "uname", "gname", "mtime",
    "atime", "ctime", "dev", "ino", "nlink", "charset", "comment",
}
LINK_TYPES = {tarfile.SYMTYPE, tarfile.LNKTYPE}
REGULAR_TYPES = {tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.CONTTYPE}
META_TYPES = {tarfile.XHDTYPE, tarfile.XGLTYPE, tarfile.GNUTYPE_LONGNAME, tarfile.GNUTYPE_LONGLINK}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def entry_size(field):
    if field[0] == 0x80:
        value = int.from_bytes(field[1:], "big")
    else:
        digits, separator, rest = field.partition(b"\0")
        require(not separator or not rest.strip(b"\0 "), "Invalid raw archive size")
        digits = digits.strip(b" ")
        require(digits and all(48 <= digit <= 55 for digit in digits), "Invalid raw archive size")
        value = int(digits, 8)
    require(0 <= value <= MAX_ARCHIVE_BYTES, "Invalid archive entry size")
    return value


def path_limit(value):
    require(isinstance(value, str) and "\0" not in value, "Archive name contains NUL")
    require(len(value.encode("utf-8")) <= MAX_PATH_BYTES, "Archive path exceeds its byte limit")
    require(len(value.replace("\\", "/").split("/")) <= MAX_DEPTH, "Archive path exceeds its depth limit")


def entry_path(value):
    path_limit(value)
    value = value.rstrip("/")
    require(value and not value.startswith("/") and "\\" not in value, "Archive entry path is not portable")
    require(all(part not in ("", ".", "..") for part in value.split("/")), "Archive entry path is not canonical")
    return value


def pax_records(data):
    result = {}
    offset = 0
    while offset < len(data):
        space = data.find(b" ", offset, offset + 9)
        require(space > offset, "Invalid PAX record length")
        digits = data[offset:space]
        require(digits.isdigit() and digits[:1] != b"0", "Invalid PAX record length")
        end = offset + int(digits)
        require(space + 2 < end <= len(data) and data[end - 1:end] == b"\n", "Truncated PAX record")
        record = data[space + 1:end - 1]
        require(b"\n" not in record and b"\0" not in record, "Ambiguous PAX record")
        key, separator, value = record.partition(b"=")
        require(separator and key, "Invalid PAX field")
        key, value = key.decode("utf-8"), value.decode("utf-8")
        offset = end
        require(not key.startswith("GNU.sparse.") and key != "SCHILY.realsize", "Sparse archive metadata is unsupported")
        if key in ("SCHILY.dev", "SCHILY.ino", "SCHILY.nlink"):
            key = key.removeprefix("SCHILY.")
        if key not in PAX_FIELDS:
            # These attributes do not survive node-tar's Pax constructor.
            continue
        require(key not in result, "Duplicate PAX field")
        result[key] = value
        require(len(result) <= 32, "Too many PAX fields")
    return result


class Reader:
    def __init__(self, stream, compressed_size, profile):
        self.stream = stream
        self.total = 0
        ratio = 64 if profile == "worker" else MAX_RATIO
        self.maximum = min(MAX_ARCHIVE_BYTES, max(1024 * 1024, compressed_size * ratio))
        self.deadline = time.monotonic() + MAX_SECONDS

    def read(self, size):
        require(time.monotonic() < self.deadline, "Archive validation exceeded its deadline")
        data = self.stream.read(size)
        self.total += len(data)
        require(self.total <= self.maximum, "Archive exceeds its expanded byte limit")
        return data

    def exact(self, size):
        parts = []
        while size:
            data = self.read(min(size, 1024 * 1024))
            require(data, "Truncated archive body")
            parts.append(data)
            size -= len(data)
        return b"".join(parts)

    def skip(self, size):
        while size:
            data = self.read(min(size, 1024 * 1024))
            require(data, "Truncated archive body")
            size -= len(data)


def validate_link_graph(entries, manifest):
    links = {name: item.linkname for name, item in entries.items() if item.type == tarfile.SYMTYPE}
    external = {}
    reports = manifest.get("externalSymbolicLinks", [])
    require(isinstance(reports, list), "Invalid external symbolic-link report")
    for report in reports:
        require(isinstance(report, dict), "Invalid external symbolic-link report")
        name, target = report.get("entryPath"), report.get("linkpath")
        require(isinstance(name, str) and isinstance(target, str), "Invalid external symbolic-link report")
        require(name not in external and links.get(name) == target, "External symbolic-link report does not match archive")
        external[name] = target
    for name in entries:
        parent = posixpath.dirname(name)
        while parent:
            require(parent not in entries or entries[parent].type == tarfile.DIRTYPE,
                    "Archive entry is beneath a non-directory")
            parent = posixpath.dirname(parent)

    entry_path(manifest.get("archiveRoot", ""))
    for name, item in entries.items():
        if item.type != tarfile.LNKTYPE:
            continue
        visited = {name}
        target = entry_path(item.linkname)
        for _ in range(40):
            require(target in entries and target not in visited, "Hard-link target is missing or cyclic")
            visited.add(target)
            destination = entries[target]
            if destination.type in {tarfile.REGTYPE, tarfile.AREGTYPE}:
                break
            require(destination.type == tarfile.LNKTYPE, "Hard-link target is not a regular file")
            target = entry_path(destination.linkname)
        else:
            raise ValueError("Hard-link chain exceeds its hop limit")

    assets = manifest.get("assets")
    require(isinstance(assets, list) and assets, "Backup manifest has no assets")
    boundaries = {entry_path(asset["archivePath"]) for asset in assets if isinstance(asset, dict) and isinstance(asset.get("archivePath"), str)}
    require(boundaries, "Backup manifest has no archive boundaries")

    def within_assets(value):
        while value:
            if value in boundaries:
                return True
            value = value.rpartition("/")[0]
        return False

    for name, target in links.items():
        path_limit(target)
        if name in external:
            # Upstream verifies the declared external-link contract. These
            # links are never followed while the staged files are extracted.
            continue
        pending = (posixpath.dirname(name) + "/" + target).split("/")
        resolved = []
        hops = 0
        while pending:
            component, *pending = pending
            if component in ("", "."):
                continue
            if component == "..":
                require(resolved, "Symbolic-link chain escapes the archive")
                resolved.pop()
                continue
            resolved.append(component)
            candidate = "/".join(resolved)
            if candidate in links:
                hops += 1
                require(hops <= 40, "Symbolic-link chain exceeds its hop limit")
                require(candidate not in external, "Unreported symbolic link reaches an external link")
                next_target = links[candidate]
                require(not next_target.startswith("/") and "\\" not in next_target, "Symbolic-link chain is not relative")
                resolved.pop()
                pending = next_target.split("/") + pending
                require(len(pending) <= MAX_DEPTH * 41, "Symbolic-link chain exceeds its depth limit")
        require(not target.startswith("/") and "\\" not in target, "Unreported symbolic link is not relative")
        require(within_assets("/".join(resolved)), "Unreported symbolic-link chain escapes backup assets")


def validate(stream, compressed_size, profile):
    reader = Reader(stream, compressed_size, profile)
    entries = {}
    entry_count = 0
    record_count = 0
    file_bytes = 0
    local = {}
    global_headers = {}
    metadata_bytes = 0
    reservation_work = 0
    manifest = None
    null_blocks = 0
    while True:
        header = reader.read(BLOCK)
        require(len(header) == BLOCK, "Archive has no complete end marker")
        if header == bytes(BLOCK):
            null_blocks += 1
            if null_blocks == 2:
                while tail := reader.read(1024 * 1024):
                    require(not tail.strip(b"\0"), "Archive has data after its end marker")
                break
            continue
        require(null_blocks == 0, "Archive contains an incomplete end marker")
        record_count += 1
        require(record_count <= MAX_ENTRIES, "Archive exceeds its entry limit")
        # node-tar and Python must see identical string fields. In particular,
        # reject meaningful bytes after the first NUL in a fixed-width name.
        magic = header[257:265]
        require(magic in (b"ustar\x0000", b"ustar  \0", bytes(8)), "Unsupported archive header format")
        string_fields = [(0, 100), (157, 257)]
        prefix_end = 475 if header[475] == 0 else 500
        if magic == b"ustar\x0000":
            string_fields.append((345, prefix_end))
        for start, end in string_fields:
            field = header[start:end]
            first, separator, rest = field.partition(b"\0")
            require(not separator or not rest.strip(b"\0"), "Archive name has bytes after NUL")
        size = entry_size(header[124:136])
        item = tarfile.TarInfo.frombuf(header, "utf-8", "strict")
        require(item.size == size, "Archive size decoding differs")
        # Python classifies legacy trailing-slash names before PAX overrides.
        # Match node-tar by classifying the effective name below instead.
        item.type = header[156:157]
        require(item.chksum == sum(header[:148]) + 8 * 32 + sum(header[156:]), "Invalid archive checksum")
        require(abs(item.mtime) <= 8_640_000_000_000, "Archive timestamp is outside the supported range")
        # Python treats all 155 prefix bytes as a name. node-tar uses a
        # 130-byte prefix when the remaining bytes hold atime and ctime.
        item.name = header[:100].split(b"\0", 1)[0].decode("utf-8")
        raw_name = item.name
        if magic == b"ustar\x0000":
            prefix = header[345:prefix_end].split(b"\0", 1)[0].decode("utf-8")
            if prefix:
                item.name = prefix + "/" + item.name
        require(0 <= item.size <= MAX_ARCHIVE_BYTES, "Invalid archive entry size")
        if item.type in META_TYPES:
            require("size" not in local, "PAX size cannot apply to another metadata record")
            require(item.size <= MAX_METADATA_BYTES, "Archive metadata exceeds its byte limit")
            metadata_bytes += item.size
            require(metadata_bytes <= MAX_TOTAL_METADATA_BYTES, "Archive metadata exceeds its total limit")
            data = reader.exact(item.size)
            if item.type in (tarfile.XHDTYPE, tarfile.XGLTYPE):
                fields = pax_records(data)
                if item.type == tarfile.XGLTYPE:
                    require(not {"path", "linkpath", "size"}.intersection(fields), "Global PAX headers cannot change entry identity")
                    global_headers.update(fields)
                else:
                    require(not set(local).intersection(fields), "Duplicate local PAX fields")
                    local.update(fields)
            else:
                require(data.endswith(b"\0") and b"\0" not in data[:-1], "Invalid GNU long-name record")
                key = "path" if item.type == tarfile.GNUTYPE_LONGNAME else "linkpath"
                require(key not in local, "Conflicting archive name records")
                local[key] = data[:-1].decode("utf-8")
        else:
            require(item.type in REGULAR_TYPES | LINK_TYPES | {tarfile.DIRTYPE}, "Unsupported archive entry type")
            if profile in ("headers", "worker"):
                require(item.type not in LINK_TYPES, "Links are not allowed in this archive")
            fields = {**global_headers, **local}
            item.name = fields.get("path", item.name)
            item.linkname = fields.get("linkpath", item.linkname)
            if item.type in {tarfile.REGTYPE, tarfile.AREGTYPE} and fields.get("path", raw_name).endswith("/"):
                item.type = tarfile.DIRTYPE
            if profile == "worker":
                require(item.type in REGULAR_TYPES, "Worker archives must contain regular files")
            if "size" in fields:
                value = fields["size"]
                require(value.isascii() and value.isdigit() and len(value) <= 16, "Invalid PAX size")
                item.size = int(value)
            require(0 <= item.size <= MAX_ARCHIVE_BYTES, "Invalid archive entry size")
            if item.type == tarfile.DIRTYPE:
                item.size = 0
            if profile == "worker":
                file_bytes += item.size
                require(file_bytes <= 2 * 1024 * 1024 * 1024,
                        "Worker archive exceeds its expanded byte limit")
            for key in ("mtime", "atime", "ctime"):
                if key in fields:
                    value = float(fields[key])
                    require(math.isfinite(value) and abs(value) <= 8_640_000_000_000, "Invalid PAX timestamp")
            reservation_name = item.name
            if profile != "backup":
                path_limit(item.name)
                require(not item.name.startswith("/") and "\\" not in item.name,
                        "Archive entry path is not portable")
                require(".." not in item.name.split("/"), "Archive entry contains traversal")
                item.name = posixpath.normpath(item.name)
            name = "." if profile != "backup" and item.name == "." and item.type == tarfile.DIRTYPE else entry_path(item.name)
            path_limit(item.linkname)
            # tar 7 retains ancestor strings during extraction. Bound their
            # cumulative size, rather than only the number of path segments.
            for value in (reservation_name, item.linkname):
                components = value.replace("\\", "/").split("/")
                reservation_work += sum(len("/".join(components[:index]).encode("utf-8"))
                                        for index in range(1, len(components) + 1))
            require(reservation_work <= MAX_RESERVATION_WORK, "Archive exceeds its path-reservation budget")
            require(item.type in LINK_TYPES or not item.linkname, "Non-link entry has link metadata")
            require(item.type in REGULAR_TYPES or item.size == 0, "Non-file entry has a body")
            if name in entries:
                require(profile in ("package", "headers")
                        and item.type == entries[name].type
                        and item.type in REGULAR_TYPES | {tarfile.DIRTYPE},
                        "Archive contains conflicting duplicate entry paths")
            entry_count += 1
            metadata_bytes += len(name.encode("utf-8")) + len(item.linkname.encode("utf-8"))
            require(metadata_bytes <= MAX_TOTAL_METADATA_BYTES, "Archive paths exceed their total byte limit")
            entries[name] = item
            if profile == "backup" and len(name.split("/")) == 2 and name.endswith("/manifest.json"):
                require(manifest is None and item.type in REGULAR_TYPES, "Invalid backup manifest entry")
                require(item.size <= MAX_MANIFEST_BYTES, "Backup manifest exceeds its byte limit")
                manifest = json.loads(reader.exact(item.size))
                require(isinstance(manifest, dict), "Invalid backup manifest")
            else:
                reader.skip(item.size)
            local = {}
        padding = (-item.size) % BLOCK
        require(not reader.exact(padding).strip(b"\0"), "Archive padding is not zero")
    require(not local, "Archive has unused metadata")
    require(entries, "Archive is empty")
    if profile == "backup":
        require(manifest is not None, "Archive has no backup manifest")
        validate_link_graph(entries, manifest)
    return {"entryCount": entry_count, "expandedBytes": reader.total, "metadataBytes": metadata_bytes}


def main():
    def bounded_limit(kind, maximum):
        existing = resource.getrlimit(kind)
        maximum = min([maximum] + [value for value in existing if value != resource.RLIM_INFINITY])
        resource.setrlimit(kind, (maximum, maximum))

    if sys.platform.startswith("linux"):
        bounded_limit(resource.RLIMIT_AS, 512 * 1024 * 1024)
    bounded_limit(resource.RLIMIT_CPU, MAX_SECONDS)
    require(len(sys.argv) in (2, 3), "Expected a staged archive path and optional profile")
    profile = sys.argv[2] if len(sys.argv) == 3 else "backup"
    require(profile in ("backup", "package", "headers", "worker"), "Unknown archive profile")
    descriptor = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "rb") as raw:
        info = os.fstat(raw.fileno())
        maximum = 512 * 1024 * 1024 if profile == "worker" else MAX_ARCHIVE_BYTES
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= maximum, "Invalid staged archive")
        prefix = raw.read(4)
        raw.seek(0)
        require(prefix != b"\x28\xb5\x2f\xfd", "Managed archive must use tar or gzip compression")
        if prefix[:2] == b"\x1f\x8b":
            with gzip.GzipFile(fileobj=raw, mode="rb") as stream:
                result = validate(stream, info.st_size, profile)
        else:
            result = validate(raw, info.st_size, profile)
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (gzip.BadGzipFile, EOFError, zlib.error):
        print("Managed archive rejected: gzip decoding failed", file=sys.stderr)
        sys.exit(2)
    except (ValueError, OSError, UnicodeError, tarfile.TarError) as error:
        print(f"Managed archive rejected: {error}", file=sys.stderr)
        sys.exit(1)
