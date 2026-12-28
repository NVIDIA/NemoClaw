# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Retain upstream npm archives from Bun's build locks without running package scripts."""

import base64
import hashlib
import json
import re
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def _matches_target(constraint, targets):
    if not constraint:
        return True
    values = [constraint] if isinstance(constraint, str) else list(constraint)
    negated = {item[1:] for item in values if item.startswith("!")}
    allowed = {item for item in values if not item.startswith("!")}
    return any(target not in negated and (not allowed or target in allowed) for target in targets)


def locked_archives(locks):
    archives = {}
    for lock in locks:
        for spec, *fields in lock["packages"].values():
            if "@workspace:" in spec:
                continue
            name, version = spec.rsplit("@", 1)
            if not re.fullmatch(r"(?:@[\w-][\w.-]*/)?[\w-][\w.-]*", name) or not re.fullmatch(
                r"[\w.+-]+", version
            ):
                raise ValueError(f"unexpected npm identity {spec}")
            registry, metadata, integrity = fields
            if registry or not integrity.startswith("sha512-"):
                raise ValueError(f"unexpected npm registry or integrity for {spec}")
            if not _matches_target(metadata.get("os"), {"linux"}):
                continue
            if not _matches_target(metadata.get("cpu"), {"x64", "arm64"}):
                continue
            digest = base64.b64decode(integrity.removeprefix("sha512-"), validate=True)
            filename = f"{name.split('/')[-1]}-{version}.tgz"
            url = f"https://registry.npmjs.org/{name}/-/{filename}"
            if archives.setdefault(url, digest) != digest:
                raise ValueError(f"conflicting integrity for {spec}")
    return archives


def main():
    directory = Path(sys.argv[1])

    def retain(item):
        url, expected = item
        path = directory / url.removeprefix("https://registry.npmjs.org/")
        with urllib.request.urlopen(url, timeout=90) as response:
            data = response.read()
        if hashlib.sha512(data).digest() != expected:
            raise ValueError(f"npm integrity mismatch for {url}")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(retain, locked_archives(json.load(sys.stdin)).items()))


if __name__ == "__main__":
    main()
