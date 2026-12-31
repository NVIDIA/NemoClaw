# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

"""Builder-independent assertions for the managed Hermes image."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path

sys.path.insert(0, "/usr/local/lib/nemoclaw")


def _run_required_build_command(
    label: str, argv: Sequence[str], *, env: Mapping[str, str]
) -> None:
    result = subprocess.run(argv, env=env, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"{label} exited with status {result.returncode}")


def prepare_generated_config(
    *,
    hermes: Path = Path("/usr/local/bin/hermes"),
    node: Path = Path("/usr/local/bin/node"),
    generator: Path = Path("/opt/nemoclaw-hermes-config/generate-config.ts"),
    hermes_home: Path = Path("/sandbox/.hermes"),
    env: Mapping[str, str] | None = None,
) -> None:
    """Run upstream repair before NemoClaw replaces its generated config."""
    child_env = dict(os.environ if env is None else env)
    child_env["HERMES_HOME"] = str(hermes_home)
    _run_required_build_command(
        "Hermes doctor", [str(hermes), "doctor", "--fix"], env=child_env
    )
    _run_required_build_command(
        "Hermes config generator",
        [str(node), str(generator)],
        env=child_env,
    )


def verify_onboarding_state(*, hermes_home: Path = Path("/sandbox/.hermes")) -> None:
    """Native callbacks must preserve fresh and retained config integrity inputs."""
    import tempfile
    from types import SimpleNamespace

    import cli
    from agent.onboarding import (
        BUSY_INPUT_FLAG,
        OPENCLAW_RESIDUE_FLAG,
        PROFILE_BUILD_FLAG,
        TOOL_PROGRESS_FLAG,
        is_seen,
        mark_seen,
    )
    from hermes_cli.config import read_user_config_raw
    from hermes_cli.cli_stream_mixin import CLIStreamMixin

    flags = (
        BUSY_INPUT_FLAG,
        TOOL_PROGRESS_FLAG,
        OPENCLAW_RESIDUE_FLAG,
        PROFILE_BUILD_FLAG,
    )
    generated = read_user_config_raw(hermes_home / "config.yaml")
    original_cli = cli.CLI_CONFIG, cli._hermes_home, cli._cprint
    try:
        for retained_flags in (None, {flag: False for flag in flags}):
            with tempfile.TemporaryDirectory(prefix="nemoclaw-onboarding-probe-") as temporary:
                home = Path(temporary)
                config_path = home / "config.yaml"
                config = dict(generated)
                config.pop("onboarding", None)
                if retained_flags is not None:
                    config["onboarding"] = {"seen": retained_flags}
                config_path.write_text(json.dumps(config), encoding="utf-8")
                original = config_path.read_bytes()
                for flag in flags:
                    assert is_seen(config, flag), f"native onboarding flag is not handled: {flag}"
                cli.CLI_CONFIG, cli._hermes_home, cli._cprint = config, home, lambda _line: None
                owner = SimpleNamespace(
                    tool_progress_mode="all",
                    _pending_tool_info={},
                    _last_scrollback_tool=None,
                    _invalidate=lambda: None,
                    _turn_summary_record=lambda *_args: None,
                )
                CLIStreamMixin._on_tool_progress(
                    owner, "tool.completed", "terminal", duration=61.0, result="success"
                )
                assert config_path.read_bytes() == original, "native long-tool hint rewrote config"
                assert not is_seen(config, "nemoclaw_probe_unrelated")
                assert mark_seen(config_path, "nemoclaw_probe_unrelated")
                assert is_seen(read_user_config_raw(config_path), "nemoclaw_probe_unrelated")
    finally:
        cli.CLI_CONFIG, cli._hermes_home, cli._cprint = original_cli


def verify_compatibility_retirement(
    *,
    hermes: Path = Path("/usr/local/bin/hermes"),
    adapter: Path = Path("/usr/local/share/nemoclaw/hermes-cli-adapter-v1.json"),
    oneshot: Path = Path("/opt/hermes/hermes_cli/oneshot.py"),
) -> None:
    """Reject a CLI adapter that does not match the installed Hermes release."""
    result = subprocess.run(
        [str(hermes), "--version"],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(f"Hermes version probe exited with status {result.returncode}")
    version_output = result.stdout.strip()
    match = re.search(
        r"(?:^|[^0-9])v?([0-9]+\.[0-9]+\.[0-9]+)(?:$|[^0-9])",
        version_output,
    )
    if match is None:
        raise RuntimeError(f"could not parse Hermes semver from: {version_output}")
    semver = match.group(1)
    adapter_contract = json.loads(adapter.read_text(encoding="utf-8"))
    if adapter_contract.get("upstream_cli_version") != semver:
        raise RuntimeError(
            f"installed Hermes {semver} but the CLI adapter targets "
            f"{adapter_contract.get('upstream_cli_version', 'an unknown version')}"
        )
    if "resumed_oneshot" in adapter_contract.get("translations", {}):
        raise RuntimeError("retired resumed one-shot compatibility translation is still installed")
    if (
        "process_registry.wait_for_pending_completions(oneshot_task_id)"
        not in oneshot.read_text(encoding="utf-8")
    ):
        raise RuntimeError("Hermes one-shot completion wait is not scoped to the exact turn")


def _verify_profile_config_policy(config: dict, expected: dict[str, object]) -> None:
    from managed_policy import policy_value

    for path, value in expected.items():
        if path.startswith("session_reset."):
            continue
        actual = policy_value(config, path)
        assert actual == value, (path, actual, value)


def _verify_session_reset_policy(reset_policy: object, expected: dict[str, object]) -> None:
    for field in ("mode", "at_hour", "idle_minutes"):
        path = f"session_reset.{field}"
        actual = getattr(reset_policy, field)
        assert actual == expected[path], (path, actual, expected[path])


def verify_profile_policy() -> None:
    from types import SimpleNamespace

    from cli import CLI_CONFIG
    from gateway.config import SessionResetPolicy
    from hermes_cli import config as hermes_config
    from hermes_cli.config import load_config_readonly
    from hermes_cli.update_cmd_maint import _resolve_pre_update_backup_mode
    from managed_policy import load_managed_policy, profile_default_values
    from tools.browser_tool_eval_policy import (
        _allow_unsafe_browser_evaluate,
        _restrict_browser_evaluate,
    )
    from tui_gateway.server import _load_show_reasoning

    policy = load_managed_policy()
    expected = profile_default_values(policy)
    config = load_config_readonly()
    _verify_profile_config_policy(config, expected)
    assert CLI_CONFIG["display"]["show_reasoning"] == expected["display.show_reasoning"]
    assert _allow_unsafe_browser_evaluate() == expected["browser.allow_unsafe_evaluate"]
    assert _restrict_browser_evaluate() == expected["browser.restrict_evaluate"]
    assert _load_show_reasoning() == expected["display.show_reasoning"]
    _verify_session_reset_policy(SessionResetPolicy(), expected)
    _verify_session_reset_policy(SessionResetPolicy.from_dict({}), expected)
    original_load_config = hermes_config.load_config
    try:

        def fail_config_load():
            raise RuntimeError("nemoclaw build probe")

        hermes_config.load_config = fail_config_load
        args = SimpleNamespace(no_backup=False, backup=False)
        expected_backup_mode = (
            "off"
            if expected["updates.pre_update_backup"] is False
            else str(expected["updates.pre_update_backup"])
        )
        assert _resolve_pre_update_backup_mode(args) == expected_backup_mode
    finally:
        hermes_config.load_config = original_load_config


def verify_gateway_runtime_metadata() -> None:
    from gateway.channel_directory import _directory_path
    from gateway.status import (
        _get_gateway_lock_path,
        _get_pid_path,
        _get_process_hermes_home,
        _get_runtime_status_path,
    )

    home = _get_process_hermes_home()
    runtime = home / "runtime"
    assert _get_pid_path() == runtime / "gateway.pid"
    assert _get_gateway_lock_path() == runtime / "gateway.lock"
    assert _get_runtime_status_path() == runtime / "gateway_state.json"
    assert all(
        path.parent == runtime
        for path in (
            _get_pid_path(),
            _get_gateway_lock_path(),
            _get_runtime_status_path(),
        )
    )
    assert isinstance(home, Path)
    assert _directory_path() == runtime / "channel_directory.json"
    runtime.mkdir(parents=True, exist_ok=True)
    link = home / "channel_directory.json"
    link.symlink_to("runtime/channel_directory.json")
    from utils import atomic_json_write

    # Exercise Hermes's real temporary-file placement through its path helper.
    # The image retains the top-level link for existing readers and backups.
    before = home.stat()
    payload = {"platforms": {}}
    atomic_json_write(_directory_path(), payload)
    after = home.stat()
    assert (before.st_ctime_ns, before.st_mtime_ns) == (after.st_ctime_ns, after.st_mtime_ns)
    assert link.is_symlink()
    assert json.loads(link.read_text()) == payload


def verify_gateway_process_identity() -> None:
    from gateway.status import (
        _gateway_command_subcommand,
        looks_like_gateway_command_line,
        looks_like_gateway_runtime_command_line,
    )

    renamed = "/opt/hermes/.venv/bin/python /usr/local/bin/hermes.real gateway run"
    upstream = "/opt/hermes/.venv/bin/python /usr/local/bin/hermes gateway run"

    assert looks_like_gateway_command_line(renamed)
    assert looks_like_gateway_runtime_command_line(renamed)
    assert _gateway_command_subcommand(renamed) == "run"
    assert _gateway_command_subcommand(
        "/opt/hermes/.venv/bin/python /usr/local/bin/hermes.real gateway restart"
    ) == "restart"

    assert looks_like_gateway_command_line(upstream)
    assert not looks_like_gateway_command_line(
        "/opt/hermes/.venv/bin/python /usr/local/bin/hermes.real gateway status"
    )
    assert not looks_like_gateway_command_line(
        "/opt/hermes/.venv/bin/python /usr/local/bin/hermes.real dashboard"
    )
    assert not looks_like_gateway_command_line("python -m tui_gateway run")
    assert not looks_like_gateway_command_line(
        "/opt/hermes/.venv/bin/python /usr/local/bin/hermes.realish gateway run"
    )


def verify_external_supervisor_restart() -> None:
    from gateway import status as gateway_status
    from gateway import run_shutdown
    from gateway.restart import EXTERNAL_GATEWAY_SUPERVISOR_ENV
    from hermes_cli import gateway as gateway_cli

    original_get_running_pid = gateway_status.get_running_pid
    original_capture = gateway_cli._capture_gateway_argv
    original_budget = gateway_cli._get_restart_exit_wait_budget
    original_restart = gateway_cli._graceful_restart_via_sigusr1
    restart_requests: list[tuple[int, float]] = []
    try:
        gateway_status.get_running_pid = lambda: 4242
        gateway_cli._capture_gateway_argv = lambda pid: [
            "/usr/local/bin/hermes.real",
            "gateway",
            "run",
            "--external-supervisor",
        ]
        gateway_cli._get_restart_exit_wait_budget = lambda: 19.0
        gateway_cli._graceful_restart_via_sigusr1 = lambda pid, timeout: (
            restart_requests.append((pid, timeout)) or True
        )

        assert gateway_cli._restart_via_external_supervisor()
        assert restart_requests == [(4242, 19.0)], restart_requests

        gateway_cli._capture_gateway_argv = lambda pid: [
            "/usr/local/bin/hermes.real",
            "gateway",
            "run",
        ]
        restart_requests.clear()
        assert not gateway_cli._restart_via_external_supervisor()
        assert not restart_requests, restart_requests
    finally:
        gateway_status.get_running_pid = original_get_running_pid
        gateway_cli._capture_gateway_argv = original_capture
        gateway_cli._get_restart_exit_wait_budget = original_budget
        gateway_cli._graceful_restart_via_sigusr1 = original_restart

    class Runner:
        should_exit_with_failure = False
        exit_reason = None
        exit_code = None
        _restart_requested = False
        _restart_via_service = False

    original_supervisor = os.environ.get(EXTERNAL_GATEWAY_SUPERVISOR_ENV)
    try:
        os.environ[EXTERNAL_GATEWAY_SUPERVISOR_ENV] = "1"
        try:
            run_shutdown._resolve_gateway_exit_verdict(Runner(), True)
        except SystemExit as error:
            assert error.code == 79, error.code
        else:
            raise AssertionError("externally supervised SIGTERM did not emit recovery status")

        os.environ.pop(EXTERNAL_GATEWAY_SUPERVISOR_ENV, None)
        assert not run_shutdown._resolve_gateway_exit_verdict(Runner(), True)
    finally:
        if original_supervisor is None:
            os.environ.pop(EXTERNAL_GATEWAY_SUPERVISOR_ENV, None)
        else:
            os.environ[EXTERNAL_GATEWAY_SUPERVISOR_ENV] = original_supervisor

    assert run_shutdown.NEMOCLAW_GATEWAY_RECOVERY_EXIT_CODE == 79
    start_script = Path("/usr/local/bin/nemoclaw-start").read_text(encoding="utf-8")
    assert "readonly HERMES_GATEWAY_RECOVERY_STATUS=79" in start_script


def verify_auxiliary_token_limit() -> None:
    """Keep explicit auxiliary limits on the managed inference route."""
    from agent.auxiliary_client import _build_call_kwargs

    common = {
        "provider": "custom",
        "model": "qwen3-vl:4b",
        "messages": [{"role": "user", "content": "probe"}],
        "max_tokens": 64,
        "task": "title_generation",
    }
    managed = _build_call_kwargs(
        **common,
        base_url="https://inference.local/v1",
    )
    external = _build_call_kwargs(
        **common,
        base_url="https://example.test/v1",
    )
    external_moa = _build_call_kwargs(
        **{**common, "task": "moa_reference"},
        base_url="https://example.test/v1",
    )

    assert managed.get("max_tokens") == 64, managed
    assert "max_tokens" not in external, external
    assert "max_completion_tokens" not in external, external
    assert external_moa.get("max_tokens") == 64, external_moa


def verify_cron_runtime_source() -> None:
    from cron.executions import EXECUTIONS_FILE, _connect
    from hermes_cli.backup import _QUICK_STATE_FILES
    from hermes_constants import get_hermes_home

    expected = get_hermes_home().resolve() / "runtime" / "cron-executions.db"
    assert EXECUTIONS_FILE is None
    connection = _connect()
    try:
        databases = [tuple(row) for row in connection.execute("PRAGMA database_list").fetchall()]
    finally:
        connection.close()
    assert databases == [(0, "main", str(expected))], databases
    assert "runtime/cron-executions.db" in _QUICK_STATE_FILES
    assert "cron/executions.db" not in _QUICK_STATE_FILES


def verify_session_preview() -> None:
    import contextlib
    import io
    from types import SimpleNamespace

    from hermes_cli.sessions_cmd import cmd_sessions
    from hermes_state import SessionDB

    db = SessionDB()
    session_id = "nemoclaw-preview-smoke"
    db.create_session(session_id, "cli", cwd="/sandbox")
    assert db.set_auto_title(
        session_id,
        "NEMOCLAW_PREVIEW_FIRST",
        source=SessionDB.TITLE_SOURCE_DERIVED,
    )
    db.append_message(session_id, "user", "NEMOCLAW_PREVIEW_FIRST")
    db.append_message(session_id, "assistant", "ack")
    db.append_message(session_id, "user", "NEMOCLAW_PREVIEW_LATEST")
    rows = db.list_sessions_rich(limit=1)
    assert rows and rows[0]["id"] == session_id, rows
    assert rows[0]["preview"] == "NEMOCLAW_PREVIEW_LATEST", rows
    db.close()

    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        result = cmd_sessions(
            SimpleNamespace(
                sessions_action="list",
                source=None,
                limit=1,
                workspace=None,
            )
        )
    rendered = output.getvalue()
    assert result is None, result
    assert "NEMOCLAW_PREVIEW_LATEST" in rendered, rendered
    assert "NEMOCLAW_PREVIEW_FIRST" not in rendered, rendered

    db = SessionDB()
    assert db.set_session_title(session_id, "NEMOCLAW_USER_TITLE")
    db.close()
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        result = cmd_sessions(
            SimpleNamespace(
                sessions_action="list",
                source=None,
                limit=1,
                workspace=None,
            )
        )
    rendered = output.getvalue()
    assert result is None, result
    assert "NEMOCLAW_USER_TITLE" in rendered, rendered
    assert "NEMOCLAW_PREVIEW_LATEST" not in rendered, rendered


def verify_session_delete() -> None:
    from hermes_state import SessionDB

    db = SessionDB()
    temp_store = db._conn.execute("PRAGMA temp_store").fetchone()
    normalized_temp_store = tuple(temp_store) if temp_store is not None else None
    assert normalized_temp_store and normalized_temp_store[0] == 2, temp_store
    session_id = "nemoclaw-session-delete-smoke"
    db.create_session(session_id, "cli")
    db.append_message(session_id, "user", "probe message 1")
    db.append_message(session_id, "assistant", "probe reply")
    deleted = db.delete_session(session_id)
    assert deleted, f"delete_session returned {deleted!r}"
    rows = db.list_sessions_rich(limit=10)
    assert not any(r["id"] == session_id for r in rows), "session still present after delete"


_SESSION_STATE_PROBE_ID = "nemoclaw-cross-uid-session-probe"
_SESSION_STATE_DIRECTORY = Path("/sandbox/.hermes/runtime")
_SESSION_STATE_SIDECAR_NAMES = ("state.db-wal", "state.db-shm")


def _session_state_journal_mode(db: object) -> str:
    connection = getattr(db, "_conn")
    row = connection.execute("PRAGMA journal_mode").fetchone()
    assert row and isinstance(row[0], str), row
    journal_mode = row[0].lower()
    assert journal_mode in {"delete", "wal"}, journal_mode
    return journal_mode


def _verify_session_state_metadata(
    journal_mode: str, expected_owners: dict[str, str]
) -> None:
    import grp
    import pwd
    import stat

    expected_names = {"state.db"}
    if journal_mode == "wal":
        expected_names.update(_SESSION_STATE_SIDECAR_NAMES)
    elif journal_mode == "delete":
        for name in _SESSION_STATE_SIDECAR_NAMES:
            path = _SESSION_STATE_DIRECTORY / name
            try:
                metadata = path.lstat()
            except FileNotFoundError:
                continue
            raise AssertionError((path, metadata))
    else:
        raise AssertionError(journal_mode)

    assert set(expected_owners) == expected_names, expected_owners
    for name in expected_names:
        path = _SESSION_STATE_DIRECTORY / name
        metadata = path.lstat()
        assert stat.S_ISREG(metadata.st_mode), (path, metadata)
        assert metadata.st_nlink == 1, (path, metadata.st_nlink)
        assert pwd.getpwuid(metadata.st_uid).pw_name == expected_owners[name], (
            path,
            metadata.st_uid,
        )
        assert grp.getgrgid(metadata.st_gid).gr_name == "sandbox", (path, metadata.st_gid)
        assert stat.S_IMODE(metadata.st_mode) == 0o660, (path, oct(metadata.st_mode))


def verify_session_state_create() -> None:
    from hermes_state import SessionDB

    db = SessionDB()
    try:
        db.create_session(_SESSION_STATE_PROBE_ID, "gateway")
        db.append_message(_SESSION_STATE_PROBE_ID, "user", "gateway-created")
        rows = db.list_sessions_rich(limit=10)
        assert any(row["id"] == _SESSION_STATE_PROBE_ID for row in rows), rows
        journal_mode = _session_state_journal_mode(db)
        expected_owners = {"state.db": "gateway"}
        if journal_mode == "wal":
            expected_owners.update(
                {name: "gateway" for name in _SESSION_STATE_SIDECAR_NAMES}
            )
        _verify_session_state_metadata(journal_mode, expected_owners)
    finally:
        db.close()


def verify_session_state_reopen() -> None:
    from hermes_state import SessionDB

    db = SessionDB()
    try:
        rows = db.list_sessions_rich(limit=10)
        assert any(row["id"] == _SESSION_STATE_PROBE_ID for row in rows), rows
        db.append_message(_SESSION_STATE_PROBE_ID, "assistant", "sandbox-appended")
        messages = db.get_messages(_SESSION_STATE_PROBE_ID)
        assert [message["content"] for message in messages[-2:]] == [
            "gateway-created",
            "sandbox-appended",
        ], messages
        journal_mode = _session_state_journal_mode(db)
        expected_owners = {"state.db": "gateway"}
        if journal_mode == "wal":
            expected_owners.update(
                {name: "sandbox" for name in _SESSION_STATE_SIDECAR_NAMES}
            )
        _verify_session_state_metadata(journal_mode, expected_owners)
        assert db.delete_session(_SESSION_STATE_PROBE_ID)
        assert not any(
            row["id"] == _SESSION_STATE_PROBE_ID
            for row in db.list_sessions_rich(limit=10)
        )
    finally:
        db.close()


def verify_agent_home(*, hermes_home: Path = Path("/sandbox/.hermes")) -> None:
    from types import SimpleNamespace

    from agent import system_prompt
    from tools import bot_mode_dm

    ledger = (hermes_home / "state.db").resolve()
    assert ledger == hermes_home / "runtime" / "state.db", ledger
    profile_ledger = hermes_home / "profiles" / "agent-home-probe" / "state.db"
    for db_path, expected in ((ledger, hermes_home), (profile_ledger, profile_ledger.parent)):
        agent = SimpleNamespace(_session_db=SimpleNamespace(db_path=db_path))
        homes = (
            system_prompt._agent_home(agent),
            system_prompt._agent_skills_dir(agent),
            bot_mode_dm._agent_home(agent),
        )
        assert homes == (expected, expected / "skills", str(expected)), (db_path, homes)


def verify_discord_recovery_source() -> None:
    source = Path("/opt/hermes/plugins/platforms/discord/recovery.py").read_text(
        encoding="utf-8"
    )
    assert source.count('_DB_FILENAME = "discord_message_recovery.db"') == 1
    assert source.count('directory = self._hermes_home / "gateway"') == 1
    assert source.count("os.chmod(path, 0o600)") == 0
    assert source.count("os.chmod(path, 0o660)") == 1


def verify_langfuse_credentials() -> None:
    import importlib.util

    path = "/opt/hermes/plugins/observability/langfuse/__init__.py"
    spec = importlib.util.spec_from_file_location("nemoclaw_langfuse_contract", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    validate = module._validate_langfuse_key
    validate_base_url = module._validate_langfuse_base_url
    assert validate("HERMES_LANGFUSE_PUBLIC_KEY", "pk-lf-public") is None
    assert validate("HERMES_LANGFUSE_SECRET_KEY", "sk-lf-secret") is None
    assert (
        validate(
            "HERMES_LANGFUSE_PUBLIC_KEY",
            "openshell:resolve:env:LANGFUSE_PUBLIC_KEY",
        )
        is None
    )
    assert (
        validate(
            "HERMES_LANGFUSE_SECRET_KEY",
            "openshell:resolve:env:v1_LANGFUSE_SECRET_KEY",
        )
        is None
    )
    assert (
        validate(
            "HERMES_LANGFUSE_PUBLIC_KEY",
            f"openshell:resolve:env:s{'a' * 64}_LANGFUSE_PUBLIC_KEY",
        )
        is None
    )
    assert (
        validate(
            "HERMES_LANGFUSE_PUBLIC_KEY",
            "openshell:resolve:env:LANGFUSE_SECRET_KEY",
        )
        is not None
    )
    assert validate_base_url("https://cloud.langfuse.com") is None
    assert validate_base_url("https://langfuse.example.test:8443/base") is None
    assert validate_base_url("http://cloud.langfuse.com") is not None
    assert validate_base_url("https://user:pass@cloud.langfuse.com") is not None
    assert validate_base_url("https://cloud.langfuse.com?project=other") is not None
    assert validate_base_url("https://cloud.langfuse.com#fragment") is not None
    assert validate_base_url("https://cloud.langfuse.com:invalid") is not None
    assert (
        validate(
            "HERMES_LANGFUSE_SECRET_KEY",
            "openshell:resolve:env:v1_LANGFUSE_PUBLIC_KEY",
        )
        is not None
    )
    assert (
        validate(
            "HERMES_LANGFUSE_PUBLIC_KEY",
            f"openshell:resolve:env:s{'a' * 63}_LANGFUSE_PUBLIC_KEY",
        )
        is not None
    )
    assert (
        validate(
            "HERMES_LANGFUSE_PUBLIC_KEY",
            f"openshell:resolve:env:s{'a' * 65}_LANGFUSE_PUBLIC_KEY",
        )
        is not None
    )
    assert (
        validate(
            "HERMES_LANGFUSE_PUBLIC_KEY",
            f"openshell:resolve:env:s{'A' * 64}_LANGFUSE_PUBLIC_KEY",
        )
        is not None
    )


def verify_cron_create() -> None:
    from cron.executions import create_execution

    created = create_execution(
        "nemoclaw-cross-uid-create-probe",
        source="nemoclaw-image-build",
    )
    assert created["job_id"] == "nemoclaw-cross-uid-create-probe"
    assert created["status"] == "claimed"


def verify_secure_directory_modes() -> None:
    import stat

    from hermes_cli.config import _secure_dir

    assert os.environ.get("HERMES_SKIP_CHMOD") == "1"
    expected_modes = {
        Path("/sandbox/.hermes"): 0o3770,
        Path("/sandbox/.hermes/runtime"): 0o2770,
    }
    for path, expected_mode in expected_modes.items():
        before = path.stat()
        assert stat.S_IMODE(before.st_mode) == expected_mode, (
            path,
            oct(before.st_mode),
        )
        _secure_dir(path)
        after = path.stat()
        assert (after.st_uid, after.st_gid) == (before.st_uid, before.st_gid), (
            path,
            before,
            after,
        )
        assert stat.S_IMODE(after.st_mode) == expected_mode, (
            path,
            oct(after.st_mode),
        )


def verify_cron_backup() -> None:
    import os
    import sqlite3
    import stat
    import subprocess

    path = Path("/sandbox/.hermes/runtime/cron-executions.db")
    staged = path.with_name(".nemoclaw-cron-executions-staged")
    staged.unlink(missing_ok=True)
    source = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=30)
    target = sqlite3.connect(staged, timeout=30)
    try:
        assert source.execute(
            "SELECT job_id, status FROM executions"
        ).fetchone() == ("nemoclaw-cross-uid-create-probe", "claimed")
        source.backup(target)
        assert target.execute("PRAGMA quick_check").fetchone() == ("ok",)
    finally:
        target.close()
        source.close()
    # The gateway belongs to the sandbox group and must reopen this replacement ledger for writing.
    subprocess.run(["chmod", "0660", "--", str(staged)], check=True)
    assert stat.S_IMODE(staged.stat().st_mode) == 0o660
    os.replace(staged, path)
    for suffix in ("-wal", "-shm"):
        path.with_name(f"{path.name}{suffix}").unlink(missing_ok=True)


def verify_cron_reopen() -> None:
    from cron.executions import create_execution, list_executions

    created = create_execution(
        "nemoclaw-cross-uid-reopen-probe",
        source="nemoclaw-image-build",
    )
    assert created["job_id"] == "nemoclaw-cross-uid-reopen-probe"
    assert {row["job_id"] for row in list_executions(limit=10)} == {
        "nemoclaw-cross-uid-create-probe",
        "nemoclaw-cross-uid-reopen-probe",
    }


def verify_discord_create() -> None:
    from plugins.platforms.discord.recovery import DiscordRecoveryStore

    store = DiscordRecoveryStore(Path("/sandbox/.hermes"))

    def create_probe(conn):
        conn.execute(
            "CREATE TABLE IF NOT EXISTS nemoclaw_identity_probe "
            "(value TEXT NOT NULL)"
        )
        conn.execute("DELETE FROM nemoclaw_identity_probe")
        conn.execute(
            "INSERT INTO nemoclaw_identity_probe(value) VALUES (?)",
            ("gateway-created",),
        )
        return True

    assert store.call(create_probe, default=False) is True


def verify_discord_backup() -> None:
    import os
    import sqlite3
    import stat
    import subprocess

    path = Path("/sandbox/.hermes/gateway/discord_message_recovery.db")
    staged = path.with_name(".nemoclaw-discord-recovery-staged")
    staged.unlink(missing_ok=True)
    source = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=30)
    target = sqlite3.connect(staged, timeout=30)
    try:
        assert source.execute(
            "SELECT value FROM nemoclaw_identity_probe"
        ).fetchone() == ("gateway-created",)
        source.backup(target)
        assert target.execute("PRAGMA quick_check").fetchone() == ("ok",)
    finally:
        target.close()
        source.close()
    # The gateway belongs to the sandbox group and must reopen this replacement ledger for writing.
    subprocess.run(["chmod", "0660", "--", str(staged)], check=True)
    assert stat.S_IMODE(staged.stat().st_mode) == 0o660
    os.replace(staged, path)


def verify_discord_reopen() -> None:
    from plugins.platforms.discord.recovery import DiscordRecoveryStore

    store = DiscordRecoveryStore(Path("/sandbox/.hermes"))

    def reopen_probe(conn):
        conn.execute(
            "UPDATE nemoclaw_identity_probe SET value = ?",
            ("gateway-reopened",),
        )
        return conn.execute(
            "SELECT value FROM nemoclaw_identity_probe"
        ).fetchone()

    assert store.call(reopen_probe) == ("gateway-reopened",)


def verify_googlechat_override_seams(
    path: Path = Path("/opt/hermes/plugins/platforms/google_chat/adapter.py"),
) -> None:
    """Fail the build when a Google Chat definition the channel override binds moves.

    The override subclasses the bundled adapter because ``PlatformEntry`` carries
    no credential or transport field. Those names are Hermes internals, so pin
    them: an upgrade that renames one stops the build instead of letting the
    channel fall back to the stock adapter unnoticed.
    """
    source = path.read_text(encoding="utf-8")
    expected = {
        "def _validate_config(self) -> Tuple[str, Optional[str]]:": 1,
        "def _load_sa_credentials(self) -> Any:": 1,
        "def _new_authed_http(self) -> Any:": 1,
        "async def connect(self, *, is_reconnect: bool = False) -> bool:": 1,
        # The override reports no subscription, so connect() skips both the
        # gRPC subscriber precheck and the bundled supervisor.
        "if subscription_path is not None and not await self._check_subscription(subscription_path, credentials):": 1,
        "self._supervisor_task = asyncio.create_task(self._run_supervisor()) if subscription_path is not None else None": 1,
    }
    for needle, count in expected.items():
        actual = source.count(needle)
        assert actual == count, (
            f"{path}: expected {count} occurrence(s) of {needle!r}, found {actual}. "
            "The Google Chat channel override binds this definition; re-review "
            "src/lib/messaging/channels/googlechat/runtime/hermes-adapter.py before "
            "upgrading Hermes."
        )


def verify_managed_runtime_capability() -> None:
    """Require the packaged ACP adapter and lazy MCP HTTP client surfaces."""
    import importlib.metadata as metadata

    import acp
    import mcp
    from acp_adapter.server import HermesACPAgent
    from tools import mcp_tool

    _ = (acp, mcp, HermesACPAgent)
    if metadata.version("agent-client-protocol") != "0.9.0":
        raise RuntimeError("Hermes ACP SDK version is unavailable")
    if not mcp_tool._ensure_mcp_sdk() or not getattr(mcp_tool, "_MCP_AVAILABLE", False):
        raise RuntimeError("Hermes MCP client runtime is unavailable")
    if not getattr(mcp_tool, "_MCP_HTTP_AVAILABLE", False):
        raise RuntimeError("Hermes MCP Streamable HTTP runtime is unavailable")


def verify_web_search_availability() -> None:
    """Offer Hermes web tools only when the managed policy keeps a web route."""
    from hermes_cli.config import load_config
    from hermes_cli.tools_config import _get_platform_tools
    from managed_policy import load_managed_policy
    from model_tools import get_tool_definitions

    web = load_managed_policy()["config"].get("web") or {}
    expected = web.get("keyless_fallback", True) is not False
    toolsets = sorted(_get_platform_tools(load_config(), "cli"))
    names = {
        item["function"]["name"]
        for item in get_tool_definitions(enabled_toolsets=toolsets, quiet_mode=True)
    }
    for tool in ("web_search", "web_extract"):
        if (tool in names) != expected:
            state = "omits" if expected else "offers"
            raise RuntimeError(f"Hermes {state} {tool} against the managed web policy")


COMMANDS: dict[str, Callable[[], None]] = {
    "agent-home": verify_agent_home,
    "auxiliary-token-limit": verify_auxiliary_token_limit,
    "compatibility-retirement": verify_compatibility_retirement,
    "cron-backup": verify_cron_backup,
    "cron-create": verify_cron_create,
    "cron-reopen": verify_cron_reopen,
    "cron-runtime-source": verify_cron_runtime_source,
    "discord-backup": verify_discord_backup,
    "discord-create": verify_discord_create,
    "discord-recovery-source": verify_discord_recovery_source,
    "discord-reopen": verify_discord_reopen,
    "external-supervisor-restart": verify_external_supervisor_restart,
    "gateway-process-identity": verify_gateway_process_identity,
    "googlechat-override-seams": verify_googlechat_override_seams,
    "gateway-runtime-metadata": verify_gateway_runtime_metadata,
    "langfuse-credentials": verify_langfuse_credentials,
    "managed-runtime-capability": verify_managed_runtime_capability,
    "onboarding-state": verify_onboarding_state,
    "profile-policy": verify_profile_policy,
    "prepare-generated-config": prepare_generated_config,
    "session-delete": verify_session_delete,
    "session-preview": verify_session_preview,
    "session-state-create": verify_session_state_create,
    "session-state-reopen": verify_session_state_reopen,
    "secure-directory-modes": verify_secure_directory_modes,
    "web-search-availability": verify_web_search_availability,
}


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[1] not in COMMANDS:
        commands = ", ".join(sorted(COMMANDS))
        raise SystemExit(f"usage: {Path(argv[0]).name} <command>\ncommands: {commands}")
    COMMANDS[argv[1]]()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
