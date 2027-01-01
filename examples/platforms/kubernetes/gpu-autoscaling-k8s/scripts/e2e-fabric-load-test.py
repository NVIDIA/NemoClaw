#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""
Load client: N end users send prompts into N Fabric sandboxes.
GPU inference is the operator-owned GPU chart (Ollama, vLLM, or NIM) behind the HPA.

Official operator invoke is invoke.sh through the OpenShell gateway after oidc.
This load client is a development-profile bypass:

    kubectl exec -i POD -c agent -- /opt/fabric/bin/fabric-agent-ctl invoke \
        --agent assistant --runtime-id RUNTIME_ID --input -

Runtime ids come from the nemoclaw state directory (NEMOCLAW_V1_STATE_DIR).
Start it with ./scripts/client-hermes.sh, client-openclaw.sh, or
client-deepagents.sh. The client does not set the HPA metric. Inference stays
on the GPU chart Service /v1.
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from collections.abc import Mapping
from datetime import datetime, timezone
from pathlib import Path

_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))
import e2e_timeline as timeline

FALLBACK_RE = re.compile(
    r"EMBEDDED FALLBACK|\[agent/embedded\]|fallbackFrom[\": ]+gateway|transport[\": ]+embedded",
    re.IGNORECASE,
)

# GPU util keeps longer answers. Latency (MAX_TOKENS<=128) uses one-sentence
# prompts, a 3s pause, and staggered starts so 5 users do not queue to ~14s.
try:
    _MAX_TOKENS = int(os.environ.get("MAX_TOKENS") or "64")
except ValueError:
    _MAX_TOKENS = 1024


def load_prompts(*, agent_kind: str | None = None, max_tokens: int | None = None) -> list[str]:
    """Load-test prompts. Super 120B calls web_search/skill_manage unless told not to."""
    kind = (
        agent_kind
        if agent_kind is not None
        else (os.environ.get("V1_AGENT_KIND") or "hermes")
    ).strip().lower()
    tokens = _MAX_TOKENS if max_tokens is None else max_tokens
    if tokens <= 128:
        prompts = [
            "In one sentence, what is Kubernetes HPA?",
            "In one sentence, what is GPU utilization?",
            "In one sentence, what is vLLM?",
        ]
    elif kind == "hermes":
        # Super 120B at INFLIGHT=4 queued 40 unbounded answers; 17 hits
        # timed out after 300s and completed chats fell from 54 to 42.
        prompts = [
            "In eight sentences, explain Kubernetes HPA and GPU autoscaling.",
            "In eight sentences, summarize transformer inference on NVIDIA GPUs.",
            "In eight sentences, describe how vLLM batches concurrent chat requests.",
        ]
    else:
        prompts = [
            "Explain Kubernetes HPA and GPU autoscaling in detail with examples.",
            "Write a long summary of transformer inference on NVIDIA GPUs.",
            "Describe how vLLM serves models and batches concurrent chat requests.",
        ]
    # llama3.2:3b emits ask_user/msg tool JSON. Super 120B calls web_search and
    # skill_manage; isolated sandboxes fail those tools and Fabric reports
    # hermes_reported_failure with no tokens (6b user-0008 turn 0).
    if kind in ("openclaw", "hermes"):
        prompts = [
            prompt if prompt.startswith("Do not use tools.") else f"Do not use tools. {prompt}"
            for prompt in prompts
        ]
    return prompts


PROMPTS = load_prompts()


def sandbox_name(prefix: str, user_id: int) -> str:
    return f"{prefix}{user_id:04d}"


def _chat_pause_sec() -> float:
    raw = os.environ.get("E2E_CHAT_PAUSE_SEC")
    if raw is None or raw == "":
        return 0.0
    try:
        return max(0.0, float(raw))
    except ValueError:
        return 0.0


async def _stagger_user_start(user_id: int, stop_event: asyncio.Event) -> None:
    raw = os.environ.get("E2E_USER_STAGGER_SEC")
    if raw is None or raw == "":
        per_user = 0.0
    else:
        try:
            per_user = max(0.0, float(raw))
        except ValueError:
            per_user = 0.0
    delay = per_user * user_id
    if delay <= 0:
        return
    try:
        await asyncio.wait_for(stop_event.wait(), timeout=delay)
    except asyncio.TimeoutError:
        return


def _hpa_metric() -> str:
    return (os.environ.get("HPA_METRIC") or "").strip()


def _hpa_common(command: str) -> None:
    script = shlex.quote(str(_SCRIPT_DIR / "hpa-common.sh"))
    subprocess.run(["bash", "-c", f"source {script} && {command}"], check=False)


def set_dcgm_peak_window(secs: int, omit_zeros: bool) -> None:
    omit = "1" if omit_zeros else "0"
    _hpa_common(f"hpa_common_set_dcgm_peak_window {int(secs)} {omit}")


def wait_idle_gpu_pods(namespace: str, name: str, timeout_sec: int = 300) -> None:
    _hpa_common(
        "hpa_common_wait_idle_gpu_pods "
        f"{shlex.quote(namespace)} {shlex.quote(name)} {int(timeout_sec)}"
    )


def read_hpa(namespace: str, name: str) -> tuple[int, int]:
    try:
        raw = subprocess.check_output(
            [
                "kubectl",
                "get",
                "hpa",
                name,
                "-n",
                namespace,
                "-o",
                "jsonpath={.status.currentReplicas} {.status.desiredReplicas}",
            ],
            text=True,
            timeout=10,
        )
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, FileNotFoundError):
        return 0, 0
    parts = raw.split()
    current = int(parts[0]) if parts and parts[0].isdigit() else 0
    desired = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
    return current, desired


def read_ready_replicas(namespace: str, name: str) -> int:
    """Deployment Ready replicas. HPA current/desired can rise before a new pod is Ready."""
    try:
        raw = subprocess.check_output(
            [
                "kubectl",
                "get",
                "deploy",
                name,
                "-n",
                namespace,
                "-o",
                "jsonpath={.status.readyReplicas}",
            ],
            text=True,
            timeout=10,
        )
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired, FileNotFoundError):
        return 0
    token = raw.strip()
    return int(token) if token.isdigit() else 0


def prompt_timeout_sec(env: Mapping[str, str] | None = None) -> int:
    """Seconds the load client waits on one fabric-agent-ctl invoke.

    0 means wait until the invoke process exits. A 300s kubectl-exec
    timeout classified Super 120B 6b INFLIGHT=4 turns as errors while
    Fabric still ran.
    """
    source = os.environ if env is None else env
    raw = source.get("E2E_PROMPT_TIMEOUT_SEC")
    if raw is None or raw == "":
        return 0
    try:
        value = int(raw)
    except ValueError:
        return 0
    return value if value >= 0 else 0


def hpa_stop_new_chats_at(target: int) -> int:
    """Hold load until this many replicas are Ready, then stop after HOLD_SEC."""
    return max(1, int(target))


def hpa_replicas_reached_target(current: int, desired: int, target: int) -> bool:
    """True when HPA current or desired replicas reached the demo target. 0/0 is a failed poll."""
    return max(current, desired) >= target


def hpa_should_stop_new_chats(
    current: int, desired: int, target: int, ready: int = 0
) -> bool:
    """True when Ready replicas reached the HPA target. 0/0 does not stop.

    Current or desired can hit the target while a new pod is still starting.
    Keep sending until Ready catches up so that replica can take traffic.
    """
    del current, desired
    if ready < 1:
        return False
    return ready >= hpa_stop_new_chats_at(target)


def hpa_hold_load_message(target: int, hold_sec: float = 0.0) -> str:
    n = hpa_stop_new_chats_at(target)
    noun = "replica" if n == 1 else "replicas"
    wait = int(hold_sec) if hold_sec > 0 else 0
    return f"[load] {n} {noun} Ready — hold {wait}s then stop new chats"


def should_stop_after_hold(
    at_target: bool,
    hold_sec: float,
    at_max_since: float | None,
    now: float,
) -> tuple[bool, float | None]:
    """After Ready hits the target, wait hold_sec from the client, then stop.

    The demo default is 180s (3 minutes). That hold is only for this short
    demo. You do not need it in practice.
    """
    if not at_target:
        return False, None
    since = now if at_max_since is None else at_max_since
    wait = hold_sec if hold_sec > 0 else 0.0
    return (now - since) >= wait, since


def hpa_poll_tick(
    current: int,
    desired: int,
    ready: int,
    target: int,
    hold_sec: float,
    at_max_since: float | None,
    now: float,
    hold_announced: bool,
) -> tuple[bool, float | None, bool, list[str]]:
    """One HPA poll: hold load at Ready, then stop new chats after hold_sec.

    Returns (stop_load, at_max_since, hold_announced, messages).
    """
    messages: list[str] = []
    at_hold = hpa_should_stop_new_chats(current, desired, target, ready)
    if at_hold and not hold_announced:
        hold_announced = True
        messages.append(hpa_hold_load_message(target, hold_sec))
    stop, at_max_since = should_stop_after_hold(at_hold, hold_sec, at_max_since, now)
    if stop:
        wait = int(hold_sec) if hold_sec > 0 else 0
        n = hpa_stop_new_chats_at(target)
        messages.append(f"[load] held {n} Ready for {wait}s; stopping new chats")
    return stop, at_max_since, hold_announced, messages


SANDBOX_NS = os.environ.get("V1_NAMESPACE", "nemoclaw-v1-gpu-autoscaling")

_PAIRINGS = {
    "openclaw": "ollama",
    "hermes": "vllm",
    "deepagents": "nim",
}
_RUNTIME_TO_AGENT = {runtime: agent for agent, runtime in _PAIRINGS.items()}


def agent_kind(kind: str | None = None) -> str:
    raw = (kind if kind is not None else os.environ.get("V1_AGENT_KIND") or "hermes").strip().lower()
    return raw if raw in _PAIRINGS else "hermes"


def inference_runtime(kind: str | None = None, runtime: str | None = None) -> str:
    raw = (runtime if runtime is not None else os.environ.get("INFERENCE_RUNTIME") or "").strip().lower()
    if raw in _RUNTIME_TO_AGENT:
        return raw
    return _PAIRINGS[agent_kind(kind)]


def pairing_label(kind: str | None = None, runtime: str | None = None) -> str:
    agent = agent_kind(kind)
    gpu = inference_runtime(kind=agent, runtime=runtime)
    return f"{agent} + {gpu}"


def print_load_header(users: int, inflight_start: int = 1, inflight_per_user: int = 1) -> None:
    del inflight_start, inflight_per_user
    print("=" * 70)
    print(f"  {pairing_label()}")
    print(f"  {users} end users → {users} agents (1:1)")
    print("  Each user sends chats to that user's sandbox.")
    print("  One live invoke per sandbox; more sandboxes add GPU concurrency.")
    print("=" * 70)


def stop_sandbox_chats(prefix: str, users: int) -> None:
    """Nothing to stop: each fabric-agent-ctl invoke ends with its own timeout."""
    return


def estimate_tokens(text: str) -> int:
    """Reply-length estimate (~4 chars/token). Not the runtime's own usage count."""
    if not text or not str(text).strip():
        return 0
    return max(1, len(str(text)) // 4)


def print_chat_table(
    results: list[dict[str, object]],
    duration_sec: int,
    inflight_start: int = 1,
    inflight_per_user: int = 1,
) -> None:
    del inflight_start, inflight_per_user
    rows: list[tuple[int, int, int, int]] = []
    for item in results:
        user_id = int(item.get("user_id") or 0)
        chats_ok = int(item.get("ok") or 0)
        chats_err = int(item.get("err") or 0)
        tokens = int(item.get("tokens") or 0)
        rows.append((user_id, chats_ok, chats_err, tokens))
    rows.sort(key=lambda row: row[0])
    all_err_zero = all(err == 0 for _, _, err, _tok in rows)
    err_note = "every sandbox returned replies with err=0" if all_err_zero else "per-user chat counts"
    del duration_sec
    print(
        f"After HPA scaled up and back to 1 (one live invoke per sandbox). {err_note}."
    )
    print("est. tokens ≈ reply length / 4 (not the runtime usage count).")
    print("")
    print(f"{'User':<8} {'Sandbox':<12} {'Successful chats':>16} {'err':>6} {'est. tokens':>12}")
    print(f"{'-' * 8} {'-' * 12} {'-' * 16} {'-' * 6} {'-' * 12}")
    total_ok = total_err = total_tok = 0
    for user_id, chats_ok, chats_err, tokens in rows:
        total_ok += chats_ok
        total_err += chats_err
        total_tok += tokens
        print(
            f"{'user ' + str(user_id):<8} {'sandbox ' + str(user_id):<12} "
            f"{chats_ok:>16} {chats_err:>6} {tokens:>12}"
        )
    print(f"{'-' * 8} {'-' * 12} {'-' * 16} {'-' * 6} {'-' * 12}")
    print(f"{'total':<8} {'':<12} {total_ok:>16} {total_err:>6} {total_tok:>12}")
    print("")
    print(
        "Path in use: user → kubectl exec (development-profile bypass) → "
        f"fabric-agent-ctl invoke ({pairing_label()} in a v1 sandbox) → "
        "GPU chart Service /v1 (Envoy / metrics-proxy)."
    )


async def terminate_proc(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is not None:
        return
    proc.terminate()
    try:
        await asyncio.wait_for(proc.wait(), timeout=20)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()


def inference_model() -> str:
    """Chart vLLM id. Do not use hermes config set; that drifts the sealed hash."""
    model = os.environ.get(
        "INFERENCE_MODEL", "nvidia/NVIDIA-Nemotron-3-Nano-4B-FP8"
    ).strip()
    if not model or model.startswith("-"):
        raise SystemExit("INFERENCE_MODEL is missing or looks like a flag")
    return model


_RUNTIME_IDS: dict[str, str] | None = None


def runtime_ids() -> dict[str, str]:
    """Pod name (<workspace>--<sandbox>) -> Fabric runtime id, from the nemoclaw state directory."""
    global _RUNTIME_IDS
    if _RUNTIME_IDS is None:
        state_dir = os.environ.get("NEMOCLAW_V1_STATE_DIR")
        if not state_dir:
            raise SystemExit("Set NEMOCLAW_V1_STATE_DIR to the nemoclaw apply state directory")
        data = json.loads((Path(state_dir) / "terraform.tfstate").read_text())
        ids: dict[str, str] = {}
        for res in data.get("resources", []):
            if res.get("type") != "fabric_agent":
                continue
            for inst in res.get("instances", []):
                attrs = inst["attributes"]
                sb = attrs.get("sandbox") or {}
                if sb.get("name") and sb.get("workspace") and attrs.get("runtime_id"):
                    ids[f"{sb['workspace']}--{sb['name']}"] = attrs["runtime_id"]
        _RUNTIME_IDS = ids
    return _RUNTIME_IDS


def _reply_text(output: dict) -> str:
    """Agent answer from a Fabric invoke result. Adapters name the field differently."""
    for key in ("response", "final_response", "output_text", "text", "answer"):
        value = output.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    for message in reversed(output.get("messages") or []):
        if isinstance(message, dict) and message.get("role") == "assistant":
            content = message.get("content")
            if isinstance(content, str) and content.strip():
                return content.strip()
    return ""


def invoke_error_detail(reply: dict[str, object]) -> str:
    """Human-readable Fabric/Hermes failure. Do not return only output_keys."""
    result = reply.get("result") if isinstance(reply.get("result"), dict) else {}
    output = result.get("output") if isinstance(result.get("output"), dict) else {}
    err = reply.get("error") if isinstance(reply.get("error"), dict) else {}
    if not err:
        err = result.get("error") if isinstance(result.get("error"), dict) else {}
    parts = [
        f"fabric status={reply.get('status')} result_status={result.get('status')} "
        f"code={err.get('code')} stage={err.get('stage')}"
    ]
    message = err.get("message")
    if isinstance(message, str) and message.strip():
        parts.append(f"message={message.strip()[:240]}")
    for key in ("adapter_stdout", "response"):
        value = output.get(key)
        if isinstance(value, str) and value.strip():
            parts.append(f"{key}={value.strip()[:240]}")
    return " ".join(parts)


def session_recovery_required(detail: str) -> bool:
    """True when Fabric refuses --input until acknowledge_recovery."""
    return "session_recovery_required" in detail


def empty_agent_response(detail: str) -> bool:
    """True when Fabric succeeded but returned no usable reply text."""
    return detail == "empty or incomplete agent response"


def openclaw_invalid_response(detail: str) -> bool:
    """True when Fabric could not parse the OpenClaw Gateway stream."""
    return "openclaw_invalid_response" in detail


def runtime_unavailable(detail: str) -> bool:
    """True when Fabric has no live runtime for this sandbox."""
    return "runtime_unavailable" in detail


def _agent_kind() -> str:
    return (os.environ.get("V1_AGENT_KIND") or "hermes").strip().lower()


_FABRIC_START_CONFIGS: dict[str, str] | None = None


def fabric_start_config(sandbox: str) -> str:
    """Fabric --config JSON for this sandbox from the apply state directory."""
    if _FABRIC_START_CONFIGS is not None:
        return _FABRIC_START_CONFIGS.get(sandbox) or ""
    state_dir = os.environ.get("NEMOCLAW_V1_STATE_DIR")
    if not state_dir:
        return ""
    state_path = Path(state_dir) / "terraform.tfstate"
    if not state_path.is_file():
        return ""
    user = sandbox.rsplit("--", 1)[-1]
    data = json.loads(state_path.read_text())
    for res in data.get("resources", []):
        if res.get("type") != "terraform_data" or res.get("name") != f"agent_{user}":
            continue
        for inst in res.get("instances") or []:
            value = ((inst.get("attributes") or {}).get("input") or {}).get("value")
            if isinstance(value, str) and value.strip():
                return value
    return ""


_SANDBOX_INVOKE_LOCKS: dict[str, asyncio.Lock] = {}


def _sandbox_invoke_lock(sandbox: str) -> asyncio.Lock:
    lock = _SANDBOX_INVOKE_LOCKS.get(sandbox)
    if lock is None:
        lock = asyncio.Lock()
        _SANDBOX_INVOKE_LOCKS[sandbox] = lock
    return lock


async def fabric_invoke(
    sandbox: str,
    prompt: str,
    timeout_sec: int,
    *,
    acknowledge_recovery: bool = False,
) -> tuple[bool, str]:
    """One fabric-agent-ctl invoke. Recovery uses --request with acknowledge_recovery."""
    kubectl = shutil.which("kubectl")
    if not kubectl:
        return False, "kubectl is not on PATH"
    runtime_id = runtime_ids().get(sandbox)
    if not runtime_id:
        return False, f"no Fabric runtime id for {sandbox} in the state directory"
    agent = os.environ.get("V1_AGENT_NAME", "assistant")
    if acknowledge_recovery:
        mode_flag = "--request"
        payload = json.dumps({"input": prompt, "acknowledge_recovery": True}).encode()
    else:
        mode_flag = "--input"
        payload = json.dumps(prompt).encode()
    proc = await asyncio.create_subprocess_exec(
        kubectl, "exec", "-i", "-n", SANDBOX_NS, sandbox, "-c", "agent", "--",
        "/opt/fabric/bin/fabric-agent-ctl", "invoke",
        "--agent", agent, "--runtime-id", runtime_id, mode_flag, "-",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        if timeout_sec <= 0:
            stdout_b, stderr_b = await proc.communicate(payload)
        else:
            stdout_b, stderr_b = await asyncio.wait_for(
                proc.communicate(payload), timeout=timeout_sec
            )
    except asyncio.TimeoutError:
        await terminate_proc(proc)
        return False, f"timed out after {timeout_sec}s"
    except asyncio.CancelledError:
        await terminate_proc(proc)
        raise
    stdout = stdout_b.decode("utf-8", errors="replace").strip()
    stderr = stderr_b.decode("utf-8", errors="replace").strip()
    if proc.returncode != 0 and not stdout:
        return False, stderr or f"exit {proc.returncode}"
    try:
        reply = json.loads(stdout)
    except json.JSONDecodeError:
        return False, f"unparseable fabric-agent-ctl output: {stdout[:200]}"
    result = reply.get("result") or {}
    output = result.get("output") or {}
    result_status = result.get("status")
    if reply.get("status") != "succeeded" or result_status != "succeeded":
        return False, invoke_error_detail(reply)
    text = _reply_text(output)
    if output.get("completed") is False or not text:
        return False, "empty or incomplete agent response"
    return True, text


async def fabric_start(sandbox: str, timeout_sec: int) -> tuple[bool, str]:
    """Start a Fabric runtime and record its id. OpenClaw recovery only."""
    kubectl = shutil.which("kubectl")
    if not kubectl:
        return False, "kubectl is not on PATH"
    config = fabric_start_config(sandbox)
    if not config:
        return False, f"no Fabric start config for {sandbox} in the state directory"
    agent = os.environ.get("V1_AGENT_NAME", "assistant")
    proc = await asyncio.create_subprocess_exec(
        kubectl, "exec", "-i", "-n", SANDBOX_NS, sandbox, "-c", "agent", "--",
        "/opt/fabric/bin/fabric-agent-ctl", "start",
        "--agent", agent, "--config", "-",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    payload = config.encode()
    try:
        if timeout_sec <= 0:
            stdout_b, stderr_b = await proc.communicate(payload)
        else:
            stdout_b, stderr_b = await asyncio.wait_for(
                proc.communicate(payload), timeout=timeout_sec
            )
    except asyncio.TimeoutError:
        await terminate_proc(proc)
        return False, f"fabric-agent-ctl start timed out after {timeout_sec}s"
    except asyncio.CancelledError:
        await terminate_proc(proc)
        raise
    stdout = stdout_b.decode("utf-8", errors="replace").strip()
    stderr = stderr_b.decode("utf-8", errors="replace").strip()
    if proc.returncode != 0 and not stdout:
        return False, stderr or f"start exit {proc.returncode}"
    try:
        reply = json.loads(stdout)
    except json.JSONDecodeError:
        return False, f"unparseable fabric-agent-ctl start output: {stdout[:200]}"
    if reply.get("status") != "succeeded":
        return False, invoke_error_detail(reply) if isinstance(reply, dict) else stdout[:200]
    result = reply.get("result") if isinstance(reply.get("result"), dict) else {}
    runtime_id = result.get("runtime_id")
    if not isinstance(runtime_id, str) or not runtime_id.strip():
        return False, f"fabric-agent-ctl start omitted runtime_id: {stdout[:200]}"
    runtime_ids()[sandbox] = runtime_id.strip()
    return True, runtime_id.strip()


async def fabric_stop(sandbox: str, timeout_sec: int) -> None:
    """Stop the recorded Fabric runtime so a later start can take keep_state."""
    kubectl = shutil.which("kubectl")
    runtime_id = runtime_ids().get(sandbox)
    if not kubectl or not runtime_id:
        return
    agent = os.environ.get("V1_AGENT_NAME", "assistant")
    proc = await asyncio.create_subprocess_exec(
        kubectl, "exec", "-i", "-n", SANDBOX_NS, sandbox, "-c", "agent", "--",
        "/opt/fabric/bin/fabric-agent-ctl", "stop",
        "--agent", agent, "--runtime-id", runtime_id,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        if timeout_sec <= 0:
            await proc.communicate(b"")
        else:
            await asyncio.wait_for(proc.communicate(b""), timeout=timeout_sec)
    except asyncio.TimeoutError:
        await terminate_proc(proc)
    except asyncio.CancelledError:
        await terminate_proc(proc)
        raise


SESSION_RECOVERY_ATTEMPTS = 4


async def _acknowledge_session_recovery(
    sandbox: str, prompt: str, timeout_sec: int
) -> tuple[bool, str]:
    last_detail = ""
    for _ in range(SESSION_RECOVERY_ATTEMPTS):
        acked, ack_detail = await fabric_invoke(
            sandbox, "Continue.", timeout_sec, acknowledge_recovery=True
        )
        last_detail = ack_detail
        if not acked and session_recovery_required(ack_detail):
            continue
        if not acked:
            return False, ack_detail
        success, detail = await fabric_invoke(sandbox, prompt, timeout_sec)
        if success:
            return True, detail
        last_detail = detail
        if session_recovery_required(detail):
            continue
        if empty_agent_response(detail):
            return await fabric_invoke(sandbox, prompt, timeout_sec)
        return False, detail
    return False, last_detail


async def _recover_openclaw_runtime(
    sandbox: str, prompt: str, timeout_sec: int
) -> tuple[bool, str]:
    await fabric_stop(sandbox, timeout_sec)
    started, _start_detail = await fabric_start(sandbox, timeout_sec)
    if not started:
        return await fabric_invoke(sandbox, prompt, timeout_sec)
    return await fabric_invoke(sandbox, prompt, timeout_sec)


async def send_user_query(sandbox: str, prompt: str, timeout_sec: int) -> tuple[bool, str]:
    """One end-user turn: prompt goes to the sandbox Hermes agent through Fabric.

    Hermes keeps one native conversation. Overlapping invokes on the same
    sandbox leave a turn unfinished and then return session_recovery_required.
    Run one invoke at a time per sandbox so each chat finishes. Distinct
    sandboxes may overlap.

    If Fabric still returns session_recovery_required, acknowledge recovery with
    --request {"input": "Continue.", "acknowledge_recovery": true}, then send
    the original prompt on --input. Keep acknowledging while Fabric still
    returns session_recovery_required so that turn completes instead of
    counting as an error. If Fabric succeeds with an empty or incomplete
    reply, retry the original prompt once with --input.

    OpenClaw 6a: a truncated Gateway stream is openclaw_invalid_response, then
    Fabric stops the runtime. Retry the prompt once. If the runtime is gone,
    start a new one from the apply state directory and send the prompt again.
    """
    async with _sandbox_invoke_lock(sandbox):
        success, detail = await fabric_invoke(sandbox, prompt, timeout_sec)
        if success:
            return True, detail
        if session_recovery_required(detail):
            return await _acknowledge_session_recovery(sandbox, prompt, timeout_sec)
        if empty_agent_response(detail):
            return await fabric_invoke(sandbox, prompt, timeout_sec)
        if _agent_kind() != "openclaw":
            return False, detail
        if openclaw_invalid_response(detail):
            success, detail = await fabric_invoke(sandbox, prompt, timeout_sec)
            if success:
                return True, detail
            if session_recovery_required(detail):
                return await _acknowledge_session_recovery(sandbox, prompt, timeout_sec)
        if runtime_unavailable(detail):
            return await _recover_openclaw_runtime(sandbox, prompt, timeout_sec)
        return False, detail


async def simulate_user(
    user_id: int,
    prefix: str,
    inflight: int,
    inflight_start: int,
    duration_sec: int,
    timeout_sec: int,
    stop_event: asyncio.Event,
    log_path: Path,
) -> dict[str, object]:
    """Queue up to `inflight` chats per user. One live invoke per sandbox."""
    await _stagger_user_start(user_id, stop_event)
    if stop_event.is_set():
        return {"user_id": user_id, "sandbox": sandbox_name(prefix, user_id), "ok": 0, "err": 0, "chats_ok": 0, "chats_err": 0}
    sandbox = sandbox_name(prefix, user_id)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    ok = 0
    err = 0
    tokens = 0
    started = time.monotonic()
    end = started + duration_sec
    escalate_at = started + 15
    turn = 0
    last_log = started
    log_handle = log_path.open("w")

    async def one_turn(turn_id: int) -> None:
        nonlocal ok, err, tokens, last_log, runtime_gone
        if stop_event.is_set():
            return
        prompt = PROMPTS[(user_id + turn_id) % len(PROMPTS)]
        success, detail = await send_user_query(sandbox, prompt, timeout_sec)
        if success:
            ok += 1
            ntok = estimate_tokens(detail)
            tokens += ntok
            log_handle.write(f"ok turn={turn_id} tokens={ntok}\n")
        else:
            err += 1
            log_handle.write(f"err turn={turn_id} {detail}\n")
            print(f"[user {user_id} sandbox {user_id}] turn {turn_id} error: {detail}", file=sys.stderr)
            if "runtime_unavailable" in detail:
                runtime_gone = True
        now = time.monotonic()
        if now - last_log >= 15:
            print(
                f"[user {user_id} sandbox {user_id}] ok={ok} err={err} tokens={tokens}",
                flush=True,
            )
            last_log = now
        log_handle.flush()
        timeline.note_user(user_id, ok, err, tokens)
        pause = _chat_pause_sec()
        if pause > 0 and not stop_event.is_set():
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=pause)
            except asyncio.TimeoutError:
                pass  # Pause elapsed; stop_event was not set.

    pending: set[asyncio.Task[None]] = set()
    runtime_gone = False
    try:
        while time.monotonic() < end and not stop_event.is_set() and not runtime_gone:
            cap = inflight if time.monotonic() >= escalate_at else inflight_start
            while (
                len(pending) < cap
                and time.monotonic() < end
                and not stop_event.is_set()
                and not runtime_gone
            ):
                pending.add(asyncio.create_task(one_turn(turn)))
                turn += 1
            if not pending:
                break
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                exc = task.exception() if not task.cancelled() else None
                if exc is not None:
                    err += 1
                    print(
                        f"[user {user_id} sandbox {user_id}] {type(exc).__name__}: {exc}",
                        file=sys.stderr,
                    )
    finally:
        # Already-sent hermes -z must finish before any pkill.
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
            pending.clear()
        log_handle.write(f"ok={ok} err={err} tokens={tokens}\n")
        log_handle.close()
    return {
        "user_id": user_id,
        "sandbox": sandbox,
        "ok": ok,
        "err": err,
        "tokens": tokens,
        "turns": turn,
        "duration": time.monotonic() - started,
        "log": str(log_path),
    }


async def run_test(args: argparse.Namespace) -> int:
    output_dir = Path(args.output)
    output_dir.mkdir(parents=True, exist_ok=True)
    logs_dir = output_dir / "sandbox-logs"
    stop_load = asyncio.Event()
    hpa_rows: list[dict[str, object]] = []
    max_replicas = 0
    reached_target = False

    print_load_header(args.users, args.inflight_start, args.inflight_per_user)
    stop_sandbox_chats(args.prefix, args.users)

    try:
        pinned_tokens = int(os.environ.get("MAX_TOKENS") or "64")
    except ValueError:
        pinned_tokens = 64
    print(
        f"[load] max_tokens={pinned_tokens} one invoke per sandbox",
        flush=True,
    )

    async def poll_hpa() -> None:
        nonlocal max_replicas, reached_target
        hold_announced = False
        waiting_announced = False
        at_max_since: float | None = None
        while not stop_load.is_set():
            current, desired = await asyncio.to_thread(read_hpa, args.hpa_namespace, args.hpa_name)
            ready = await asyncio.to_thread(
                read_ready_replicas, args.hpa_namespace, args.hpa_name
            )
            max_replicas = max(max_replicas, current, desired, ready)
            hpa_rows.append(
                {
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                    "current_replicas": current,
                    "desired_replicas": desired,
                }
            )
            if ready >= args.target_pods:
                reached_target = True
            if (
                hpa_replicas_reached_target(current, desired, args.target_pods)
                and ready < args.target_pods
                and not waiting_announced
            ):
                waiting_announced = True
                print(
                    f"[load] HPA wants {args.target_pods} replicas; {ready} Ready — "
                    "keep sending until the new replica is Ready",
                    flush=True,
                )
            stop_now, at_max_since, hold_announced, messages = hpa_poll_tick(
                current,
                desired,
                ready,
                args.target_pods,
                args.hold_sec,
                at_max_since,
                time.monotonic(),
                hold_announced,
            )
            for line in messages:
                print(line, flush=True)
            if stop_now:
                stop_load.set()
                break
            try:
                await asyncio.wait_for(stop_load.wait(), timeout=args.hpa_poll_sec)
            except asyncio.TimeoutError:
                continue

    poll_task = asyncio.create_task(poll_hpa())
    timeline.reset_counts()
    client_log = output_dir / "client-timeline.jsonl"
    client_log.write_text("")

    def write_client_tick() -> None:
        timeline.write_client(
            client_log,
            max_tokens=pinned_tokens,
            inflight=args.inflight_per_user,
            users=timeline.rows_for_users(args.users, args.user_offset),
        )

    timeline_task = asyncio.create_task(timeline.tick_until(stop_load, write_client_tick))
    user_tasks = [
        asyncio.create_task(
            simulate_user(
                user_id=i,
                prefix=args.prefix,
                inflight=args.inflight_per_user,
                inflight_start=args.inflight_start,
                duration_sec=args.duration,
                timeout_sec=args.timeout,
                stop_event=stop_load,
                log_path=logs_dir / f"{sandbox_name(args.prefix, i)}.log",
            )
        )
        for i in range(args.user_offset, args.user_offset + args.users)
    ]

    deadline = time.monotonic() + args.duration + 30
    results: list[object] = []
    try:
        while True:
            if stop_load.is_set() or time.monotonic() >= deadline or all(t.done() for t in user_tasks):
                if time.monotonic() >= deadline and not stop_load.is_set():
                    print("[load] duration elapsed; stopping user queries", file=sys.stderr)
                stop_load.set()
                break
            await asyncio.sleep(1)

        results = list(await asyncio.gather(*user_tasks, return_exceptions=True))
    finally:
        stop_load.set()
        print("[load] already-sent chats finished", flush=True)
        stop_sandbox_chats(args.prefix, args.users)
        if _hpa_metric() != "latency_avg":
            print("[load] resume HPA scale-down; DCGM adapter 15s including 0%", flush=True)
            await asyncio.to_thread(
                _hpa_common,
                "hpa_common_resume_hpa_scale_down "
                f"{shlex.quote(args.hpa_namespace)} {shlex.quote(args.hpa_name)}",
            )
            await asyncio.to_thread(set_dcgm_peak_window, 15, False)
    normalized: list[dict[str, object]] = []
    for item in results:
        if isinstance(item, dict):
            normalized.append(item)
        else:
            normalized.append({"error": str(item), "ok": 0, "err": 1})
    await poll_task
    await timeline_task

    scale_down_ok = False
    for _ in range(args.scale_down_wait_loops):
        current, desired = await asyncio.to_thread(read_hpa, args.hpa_namespace, args.hpa_name)
        hpa_rows.append(
            {
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "current_replicas": current,
                "desired_replicas": desired,
            }
        )
        if current <= 1:
            scale_down_ok = True
            break
        await asyncio.sleep(15)

    await asyncio.to_thread(wait_idle_gpu_pods, args.hpa_namespace, args.hpa_name, 300)
    if _hpa_metric() != "latency_avg":
        await asyncio.to_thread(set_dcgm_peak_window, 90, True)

    csv_path = output_dir / f"hpa_{args.users}users.csv"
    with csv_path.open("w", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=["timestamp", "current_replicas", "desired_replicas"])
        writer.writeheader()
        writer.writerows(hpa_rows)

    successful = sum(int(r.get("ok") or 0) for r in normalized)
    failed = sum(int(r.get("err") or 0) for r in normalized)
    tokens = sum(int(r.get("tokens") or 0) for r in normalized)
    summary = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "path": (
            "user -> kubectl exec (development-profile bypass) -> "
            f"fabric-agent-ctl invoke -> {pairing_label()} in v1 sandbox -> "
            "GPU chart Service /v1"
        ),
        "users": args.users,
        "target_pods": args.target_pods,
        "hpa_max_replicas": max_replicas,
        "reached_target": reached_target or max_replicas >= args.target_pods,
        "scale_down_ok": scale_down_ok,
        "successful_queries": successful,
        "failed_queries": failed,
        "estimated_tokens": tokens,
        "results": normalized,
    }
    summary_path = output_dir / f"summary_{args.users}users.json"
    summary_path.write_text(json.dumps(summary, indent=2) + "\n")
    print_chat_table(normalized, args.duration, args.inflight_start, args.inflight_per_user)
    if successful < 1:
        print(
            f"No successful user→sandbox queries for {pairing_label()}.",
            file=sys.stderr,
        )
        return 1
    if not summary["reached_target"]:
        print(
            f"HPA did not keep {args.target_pods} Ready replicas under user→sandbox load.",
            file=sys.stderr,
        )
        return 1
    if not scale_down_ok:
        print("HPA did not scale down to 1 replica after user queries stopped.", file=sys.stderr)
        return 1
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Fabric load client: N users send chats into N sandboxes; pass --users"
    )
    parser.add_argument("--users", type=int, required=True)
    parser.add_argument(
        "--user-offset",
        type=int,
        default=int(os.environ.get("E2E_USER_OFFSET", "0")),
        help="First sandbox index. Sandbox user-0002 is offset 2.",
    )
    parser.add_argument("--prefix", default=os.environ.get("SANDBOX_PREFIX", ""))
    parser.add_argument("--output", default=os.environ.get("E2E_OUTPUT_DIR", "./e2e-results/hermes-v1"))
    parser.add_argument("--duration", type=int, default=int(os.environ.get("DURATION_SEC", "900")))
    parser.add_argument("--timeout", type=int, default=prompt_timeout_sec())
    parser.add_argument(
        "--inflight-per-user",
        type=int,
        default=int(os.environ.get("E2E_INFLIGHT_PER_USER", "1")),
        help="Max concurrent chats per user on the one agent in that sandbox.",
    )
    parser.add_argument(
        "--inflight-start",
        type=int,
        default=int(os.environ.get("E2E_INFLIGHT_START_PER_USER", "1")),
        help="Bootstrap concurrent chats per user before ramping",
    )
    parser.add_argument("--target-pods", type=int, default=int(os.environ.get("TARGET_PODS", "8")))
    parser.add_argument(
        "--hold-sec",
        type=float,
        default=float(os.environ.get("MAX_REPLICAS_HOLD_SEC", "0")),
        help=(
            "Seconds to keep sending after Ready hits --target-pods, then stop "
            "new chats. Set from the client as MAX_REPLICAS_HOLD_SEC."
        ),
    )
    parser.add_argument("--hpa-namespace", default=os.environ.get("NAMESPACE", "nemoclaw-gpu"))
    parser.add_argument("--hpa-name", default=os.environ.get("HPA_NAME", "nemoclaw-gpu-metrics-proxy"))
    parser.add_argument("--hpa-poll-sec", type=float, default=float(os.environ.get("SCALE_UP_POLL_SEC", "2")))
    parser.add_argument("--scale-down-wait-loops", type=int, default=int(os.environ.get("SCALE_DOWN_WAIT_LOOPS", "40")))
    args = parser.parse_args()
    if args.users < 1 or args.user_offset < 0 or args.inflight_per_user < 1 or args.inflight_start < 1:
        print("--users, --inflight-per-user, and --inflight-start must be >= 1", file=sys.stderr)
        return 2
    if args.inflight_start > args.inflight_per_user:
        args.inflight_start = args.inflight_per_user
    try:
        return asyncio.run(run_test(args))
    except KeyboardInterrupt:
        stop_sandbox_chats(args.prefix, args.users)
        return 130


if __name__ == "__main__":
    sys.exit(main())
