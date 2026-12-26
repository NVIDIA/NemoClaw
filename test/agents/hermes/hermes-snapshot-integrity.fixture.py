# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Exercise the source guard against real files, including interrupted publication."""

import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import types

spec = importlib.util.spec_from_file_location("guard", sys.argv[1])
guard = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = guard
spec.loader.exec_module(guard)


class GatewayConfig:
    @classmethod
    def from_dict(cls, value):
        if not isinstance(value, dict):
            raise TypeError("invalid config")
        return cls()


# Only the installed Hermes schema dependency and sandbox account are fixture-owned.
sys.modules["gateway.config"] = types.SimpleNamespace(GatewayConfig=GatewayConfig)
guard._sandbox_identity = lambda: (os.geteuid(), os.getegid())


def digest(content):
    return hashlib.sha256(content).hexdigest()


def run_case(case):
    with tempfile.TemporaryDirectory() as root:
        root = Path(root)
        parent = root / "sandbox"
        home = parent / ".hermes"
        home.mkdir(parents=True)
        parent.chmod(0o770)
        home.chmod(0o3770)
        config = home / "config.yaml"
        env = home / ".env"
        compat = home / ".config-hash"
        strict = root / "strict"
        state = root / "state.json"
        config.write_text("model:\n  default: fresh\n")
        env.write_text("SAFE_SETTING=fresh\n")
        fresh_hash = guard._hash_text(str(config), str(env))[0]
        strict.write_text(fresh_hash)
        compat.write_text(fresh_hash)
        archived = b"model:\n  default: openrouter-model\n  max_tokens: 512\nmcp_servers: {}\n"
        archived_env = b"SAFE_SETTING=restored\n"
        config.write_bytes(archived)
        env.write_bytes(archived_env)
        for file in (config, env, compat):
            file.chmod(0o640)
        strict.chmod(0o444)
        paths = (parent, home, config, env, compat, strict)
        metadata = lambda: [(p.stat().st_uid, p.stat().st_gid, stat.S_IMODE(p.stat().st_mode)) for p in paths]
        before_metadata = metadata()
        config_digest = digest(archived)
        env_digest = digest(archived_env)
        candidate = archived
        options = {"restore_snapshot_env_sha256": env_digest}
        if case == "ordinary":
            options = {}
        elif case == "config-digest":
            config_digest = "0" * 64
        elif case == "candidate":
            candidate += b"extra: changed\n"
        elif case == "env-digest":
            options["restore_snapshot_env_sha256"] = "0" * 64
        elif case == "mode-conflict":
            options["restore_native_local_credential"] = True
        elif case == "invalid-env":
            env.write_bytes(b"OPENROUTER_API_KEY=untrusted-raw-provider-key\n")
            options["restore_snapshot_env_sha256"] = digest(env.read_bytes())
        elif case == "symlink":
            config.rename(root / "external")
            config.symlink_to(root / "external")
        elif case == "hardlink":
            os.link(config, root / "external")
        elif case == "schema":
            candidate = b"[invalid, config]\n"
            config.write_bytes(candidate)
            config_digest = digest(candidate)
        elif case == "source-drift":
            config.write_bytes(archived + b"extra: raced\n")

        write_hash = guard._write_hash
        old_fd = os.open(env, os.O_WRONLY)
        injected = False

        def interrupted_hash(path, text):
            nonlocal injected
            if not injected and case == "partial" and path == str(strict):
                injected = True
                raise OSError("injected strict publication failure")
            write_hash(path, text)
            if not injected and case == "concurrent" and path == str(compat):
                injected = True
                # An already-open writer bypasses pathname permission changes.
                os.lseek(old_fd, 0, os.SEEK_SET)
                os.write(old_fd, b"SAFE_SETTING=attacker\n")
                os.ftruncate(old_fd, len(b"SAFE_SETTING=attacker\n"))

        guard._write_hash = interrupted_hash
        rejected = False
        try:
            guard.write_config_transaction(str(home), str(strict), str(state), config_digest, candidate, **options)
        except (guard.UnsafePathError, OSError):
            rejected = True
        finally:
            guard._write_hash = write_hash
            os.close(old_fd)

        if case == "success":
            assert not rejected
            assert config.read_bytes() == archived and env.read_bytes() == archived_env
            guard._verify_strict_hash(str(home), str(strict))
            assert strict.read_bytes() == compat.read_bytes()
            assert metadata() == before_metadata
            # OpenRouter has no credential projection; its next ordinary same-value write works.
            guard.write_config_transaction(str(home), str(strict), str(state), digest(archived), archived)
            assert config.read_bytes() == archived and metadata() == before_metadata
            assert not state.exists() and not (root / "hermes-config-mutation.lock").exists()
        elif case == "partial":
            assert rejected and injected and state.exists()
            assert strict.read_text() == fresh_hash and compat.read_text() != fresh_hash
            guard.unseal_restart(str(home), str(state))
            guard._verify_strict_hash(str(home), str(strict))
            assert metadata() == before_metadata
            assert not state.exists()
            guard.write_config_transaction(str(home), str(strict), str(state), digest(archived), archived)
        elif case == "concurrent":
            assert rejected and injected and state.exists()
            assert strict.read_text() == fresh_hash
            try:
                guard.unseal_restart(str(home), str(state))
            except guard.UnsafePathError:
                pass
            else:
                raise AssertionError("raced source must not recover")
            assert state.exists() and strict.read_text() == fresh_hash
        else:
            assert rejected, case
            assert strict.read_text() == fresh_hash
        return {"case": case, "passed": True}


if sys.argv[2] == "restored":
    request = json.load(sys.stdin)
    home = str(Path(request["root"]) / ".hermes")
    state = str(Path(request["strict"]).parent / "state.json")
    candidate = base64.b64decode(request["config"])
    guard.write_config_transaction(home, request["strict"], state, request["configSha256"], candidate,
                                   restore_snapshot_env_sha256=request["envSha256"])
    guard.write_config_transaction(home, request["strict"], state, request["configSha256"], candidate)
    guard._verify_strict_hash(home, request["strict"])
    assert not Path(state).exists()
    print("updated=1")
else:
    print(json.dumps(run_case(sys.argv[2])))
