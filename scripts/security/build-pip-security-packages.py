#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Replace Debian's pip module and ensurepip seed with one verified upstream wheel."""

import hashlib
from pathlib import Path, PurePosixPath
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile

VERSION = "26.2.2"
SHA256 = "fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70"
WHEEL = f"pip-{VERSION}-py3-none-any.whl"
PACKAGE_VERSION = f"{VERSION}+nemoclaw1"
DIST_INFO = f"pip-{VERSION}.dist-info"


def unpack_wheel(wheel, destination):
    with zipfile.ZipFile(wheel) as archive:
        seen = set()
        for member in archive.infolist():
            path = PurePosixPath(member.filename)
            if (path.is_absolute() or ".." in path.parts or not path.parts
                    or path.parts[0] not in {"pip", DIST_INFO}
                    or member.filename in seen
                    or stat.S_ISLNK(member.external_attr >> 16)):
                raise ValueError(f"Unsafe pip wheel member: {member.filename}")
            seen.add(member.filename)
            target = destination.joinpath(*path.parts)
            if member.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.read(member))
                target.chmod(0o755 if (member.external_attr >> 16) & 0o111 else 0o644)
        metadata = (destination / DIST_INFO / "METADATA").read_text()
        if "Name: pip\n" not in metadata or f"Version: {VERSION}\n" not in metadata:
            raise ValueError("Unexpected pip wheel metadata")


def build_packages(wheel, output):
    # Verify before creating package payloads or invoking dpkg-deb.
    if wheel.name != WHEEL or hashlib.sha256(wheel.read_bytes()).hexdigest() != SHA256:
        raise ValueError("pip wheel identity or SHA-256 mismatch")
    output.mkdir(parents=True, exist_ok=True)
    for name in ("python3-pip", "python3-pip-whl"):
        if (output / f"{name}.deb").exists() or (output / f"{name}.deb").is_symlink():
            raise ValueError(f"Refusing to replace {name}.deb")
    with tempfile.TemporaryDirectory(prefix="nemoclaw-pip-security-") as temporary:
        for name in ("python3-pip", "python3-pip-whl"):
            root = Path(temporary) / name
            control = root / "DEBIAN"
            control.mkdir(parents=True)
            depends = ", python3:any (>= 3.9~)" if name == "python3-pip" else ""
            (control / "control").write_text(
                f"Package: {name}\nVersion: {PACKAGE_VERSION}\nArchitecture: all\n"
                "Maintainer: NVIDIA NemoClaw Maintainers\nSection: python\nPriority: optional\n"
                f"Depends: ca-certificates{depends}\n"
                "Description: Security-fixed pip for the NemoClaw Hermes sandbox\n"
            )
            if name == "python3-pip":
                packages = root / "usr/lib/python3/dist-packages"
                unpack_wheel(wheel, packages)
                binaries = root / "usr/bin"
                binaries.mkdir(parents=True)
                for command in ("pip", "pip3"):
                    entry = binaries / command
                    entry.write_text(
                        "#!/usr/bin/python3\nfrom pip._internal.cli.main import main\n"
                        "raise SystemExit(main())\n"
                    )
                    entry.chmod(0o755)
                license_file = packages / DIST_INFO / "licenses/LICENSE.txt"
            else:
                wheels = root / "usr/share/python-wheels"
                wheels.mkdir(parents=True)
                shutil.copyfile(wheel, wheels / WHEEL)
                license_file = Path(temporary) / "python3-pip" / "usr/lib/python3/dist-packages" / DIST_INFO / "licenses/LICENSE.txt"
            documentation = root / "usr/share/doc" / name
            documentation.mkdir(parents=True)
            shutil.copyfile(license_file, documentation / "copyright")
            (documentation / "source").write_text(
                f"Upstream wheel: {WHEEL}\nSHA-256: {SHA256}\n"
                "The wheel retains upstream metadata and vendored dependency licenses.\n"
            )
            files = sorted(path for path in root.rglob("*") if path.is_file() and control not in path.parents)
            (control / "md5sums").write_text("".join(
                f"{hashlib.md5(path.read_bytes(), usedforsecurity=False).hexdigest()}  {path.relative_to(root)}\n"
                for path in files
            ))
            # Package payloads must remain readable by sandbox users with any build umask.
            root.chmod(0o755)
            for entry in root.rglob("*"):
                entry.chmod(0o755 if entry.is_dir() or entry.stat().st_mode & 0o111 else 0o644)
            subprocess.run([
                "dpkg-deb", "--build", "--root-owner-group", str(root), str(output / f"{name}.deb")
            ], check=True)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("Usage: build-pip-security-packages.py WHEEL OUTPUT_DIR")
    build_packages(Path(sys.argv[1]), Path(sys.argv[2]))
