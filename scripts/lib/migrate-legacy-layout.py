#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Merge legacy state using directory-relative, no-follow operations."""

import datetime
import os
import pwd
import stat
import sys
import uuid

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
HERMES_RUNTIME_FILES = frozenset({"state.db", "state.db-wal", "state.db-shm", "gateway.lock", "gateway_state.json", "channel_directory.json"})


def open_directory(path):
    if not os.path.isabs(path) or any(p in ("", ".", "..") for p in path.split("/")[1:]):
        raise ValueError("expected a canonical absolute migration path")
    # Pin ancestors without requesting READ_DIR outside the sandbox grants.
    traversal_flags = getattr(os, "O_PATH", os.O_RDONLY) | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", traversal_flags)
    try:
        for part in path.split("/")[1:]:
            child = os.open(part, traversal_flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return os.open(".", DIR_FLAGS, dir_fd=fd)
    finally:
        os.close(fd)


def metadata(parent, name):
    try:
        return os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return None


def publish(parent, name, content, mode, owner=None, pending=None):
    temporary = ".migration-" + uuid.uuid4().hex
    os.mkdir(temporary, 0o700, dir_fd=parent)
    private = os.open(temporary, DIR_FLAGS, dir_fd=parent)
    try:
        info = os.fstat(private)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) & 0o777 != 0o700:
            raise ValueError("migration publication directory is not private")
        fd = os.open("payload", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=private)
        with os.fdopen(fd, "wb") as stream:
            if hasattr(content, "read"):
                while chunk := content.read(1024 * 1024):
                    stream.write(chunk)
            else:
                stream.write(content)
            stream.flush()
            os.fchmod(stream.fileno(), mode & 0o777)
            if owner and pending is None:
                os.fchown(stream.fileno(), *owner)
            os.fsync(stream.fileno())
            os.replace("payload", name, src_dir_fd=private, dst_dir_fd=parent)
            if pending is not None:
                pending.append((os.dup(stream.fileno()), mode & 0o777))
    finally:
        try:
            os.unlink("payload", dir_fd=private)
        except FileNotFoundError:
            pass  # Successful publication already moved the payload.
        finally:
            os.close(private)
        try:
            os.rmdir(temporary, dir_fd=parent)
        except OSError:
            pass  # Do not traverse a replaced cleanup path after a failed publication.


def bridge_target(config, name, config_path):
    return os.path.realpath(os.path.join(config_path, os.readlink(name, dir_fd=config)))


def merge_runtime_file(source, target, name, owner, pending):
    # Recognize the image's native links, but never follow them for a write.
    runtime = os.open("runtime", DIR_FLAGS, dir_fd=target)
    try:
        source_fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source)
        with os.fdopen(source_fd, "rb") as stream:
            current = os.fstat(stream.fileno())
            if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1:
                raise ValueError("unsafe legacy runtime file")
            existing = metadata(runtime, name)
            if existing is not None:
                if not stat.S_ISREG(existing.st_mode) or existing.st_nlink != 1:
                    raise ValueError("unsafe native runtime file")
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=runtime)
                with os.fdopen(fd, "rb") as native:
                    pinned = os.fstat(native.fileno())
                    if not stat.S_ISREG(pinned.st_mode) or pinned.st_nlink != 1:
                        raise ValueError("unsafe native runtime file")
                    while True:
                        chunk = stream.read(1024 * 1024)
                        if chunk != native.read(1024 * 1024):
                            raise ValueError("legacy runtime file conflicts with native state")
                        if not chunk:
                            pending.append((os.dup(native.fileno()), 0o660))
                            return
            # Runtime files are shared by gateway and sandbox. Defer ownership
            # until copying completes so root can verify a partial copy on retry.
            publish(runtime, name, stream, 0o660, owner, pending)
    finally:
        os.close(runtime)


def merge(source, target, owner, data_path, config_path, pending, agent, depth=0):
    if depth > 100:
        raise ValueError("legacy state exceeds directory depth limit")
    for name in os.listdir(source):
        if depth == 0 and name == ".migration-complete":
            raise ValueError("legacy data contains a migration sentinel")
        src = metadata(source, name)
        dst = metadata(target, name)
        if dst and stat.S_ISLNK(dst.st_mode):
            if (depth == 0 and agent == "hermes" and name in HERMES_RUNTIME_FILES
                    and os.readlink(name, dir_fd=target) == "runtime/" + name):
                merge_runtime_file(source, target, name, owner, pending)
                continue
            # Only the top-level link bridging to this exact legacy entry is supported.
            if depth or bridge_target(target, name, config_path) != os.path.realpath(os.path.join(data_path, name)):
                raise ValueError("refusing a linked migration destination")
            os.unlink(name, dir_fd=target)
            dst = None
        if stat.S_ISDIR(src.st_mode):
            child = os.open(name, DIR_FLAGS, dir_fd=source)
            try:
                if dst is None:
                    os.mkdir(name, 0o700, dir_fd=target)
                destination = os.open(name, DIR_FLAGS, dir_fd=target)
                try:
                    merge(child, destination, owner, data_path, config_path, pending, agent, depth + 1)
                    # Directory ownership is handed off only after all copying succeeds.
                finally:
                    os.close(destination)
            finally:
                os.close(child)
        elif stat.S_ISREG(src.st_mode) and src.st_nlink == 1:
            # Preserve existing top-level config files, as the previous migration did.
            if dst is not None and depth == 0:
                if not stat.S_ISREG(dst.st_mode) or dst.st_nlink != 1:
                    raise ValueError("unsafe existing migration config")
                continue
            if dst and (not stat.S_ISREG(dst.st_mode) or dst.st_nlink != 1):
                raise ValueError("unsafe existing migration file")
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source)
            with os.fdopen(fd, "rb") as stream:
                current = os.fstat(stream.fileno())
                if not stat.S_ISREG(current.st_mode) or current.st_nlink != 1:
                    raise ValueError("unsafe migration source")
                publish(target, name, stream, current.st_mode, owner if depth else (current.st_uid, current.st_gid))
        else:
            raise ValueError("legacy state must contain only directories and single-link regular files")


def finish_directories(source, target, owner, depth=0):
    if depth > 100:
        raise ValueError("legacy state exceeds directory depth limit")
    for name in os.listdir(source):
        info = metadata(source, name)
        if not stat.S_ISDIR(info.st_mode):
            continue
        child = os.open(name, DIR_FLAGS, dir_fd=source)
        try:
            destination = os.open(name, DIR_FLAGS, dir_fd=target)
            try:
                finish_directories(child, destination, owner, depth + 1)
                mode = stat.S_IMODE(os.fstat(child).st_mode) & 0o3777
                # Install access bits before handing off a private staging
                # directory. A restart must not encounter sandbox-owned 0700
                # when the source grants shared-group access.
                os.fchmod(destination, mode)
                os.fchown(destination, *owner)
                # chown may clear setgid; restore the validated source mode.
                os.fchmod(destination, mode)
            finally:
                os.close(destination)
        finally:
            os.close(child)


def remove_contents(directory, depth=0):
    if depth > 100:
        raise ValueError("legacy cleanup exceeds directory depth limit")
    for name in os.listdir(directory):
        info = metadata(directory, name)
        if stat.S_ISDIR(info.st_mode):
            child = os.open(name, DIR_FLAGS, dir_fd=directory)
            try:
                remove_contents(child, depth + 1)
            finally:
                os.close(child)
            os.rmdir(name, dir_fd=directory)
        else:
            os.unlink(name, dir_fd=directory)


def assert_no_bridge(config, data_path, config_path):
    for name in os.listdir(config):
        entry = metadata(config, name)
        if stat.S_ISLNK(entry.st_mode) and bridge_target(config, name, config_path).startswith(os.path.realpath(data_path) + "/"):
            raise ValueError("legacy link remains without its data entry")


def migrate(config_path, data_path, agent="openclaw"):
    parent = open_directory(os.path.dirname(data_path))
    config = None
    try:
        info = metadata(parent, os.path.basename(data_path))
        if info is None:
            # Root startup has already dropped DAC override. Inspect a native
            # private config home with its owner's rights in this helper process.
            config_parent = open_directory(os.path.dirname(config_path))
            try:
                config_info = metadata(config_parent, os.path.basename(config_path))
                if config_info and os.geteuid() == 0 and config_info.st_uid != 0:
                    account = pwd.getpwnam("sandbox")
                    if config_info.st_uid != account.pw_uid:
                        raise ValueError("unexpected native config owner")
                    os.setgroups([])
                    os.setgid(account.pw_gid)
                    os.setuid(account.pw_uid)
                config = os.open(os.path.basename(config_path), DIR_FLAGS, dir_fd=config_parent)
            finally:
                os.close(config_parent)
            assert_no_bridge(config, data_path, config_path)
            return
        if os.geteuid() != 0:
            raise ValueError("legacy data requires migration by a root entrypoint before non-root startup")
        account = pwd.getpwnam("sandbox")
        owner = (account.pw_uid, account.pw_gid)
        # Docker's direct-root process can lack the sandbox group after DAC
        # override is dropped. Only this migration helper joins the shared
        # group; the parent entrypoint's credentials remain unchanged.
        groups = os.getgroups()
        if account.pw_gid not in groups and os.getegid() != account.pw_gid:
            os.setgroups([*groups, account.pw_gid])
        config = open_directory(config_path)
        source = os.open(os.path.basename(data_path), DIR_FLAGS, dir_fd=parent)
        try:
            if os.fstat(source).st_uid == owner[0] and not any(
                stat.S_ISLNK(os.stat(name, dir_fd=config, follow_symlinks=False).st_mode)
                and bridge_target(config, name, config_path) == os.path.realpath(os.path.join(data_path, name))
                for name in os.listdir(config)
            ):
                raise ValueError("sandbox-owned legacy data has no migration bridge")
            # Retain admission if copying fails after consuming the last bridge.
            # A sandbox process cannot grant itself root ownership. Pin the
            # admitted source before changing its owner; never chown by path.
            if os.fstat(source).st_uid == owner[0]:
                os.fchown(source, 0, -1)
            pending = []
            try:
                merge(source, config, owner, data_path, config_path, pending, agent)
                assert_no_bridge(config, data_path, config_path)
                finish_directories(source, config, owner)
                for destination, mode in pending:
                    os.fchown(destination, *owner)
                    os.fchmod(destination, mode)
                remove_contents(source)
            finally:
                for destination, _ in pending:
                    os.close(destination)
        finally:
            os.close(source)
        os.rmdir(os.path.basename(data_path), dir_fd=parent)
        # The marker is diagnostic; source removal establishes completion.
        # A sandbox-controlled marker must not fail an already completed move.
        try:
            publish(config, ".migration-complete", ("migrated=" + datetime.datetime.now(datetime.timezone.utc).isoformat() + "\n").encode(), 0o444)
        except OSError:
            print("[migration] legacy state migrated; completion marker could not be written", file=sys.stderr)
    finally:
        os.close(parent)
        if config is not None:
            os.close(config)


if __name__ == "__main__":
    try:
        migrate(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "openclaw")
    except (OSError, ValueError, KeyError) as error:
        sys.exit(f"[migration] cannot safely migrate legacy state: {error}; preserve the data and retry the root entrypoint after resolving the reported error")
