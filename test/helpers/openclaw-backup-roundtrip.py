# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Check ordinary backup verification and restore with the packaged CLI."""

import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile


def check_archive(node, distribution, home):
    cli = [node, str(distribution.parent / "openclaw.mjs"), "backup"]
    env = {"HOME": str(home), "PATH": os.environ["PATH"], "TMPDIR": str(home),
           "OPENCLAW_STATE_DIR": str(home / "state"), "NODE_DISABLE_COMPILE_CACHE": "1"}
    archive = home / "sample.tar.gz"
    root = "snapshot"
    asset = root + "/payload/config"
    filename = "saved-settings-" + "a" * 110 + ".json"
    manifest = {"schemaVersion": 1, "archiveRoot": root, "createdAt": "2026-01-01T00:00:00Z",
                "platform": "linux", "assets": [{"kind": "config", "sourcePath": "/config",
                                                 "archivePath": asset + "/"}]}
    payload = b'{"enabled":true}'
    with tarfile.open(archive, "w:gz") as output:
        for name, data in [(root + "/manifest.json", json.dumps(manifest).encode()),
                           (asset + "/" + filename, payload)]:
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            output.addfile(entry, io.BytesIO(data))
        alias = tarfile.TarInfo(asset + "/settings.json")
        alias.type, alias.linkname = tarfile.SYMTYPE, filename
        output.addfile(alias)

    subprocess.run([*cli, "verify", archive], cwd=home, env=env, check=True, timeout=60)
    target = home / "restored"
    subprocess.run([*cli, "restore", archive, "--target", target],
                   cwd=home, env=env, check=True, timeout=60)
    assert (target / asset / filename).read_bytes() == payload
    assert (target / asset / "settings.json").resolve(strict=True) == target / asset / filename
    invalid = home / "invalid.tar.gz"
    invalid.write_bytes(b"not a gzip file")
    rejected = subprocess.run([*cli, "verify", invalid], cwd=home, env=env, timeout=60)
    assert rejected.returncode > 0, "Expected a validation error for an unreadable backup"
    retry = home / "retry"
    rejected = subprocess.run([*cli, "restore", invalid, "--target", retry],
                              cwd=home, env=env, timeout=60)
    assert rejected.returncode > 0 and not retry.exists()
    retry.mkdir()
    with tarfile.open(invalid, "w:gz") as output:
        entry = tarfile.TarInfo(root + "/manifest.json")
        entry.size = 2
        output.addfile(entry, io.BytesIO(b"{}"))
    rejected = subprocess.run([*cli, "restore", invalid, "--target", retry],
                              cwd=home, env=env, timeout=60)
    assert rejected.returncode > 0 and list(retry.iterdir()) == []
    subprocess.run([*cli, "restore", archive, "--target", retry],
                   cwd=home, env=env, check=True, timeout=60)
    assert (retry / asset / filename).read_bytes() == payload

    state = Path(env["OPENCLAW_STATE_DIR"])
    state.mkdir(exist_ok=True)
    data = state / "settings.txt"
    data.write_text("backed up")
    alias = state / "aliases" / "settings"
    alias.parent.mkdir()
    alias.symlink_to(data)
    created = home / "created.tar.gz"
    subprocess.run([*cli, "create", "--no-include-workspace", "--verify", "--output", created],
                   cwd=home, env=env, check=True, timeout=90)
    data.write_text("live")
    restored = home / "created-restore"
    subprocess.run([*cli, "restore", created, "--target", restored],
                   cwd=home, env=env, check=True, timeout=60)
    restored_alias, = restored.rglob("aliases/settings")
    assert restored_alias.is_symlink()
    assert restored_alias.resolve(strict=True) == restored_alias.parent.parent / data.name
    assert restored_alias.read_text() == "backed up"


if __name__ == "__main__":
    node, dist = sys.argv[1:]
    distribution = Path(dist)
    repo = Path(__file__).resolve().parents[2]
    for recipe in ("Dockerfile.base", "Dockerfile"):
        dockerfile = (repo / recipe).read_text()
        installer, = re.findall(
            r"python3 -I /[^ ]+/(openclaw-backup/patch\.py) /usr/local/lib/node_modules/openclaw/dist",
            dockerfile,
        )
        command = [sys.executable, "-I", repo / "scripts/lib" / installer, distribution, node]
        subprocess.run(command, check=True, timeout=60)
        if recipe == "Dockerfile.base":
            subprocess.run([node, distribution.parent / "scripts/postinstall-bundled-plugins.mjs"],
                           check=True, timeout=120, cwd=distribution.parent)
    with tempfile.TemporaryDirectory(prefix="openclaw-backup-test-") as directory:
        check_archive(node, distribution, Path(directory).resolve())
