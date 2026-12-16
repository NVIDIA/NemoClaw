#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Prepare persistent ACP state owned exclusively by the executing user."""

import os
import stat
import sys


def prepare(base):
    if not os.path.isabs(base) or any(p in ("", ".", "..") for p in base.split("/")[1:]):
        raise ValueError("ACP home must be a canonical absolute path")
    uid = os.geteuid()
    # O_PATH pins ancestors without READ_DIR rights outside Landlock grants.
    directory_flags = getattr(os, "O_PATH", os.O_RDONLY) | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open("/", directory_flags)
    try:
        parts = base.split("/")[1:]
        for index, part in enumerate(parts):
            try:
                os.mkdir(part, 0o700, dir_fd=parent)
            except FileExistsError:
                pass  # Existing directories must pass the no-follow ownership checks below.
            child = os.open(part, directory_flags, dir_fd=parent)
            os.close(parent)
            parent = child
            info = os.fstat(parent)
            if index == len(parts) - 1:
                if info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o700:
                    raise ValueError("ACP home must be owned by this user with mode 0700")
            elif info.st_uid not in (0, uid) or (
                info.st_mode & 0o022 and not (info.st_uid == 0 and info.st_mode & stat.S_ISVTX)
            ):
                raise ValueError("ACP home has an untrusted parent directory")
        names = {
            "HOME": "home", "CODEX_HOME": "codex", "CODEX_SQLITE_HOME": "sqlite",
            "XDG_CACHE_HOME": "cache", "XDG_CONFIG_HOME": "config", "XDG_DATA_HOME": "data",
            "XDG_STATE_HOME": "state", "XDG_RUNTIME_DIR": "runtime", "GNUPGHOME": "gnupg",
        }
        for variable, name in names.items():
            try:
                os.mkdir(name, 0o700, dir_fd=parent)
            except FileExistsError:
                pass  # Existing directories must pass the no-follow ownership checks below.
            fd = os.open(name, directory_flags, dir_fd=parent)
            try:
                info = os.fstat(fd)
                if info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o700:
                    raise ValueError("ACP state directory is not private to this user")
            finally:
                os.close(fd)
            os.environ[variable] = base + "/" + name
        fd = os.open("gitconfig", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=parent)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != uid or info.st_mode & 0o077:
                raise ValueError("ACP Git configuration is not a private regular file")
        finally:
            os.close(fd)
        os.environ["GIT_CONFIG_GLOBAL"] = base + "/gitconfig"
    finally:
        os.close(parent)


if __name__ == "__main__":
    prepare(sys.argv[1])
    os.execv("/usr/local/bin/codex-acp", ["codex-acp", *sys.argv[2:]])
