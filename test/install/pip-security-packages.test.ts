// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const builder = path.resolve(
  import.meta.dirname,
  "../../scripts/security/build-pip-security-packages.py",
);
const harness = String.raw`
import hashlib, importlib.util, os, pathlib, stat, sys, tempfile, zipfile
from unittest.mock import patch
spec = importlib.util.spec_from_file_location("pip_builder", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
mode = sys.argv[2]
os.umask(0o077)
with tempfile.TemporaryDirectory() as temporary:
    root = pathlib.Path(temporary)
    wheel = root / module.WHEEL
    with zipfile.ZipFile(wheel, "w") as archive:
        archive.writestr("pip/__init__.py", "__version__ = '26.2.2'\n")
        archive.writestr(f"{module.DIST_INFO}/METADATA", "Name: pip\nVersion: 26.2.2\n")
        archive.writestr(f"{module.DIST_INFO}/licenses/LICENSE.txt", "MIT license fixture\n")
        archive.writestr("pip/_vendor/example/LICENSE", "vendored license fixture\n")
        executable = zipfile.ZipInfo("pip/executable.py")
        executable.create_system = 3
        executable.external_attr = 0o100755 << 16
        archive.writestr(executable, "print('pip executable fixture')\n")
        if mode == "traversal":
            archive.writestr("../escaped", "unsafe")
        if mode == "symlink":
            info = zipfile.ZipInfo("pip/link")
            info.create_system = 3
            info.external_attr = 0o120777 << 16
            archive.writestr(info, "/tmp/escaped")
    output = root / "out"
    if mode != "tampered":
        module.SHA256 = hashlib.sha256(wheel.read_bytes()).hexdigest()
    calls = []
    def build(arguments, check):
        assert check
        package = pathlib.Path(arguments[-2])
        name = package.name
        assert stat.S_IMODE(package.stat().st_mode) == 0o755
        for entry in package.rglob("*"):
            if entry.is_dir():
                assert stat.S_IMODE(entry.stat().st_mode) == 0o755, entry
            else:
                assert stat.S_IMODE(entry.stat().st_mode) in {0o644, 0o755}, entry
        control = (package / "DEBIAN/control").read_text()
        assert f"Package: {name}\n" in control
        assert "Version: 26.2.2+nemoclaw1\n" in control
        assert "Architecture: all\n" in control
        assert (package / "DEBIAN/md5sums").read_text()
        assert (package / "usr/share/doc" / name / "copyright").read_text() == "MIT license fixture\n"
        if name == "python3-pip":
            assert "python3:any" in control
            assert (package / "usr/bin/pip3").stat().st_mode & 0o111
            assert stat.S_IMODE((package / "usr/lib/python3/dist-packages/pip/executable.py").stat().st_mode) == 0o755
            assert stat.S_IMODE((package / "usr/lib/python3/dist-packages/pip/__init__.py").stat().st_mode) == 0o644
            assert (package / "usr/lib/python3/dist-packages/pip/_vendor/example/LICENSE").is_file()
        else:
            assert (package / "usr/share/python-wheels" / module.WHEEL).read_bytes() == wheel.read_bytes()
        calls.append(name)
        pathlib.Path(arguments[-1]).write_text("built")
    if mode == "existing":
        output.mkdir()
        (output / "python3-pip.deb").symlink_to(root / "absent")
    with patch.object(module.subprocess, "run", side_effect=build):
        if mode == "valid":
            module.build_packages(wheel, output)
            assert calls == ["python3-pip", "python3-pip-whl"]
        else:
            try:
                module.build_packages(wheel, output)
            except ValueError as error:
                expected = {"tampered": "SHA-256 mismatch", "traversal": "Unsafe pip wheel member", "symlink": "Unsafe pip wheel member", "existing": "Refusing to replace"}[mode]
                assert expected in str(error), str(error)
            else:
                raise AssertionError("unsafe input accepted")
            assert calls == []
            assert not (root / "escaped").exists()
            if mode == "tampered":
                assert not output.exists()
`;

describe("pip security packages", () => {
  it.each([
    ["valid", "packages pip and its seed with accessible modes under a restrictive umask"],
    ["tampered", "rejects a tampered wheel before creating payloads"],
    ["traversal", "rejects wheel paths outside the package"],
    ["symlink", "rejects wheel symlinks before building packages"],
    ["existing", "preserves an existing output symlink"],
  ])("%s: %s", (mode) => {
    const result = spawnSync("python3", ["-c", harness, builder, mode], {
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});
