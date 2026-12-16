# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Read a gzip backup once and emit only unambiguous, independently framed tar entries."""

import gzip
import os
import re
import resource
import stat
import sys
import tarfile

BLOCK = 512
MAX_ENTRIES = 100_000
MAX_METADATA = 64 * 1024
MAX_PATH = 4095
RESERVE = 256 * 1024**2


class AdmissionError(ValueError):
    """A validation failure with a fixed, user-safe diagnostic."""


def require(condition, message):
    if not condition:
        raise AdmissionError(message)


def field(raw):
    value, _, padding = raw.partition(b"\0")
    require(not padding.strip(b"\0"), "invalid header string padding")
    return value.decode("utf-8")


def safe_path(value, *, target=False):
    require(0 < len(value.encode()) <= MAX_PATH and len(value.split("/")) <= 256,
            "archive path exceeds limit")
    require(not any(ord(c) < 32 or ord(c) == 127 for c in value), "invalid archive path")
    if not target:
        require(not any(p in ("", ".", "..") for p in value.split("/"))
                and "\\" not in value, "invalid archive entry name")
    return value


def pax_fields(data):
    result = {}
    while data:
        space = data.find(b" ", 1, 9)
        require(space > 0 and data[:space].isdigit(), "invalid PAX record length")
        length = int(data[:space])
        require(space + 2 < length <= len(data) and data[length - 1] == 10,
                "invalid PAX record boundary")
        record = data[space + 1:length - 1]
        key, equal, value = record.partition(b"=")
        require(equal and key and key not in result and b"\n" not in record
                and b"\0" not in record, "ambiguous PAX record")
        result[key] = value.decode("utf-8")
        data = data[length:]
    return result


class LimitedReader:
    def __init__(self, stream, limit, label):
        self.stream = stream
        self.remaining = limit
        self.label = label

    def read(self, size):
        data = self.stream.read(min(size, self.remaining + 1))
        self.remaining -= len(data)
        require(self.remaining >= 0, self.label)
        return data


def canonicalize(source, output):
    budget = os.statvfs(os.path.dirname(output))
    available = (budget.f_bavail * budget.f_frsize - RESERVE) // 2
    source_stat = os.fstat(source.fileno())
    require(stat.S_ISREG(source_stat.st_mode) and 0 < source_stat.st_size <= available,
            "invalid or oversized backup file")
    # The published OpenClaw reader also limits decompression to 1100:1.
    limit = min(available, 1100 * source_stat.st_size)
    bounded_source = LimitedReader(source, source_stat.st_size, "backup changed size while reading")
    with gzip.GzipFile(fileobj=bounded_source, filename="", mode="rb") as compressed, tarfile.open(output, "x:gz") as archive:
        reader = LimitedReader(compressed, limit, "expanded archive exceeds available space")
        metadata_bytes = 0
        pending = {}
        for _ in range(MAX_ENTRIES):
            header = reader.read(BLOCK)
            require(len(header) == BLOCK, "truncated backup archive")
            if not any(header):
                require(not pending and reader.read(BLOCK) == bytes(BLOCK), "invalid tar end")
                while tail := reader.read(64 * 1024):
                    require(not any(tail), "unexpected data after tar end")
                return
            size_field = header[124:136]
            if size_field[0] != 128:
                require(re.fullmatch(rb" *[0-7]+[ \0]*", size_field), "invalid tar size")
            member = tarfile.TarInfo.frombuf(header, "utf-8", "strict")
            require(header[257:263] in (b"ustar\0", b"ustar "), "unsupported tar header")
            field(header[:100])
            field(header[157:257])
            if header[257:263] == b"ustar\0":
                # node-tar can use the end of its prefix for atime and ctime.
                width = 155 if header[475] else 130
                prefix = field(header[345:345 + width])
                name = field(header[:100])
                member.name = prefix + "/" + name if prefix else name
            require(0 <= member.size <= limit, "invalid member size")
            if member.type in (b"x", b"g", b"L", b"K"):
                require(member.size <= MAX_METADATA, "oversized extended header")
                data = reader.read(member.size)
                require(len(data) == member.size, "truncated extended header")
                if member.type in (b"x", b"g"):
                    attrs = pax_fields(data)
                    require(member.type != b"g" or not (attrs.keys() & {b"path", b"linkpath", b"size"}),
                            "global header changes member identity")
                    require(not any(b"sparse" in k.lower() or k == b"hdrcharset" for k in attrs),
                            "unsupported extended header")
                    attrs = {k: v for k, v in attrs.items() if k in (b"path", b"linkpath", b"size", b"mtime")}
                else:
                    attrs = {b"path" if member.type == b"L" else b"linkpath": field(data)}
                require(not pending.keys() & attrs.keys(), "duplicate extended header")
                if member.type != b"g":
                    pending.update(attrs)
            else:
                require(member.type in (b"0", b"\0", b"5", b"1", b"2"), "unsupported tar member")
                if b"size" in pending:
                    size = pending[b"size"]
                    require(re.fullmatch(r"[0-9]{1,16}", size), "invalid extended member size")
                    value = int(size)
                    # POSIX writers use a zero placeholder when an octal size will not fit.
                    require(value <= limit and (value == member.size or
                            (member.size == 0 and value >= 8**11)), "conflicting member size")
                    member.size = value
                name = pending.get(b"path", member.name)
                member.name = safe_path(name.rstrip("/") if member.isdir() else name)
                member.linkname = pending.get(b"linkpath", member.linkname)
                if member.issym() or member.islnk():
                    safe_path(member.linkname, target=True)
                else:
                    require(not member.linkname and b"linkpath" not in pending, "link metadata on non-link")
                require(member.isfile() or not member.size, "unexpected link or directory data")
                if b"mtime" in pending:
                    raw = pending[b"mtime"]
                    require(re.fullmatch(r"-?[0-9]{1,12}(\.[0-9]{1,9})?", raw), "invalid member time")
                    member.pax_headers["mtime"] = raw
                # The downstream extractor does not restore archive ownership.
                member.uname = member.gname = ""
                member.uid = member.gid = 0
                metadata_bytes += len(member.name.encode()) + len(member.linkname.encode())
                require(metadata_bytes <= 24 * 1024**2, "archive exceeds name table budget")
                archive.addfile(member, reader if member.isfile() else None)
                pending.clear()
            pad = -member.size % BLOCK
            require(reader.read(pad) == bytes(pad), "invalid tar padding")
        raise ValueError("archive exceeds record count limit")


if __name__ == "__main__":
    try:
        if sys.platform == "linux":
            # Bound additional address space after interpreter and loader reservations.
            with open("/proc/self/statm", encoding="ascii") as status:
                mapped = int(status.read().split()[0]) * os.sysconf("SC_PAGE_SIZE")
            soft, hard = resource.getrlimit(resource.RLIMIT_AS)
            limit = min(value for value in (mapped + 256 * 1024**2, soft, hard)
                        if value != resource.RLIM_INFINITY)
            resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as src:
            canonicalize(src, sys.argv[2])
    except AdmissionError as error:
        sys.exit("Backup admission failed: " + str(error))
    except Exception as error:
        sys.exit("Backup admission failed: " + type(error).__name__)
