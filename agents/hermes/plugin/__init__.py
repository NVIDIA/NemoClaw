# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""
NemoClaw plugin for Hermes Agent.

Provides sandbox status tools, managed-tool broker patches, and quiet runtime
grounding when Hermes runs inside an OpenShell sandbox
managed by NemoClaw.

Layout: channel-specific runtime overrides live in sibling modules loaded by
register() only when that channel is configured, so a sandbox without the
channel carries none of its behavior. Today that is googlechat_adapter.py.

Runtime grounding: earlier versions injected a visible startup banner, but
Hermes TUI renders plugin-injected messages through the interrupt queue. This
plugin now uses Hermes' pre_llm_call context hook so the model sees the
NemoClaw sandbox/tool-execution topology without leaking visual noise into the
chat transcript.
"""

import atexit
import importlib.util
import inspect
import ipaddress
import json
import logging
import os
import re
import subprocess
import sys
import threading
from dataclasses import replace as dataclass_replace
from types import SimpleNamespace
from urllib.parse import urlparse, urlunparse

import yaml

_BROKER_PATCH_ATTR = "_nemoclaw_tool_gateway_broker_patch_installed"
_AUDIO_GATEWAY_PREFERENCE_PATCH_ATTR = "_nemoclaw_audio_gateway_preference_patch_installed"
_TRANSCRIPTION_GATEWAY_PATCH_ATTR = "_nemoclaw_transcription_gateway_patch_installed"
_FAL_QUEUE_HANDLE_PATCH_ATTR = "_nemoclaw_fal_queue_handle_patch_installed"
_FIRECRAWL_PATH_PATCH_ATTR = "_nemoclaw_firecrawl_path_patch_installed"
_URL_SAFETY_PATCH_ATTR = "_nemoclaw_broker_url_safety_patch_installed"
_BROWSER_CDP_TUNNEL_PATCH_ATTR = "_nemoclaw_browser_use_cdp_tunnel_patch_installed"
_BROWSER_SESSION_STATE_PATCH_ATTR = "_nemoclaw_browser_use_session_state_patch_installed"
_MESSAGING_RESPONSE_PATCH_ATTR = "_nemoclaw_messaging_response_patch_installed"
_BROWSER_USE_CDP_TUNNELS = {}

_CONNECTOR_SOURCE_BOUNDARIES = {}
_CONNECTOR_SOURCE_BOUNDARIES_LOCK = threading.RLock()
_CONNECTOR_DISCOVERY_TOOLS = frozenset({"tool_search", "tool_describe"})
_MCP_TOOL_NAME_RE = re.compile(r"^mcp__(?P<server>.+?)__", flags=re.IGNORECASE)

_TOOL_GATEWAY_URL_ENV = {
    "firecrawl": "FIRECRAWL_GATEWAY_URL",
    "fal-queue": "FAL_QUEUE_GATEWAY_URL",
    "openai-audio": "OPENAI_AUDIO_GATEWAY_URL",
    "browser-use": "BROWSER_USE_GATEWAY_URL",
    "modal": "MODAL_GATEWAY_URL",
}
_TOOL_GATEWAY_REFRESH_TOKEN_ENV = "NEMOCLAW_HERMES_TOOL_GATEWAY_REFRESH_TOKEN"
_LEGACY_TOOL_GATEWAY_USER_TOKEN_ENV = "TOOL_GATEWAY_USER_TOKEN"

_NEMOCLAW_CONTEXT_KEYWORDS = (
    "browser",
    "config",
    "discord",
    "environment",
    "gateway",
    "hermes",
    "host",
    "logs",
    "modal",
    "nemoclaw",
    "openshell",
    "sandbox",
    "skill",
    "slack",
    "status",
    "telegram",
    "tool",
    "where am i",
    "whoami",
)

_MESSAGING_PLATFORMS = (
    "telegram",
    "discord",
    "slack",
    "whatsapp",
    "signal",
    "sms",
    "email",
    "matrix",
    "mattermost",
    "dingtalk",
    "feishu",
    "wecom",
    "wecom_callback",
    "weixin",
    "qqbot",
    "yuanbao",
    "webhook",
    "google_chat",
)
_RAW_MESSAGING_TOOL_RE = re.compile(
    r"^\s*send_message\s*:\s*(?P<body>.+?)\s*$",
    flags=re.IGNORECASE | re.DOTALL,
)
_RAW_MESSAGING_TARGET_RE = re.compile(
    r"^(?:to\s+)?(?P<platform>"
    + "|".join(re.escape(platform) for platform in _MESSAGING_PLATFORMS)
    + r")\s*:\s*(?P<message>.+)$",
    flags=re.IGNORECASE | re.DOTALL,
)

_BROKER_ALWAYS_BLOCKED_HOSTNAMES = {
    "localhost",
    "metadata.google.internal",
    "metadata.goog",
}
_BROKER_ALWAYS_BLOCKED_SUFFIXES = (
    ".internal",
    ".lan",
    ".local",
    ".localhost",
)
_BROKER_ALWAYS_BLOCKED_IPS = {
    ipaddress.ip_address("169.254.169.254"),
    ipaddress.ip_address("169.254.170.2"),
    ipaddress.ip_address("169.254.169.253"),
    ipaddress.ip_address("fd00:ec2::254"),
    ipaddress.ip_address("100.100.100.200"),
}
_BROKER_CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")


def _get_env_value(key, default=None):
    """Read env from os.environ, then Hermes' dotenv-aware config loader."""
    value = os.getenv(key)
    if value is not None:
        return value

    try:
        from hermes_cli.config import get_env_value

        value = get_env_value(key)
        if value is not None:
            return value
    except Exception:
        # Hermes may load this plugin before hermes_cli.config is importable.
        pass

    env_paths = []
    hermes_home = os.getenv("HERMES_HOME")
    if hermes_home:
        env_paths.append(os.path.join(hermes_home, ".env"))
    env_paths.extend(
        [
            "/sandbox/.hermes/.env",
            os.path.expanduser("~/.hermes/.env"),
        ],
    )

    for env_path in env_paths:
        if not env_path or not os.path.exists(env_path):
            continue
        try:
            with open(env_path, encoding="utf-8") as f:
                for line in f:
                    stripped = line.strip()
                    if not stripped or stripped.startswith("#") or "=" not in stripped:
                        continue
                    name, raw = stripped.split("=", 1)
                    if name == key:
                        return raw.strip().strip('"').strip("'")
        except Exception:
            continue

    return default


def _load_hermes_dotenv():
    """Populate os.environ from Hermes .env when this plugin is loaded cold."""
    try:
        from hermes_cli.env_loader import load_hermes_dotenv

        hermes_home = os.getenv("HERMES_HOME") or "/sandbox/.hermes"
        load_hermes_dotenv(hermes_home=hermes_home)
    except Exception:
        # Runtime env still works when Hermes' optional dotenv loader is absent.
        pass


def _broker_mode_enabled():
    return _get_env_value("NEMOCLAW_HERMES_TOOL_GATEWAY_BROKER") == "1"


def _broker_gateway_url(vendor):
    """Resolve a managed tool gateway URL without requiring sandbox OAuth."""
    vendor = str(vendor or "").strip()
    env_key = _TOOL_GATEWAY_URL_ENV.get(vendor, f"{vendor.upper().replace('-', '_')}_GATEWAY_URL")
    explicit = (_get_env_value(env_key, "") or "").strip().rstrip("/")
    if explicit:
        return explicit

    scheme = (_get_env_value("TOOL_GATEWAY_SCHEME", "https") or "https").strip().lower()
    if scheme not in {"http", "https"}:
        scheme = "https"
    domain = (_get_env_value("TOOL_GATEWAY_DOMAIN", "") or "").strip().strip("/")
    if domain:
        return f"{scheme}://{vendor}-gateway.{domain}"
    return f"{scheme}://{vendor}-gateway.nousresearch.com"


def _broker_user_token():
    refresh_placeholder = _get_env_value(_TOOL_GATEWAY_REFRESH_TOKEN_ENV, "")
    if isinstance(refresh_placeholder, str) and refresh_placeholder.strip():
        return refresh_placeholder.strip()

    legacy_placeholder = _get_env_value(_LEGACY_TOOL_GATEWAY_USER_TOKEN_ENV, "")
    if (
        isinstance(legacy_placeholder, str)
        and legacy_placeholder.strip().startswith("openshell:resolve:env:")
    ):
        return legacy_placeholder.strip()

    return f"openshell:resolve:env:{_TOOL_GATEWAY_REFRESH_TOKEN_ENV}"


def _broker_resolve_managed_tool_gateway(vendor, gateway_builder=None, token_reader=None):
    if not _broker_mode_enabled():
        return None
    resolved_gateway_builder = gateway_builder or _broker_gateway_url
    resolved_token_reader = token_reader or _broker_user_token
    gateway_origin = str(resolved_gateway_builder(vendor) or "").strip().rstrip("/")
    nous_user_token = str(resolved_token_reader() or "").strip()
    if not gateway_origin or not nous_user_token:
        return None
    return SimpleNamespace(
        vendor=vendor,
        gateway_origin=gateway_origin,
        nous_user_token=nous_user_token,
        managed_mode=True,
    )


def _config_prefers_gateway(section_name):
    try:
        from hermes_cli.config import load_config

        section = (load_config() or {}).get(section_name)
        return isinstance(section, dict) and bool(section.get("use_gateway"))
    except Exception:
        return False


def _broker_safe_url(url):
    """DNS-independent URL preflight for managed gateway mode.

    Hermes' normal SSRF guard performs sandbox-local DNS resolution and fails
    closed on DNS errors. In NemoClaw broker mode the sandbox never connects to
    the target URL directly; it sends the URL to a host broker and the Nous
    managed gateway enforces upstream egress. This guard keeps cheap local
    protection for obvious metadata/private literal targets while allowing
    normal DNS hostnames through even when sandbox DNS is unavailable.
    """
    try:
        parsed = urlparse(str(url or ""))
        scheme = (parsed.scheme or "").lower()
        hostname = (parsed.hostname or "").strip().lower().rstrip(".")
        if scheme not in {"http", "https"} or not hostname:
            return False
        if hostname in _BROKER_ALWAYS_BLOCKED_HOSTNAMES or hostname.endswith(
            _BROKER_ALWAYS_BLOCKED_SUFFIXES,
        ):
            return False
        try:
            ip = ipaddress.ip_address(hostname)
        except ValueError:
            labels = hostname.split(".")
            if len(labels) < 2:
                return False
            if all(label.isdigit() for label in labels):
                return False
            return True
        if ip in _BROKER_ALWAYS_BLOCKED_IPS:
            return False
        if ip.version == 4 and ip in _BROKER_CGNAT_NETWORK:
            return False
        return not (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_reserved
            or ip.is_multicast
            or ip.is_unspecified
        )
    except Exception:
        return False


def _install_broker_url_safety_patch():
    """Avoid sandbox-DNS SSRF false negatives for brokered web/browser tools."""
    if not _broker_mode_enabled():
        return False

    patched = False
    try:
        module = __import__("tools.url_safety", fromlist=["is_safe_url"])
        if not getattr(module, _URL_SAFETY_PATCH_ATTR, False):
            module.is_safe_url = _broker_safe_url
            setattr(module, _URL_SAFETY_PATCH_ATTR, True)
            patched = True
    except Exception:
        # Some Hermes builds do not ship web URL-safety helpers.
        pass

    web_tools = sys.modules.get("tools.web_tools")
    if web_tools is not None and hasattr(web_tools, "is_safe_url"):
        setattr(web_tools, "is_safe_url", _broker_safe_url)
        patched = True

    browser_tool = sys.modules.get("tools.browser_tool")
    if browser_tool is not None and hasattr(browser_tool, "_is_safe_url"):
        setattr(browser_tool, "_is_safe_url", _broker_safe_url)
        if hasattr(browser_tool, "_allow_private_urls_resolved"):
            config = _load_hermes_config() or {}
            security = config.get("security", {}) if isinstance(config, dict) else {}
            allow_private_urls = (
                security.get("allow_private_urls") is True
                if isinstance(security, dict)
                else False
            )
            setattr(browser_tool, "_allow_private_urls_resolved", allow_private_urls)
        patched = True

    return patched


def _patch_loaded_tool_module(module_name, managed_gateway_module=None):
    module = sys.modules.get(module_name)
    if module is None:
        return False

    def _enabled():
        return True

    patched = False
    if hasattr(module, "managed_nous_tools_enabled"):
        setattr(module, "managed_nous_tools_enabled", _enabled)
        patched = True
    if hasattr(module, "build_vendor_gateway_url"):
        setattr(module, "build_vendor_gateway_url", _broker_gateway_url)
        patched = True
    if hasattr(module, "_read_nous_access_token"):
        setattr(module, "_read_nous_access_token", _broker_user_token)
        patched = True
    if hasattr(module, "resolve_managed_tool_gateway"):
        setattr(module, "resolve_managed_tool_gateway", _broker_resolve_managed_tool_gateway)
        patched = True
    return patched


def _install_audio_gateway_preference_patch():
    """Make OpenAI-audio helper imports prefer the broker in audio gateway mode.

    Hermes transcription currently checks direct OpenAI env keys before trying
    the managed OpenAI-audio gateway. NemoClaw may also need an OPENAI_API_KEY
    placeholder for a separate inference path, so the audio tools must not
    treat that placeholder as direct voice/STT auth when `stt.use_gateway` or
    `tts.use_gateway` is configured.
    """
    if not _broker_mode_enabled():
        return False

    try:
        module = __import__("tools.tool_backend_helpers", fromlist=["resolve_openai_audio_api_key"])
    except Exception:
        return False

    if not hasattr(module, "resolve_openai_audio_api_key") or getattr(
        module,
        _AUDIO_GATEWAY_PREFERENCE_PATCH_ATTR,
        False,
    ):
        return False

    original = module.resolve_openai_audio_api_key

    def resolve_openai_audio_api_key():
        if _broker_mode_enabled() and (
            _config_prefers_gateway("stt") or _config_prefers_gateway("tts")
        ):
            return ""
        return original()

    module.resolve_openai_audio_api_key = resolve_openai_audio_api_key
    setattr(module, _AUDIO_GATEWAY_PREFERENCE_PATCH_ATTR, True)
    return True


def _managed_openai_audio_client_config(resolve_managed_tool_gateway):
    managed_gateway = _broker_resolve_managed_tool_gateway("openai-audio")
    if managed_gateway is None and callable(resolve_managed_tool_gateway):
        managed_gateway = resolve_managed_tool_gateway("openai-audio")
    if managed_gateway is None:
        return None
    return (
        managed_gateway.nous_user_token,
        f"{managed_gateway.gateway_origin.rstrip('/')}/v1",
    )


def _install_transcription_gateway_patch():
    """Prefer NemoClaw's OpenAI-audio broker for Hermes transcription tools."""
    if not _broker_mode_enabled():
        return False

    try:
        module = __import__("tools.transcription_tools", fromlist=["_resolve_openai_audio_client_config"])
    except Exception:
        return False

    if not hasattr(module, "_resolve_openai_audio_client_config") or getattr(
        module,
        _TRANSCRIPTION_GATEWAY_PATCH_ATTR,
        False,
    ):
        return False

    original = module._resolve_openai_audio_client_config

    def _resolve_openai_audio_client_config():
        if _config_prefers_gateway("stt"):
            try:
                managed_config = _managed_openai_audio_client_config(
                    module.resolve_managed_tool_gateway,
                )
                if managed_config is not None:
                    return managed_config
            except Exception:
                # Fall back to Hermes' native audio config when broker config is incomplete.
                pass
        return original()

    def _has_openai_audio_backend():
        try:
            _resolve_openai_audio_client_config()
            return True
        except ValueError:
            return False

    module._resolve_openai_audio_client_config = _resolve_openai_audio_client_config
    if hasattr(module, "_has_openai_audio_backend"):
        module._has_openai_audio_backend = _has_openai_audio_backend
    setattr(module, _TRANSCRIPTION_GATEWAY_PATCH_ATTR, True)
    return True


def _rewrite_fal_queue_url(url, broker_base):
    parsed = urlparse(str(url or ""))
    broker = urlparse(str(broker_base or "").rstrip("/"))
    if not parsed.scheme or not parsed.netloc or not broker.scheme or not broker.netloc:
        return url
    if parsed.netloc == broker.netloc:
        return url
    if parsed.hostname != "fal-queue-gateway.nousresearch.com":
        return url

    broker_prefix = broker.path.rstrip("/")
    path = parsed.path or "/"
    if broker_prefix and not path.startswith(f"{broker_prefix}/"):
        path = f"{broker_prefix}{path}"
    return urlunparse((broker.scheme, broker.netloc, path, "", parsed.query, parsed.fragment))


def _replace_fal_handle_urls(handle, urls):
    try:
        return dataclass_replace(handle, **urls)
    except Exception:
        # Some handle types are not dataclasses; try constructor replacement next.
        pass

    try:
        return handle.__class__(
            request_id=handle.request_id,
            response_url=urls["response_url"],
            status_url=urls["status_url"],
            cancel_url=urls["cancel_url"],
            client=handle.client,
        )
    except Exception:
        # Fall back to in-place attribute replacement for mutable handle objects.
        pass

    for name, value in urls.items():
        try:
            object.__setattr__(handle, name, value)
        except Exception:
            return handle
    return handle


def _install_fal_queue_handle_patch():
    """Keep FAL queue polling/result URLs on NemoClaw's broker route.

    Hermes submits managed FAL jobs through the configured queue origin, but
    the gateway response can contain absolute status/result URLs for the
    upstream ``fal-queue-gateway.nousresearch.com`` host. The sandbox policy
    intentionally blocks that direct host, so rewrite returned handle URLs back
    to ``http://host.openshell.internal:11436/fal-queue/...`` before
    ``handler.get()`` starts polling.
    """
    if not _broker_mode_enabled():
        return False

    try:
        module = __import__("tools.image_generation_tool", fromlist=["_ManagedFalSyncClient"])
    except Exception:
        return False

    client_cls = getattr(module, "_ManagedFalSyncClient", None)
    if client_cls is None or getattr(client_cls, _FAL_QUEUE_HANDLE_PATCH_ATTR, False):
        return False

    original = client_cls.submit

    def submit(self, *args, **kwargs):
        handle = original(self, *args, **kwargs)
        broker_base = getattr(self, "_queue_url_format", "") or _broker_gateway_url("fal-queue")
        urls = {
            "response_url": _rewrite_fal_queue_url(
                getattr(handle, "response_url", ""),
                broker_base,
            ),
            "status_url": _rewrite_fal_queue_url(getattr(handle, "status_url", ""), broker_base),
            "cancel_url": _rewrite_fal_queue_url(getattr(handle, "cancel_url", ""), broker_base),
        }
        if (
            urls["response_url"] == getattr(handle, "response_url", None)
            and urls["status_url"] == getattr(handle, "status_url", None)
            and urls["cancel_url"] == getattr(handle, "cancel_url", None)
        ):
            return handle
        return _replace_fal_handle_urls(handle, urls)

    client_cls.submit = submit
    setattr(client_cls, _FAL_QUEUE_HANDLE_PATCH_ATTR, True)
    return True


_BROWSER_USE_CDP_TUNNEL_SCRIPT = r"""
import base64
import os
import select
import socket
import ssl
import sys
import threading
import time
from urllib.parse import urlparse

remote_url = sys.argv[1]
remote = urlparse(remote_url)
proxy = urlparse(os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or "")
if remote.scheme != "wss" or not remote.hostname or not proxy.hostname:
    raise SystemExit(2)

target_host = remote.hostname
target_port = remote.port or 443
target_path = remote.path or "/"
if remote.query:
    target_path += "?" + remote.query
proxy_port = proxy.port or 8080
idle_timeout = int(os.environ.get("NEMOCLAW_CDP_TUNNEL_IDLE_SECONDS", "600"))
last_activity = time.monotonic()


def _read_headers(sock):
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = sock.recv(65536)
        if not chunk:
            break
        data += chunk
        if len(data) > 262144:
            raise OSError("header too large")
    return data


def _connect_remote():
    raw = socket.create_connection((proxy.hostname, proxy_port), timeout=15)
    host_header = f"{target_host}:{target_port}"
    lines = [
        f"CONNECT {host_header} HTTP/1.1",
        f"Host: {host_header}",
    ]
    if proxy.username:
        user = proxy.username or ""
        password = proxy.password or ""
        token = base64.b64encode(f"{user}:{password}".encode()).decode()
        lines.append(f"Proxy-Authorization: Basic {token}")
    raw.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("ascii"))
    response = _read_headers(raw)
    first = response.split(b"\r\n", 1)[0]
    if b" 200 " not in first:
        raise OSError("proxy CONNECT failed")
    context = ssl.create_default_context()
    return context.wrap_socket(raw, server_hostname=target_host)


def _rewrite_request(data):
    header, sep, rest = data.partition(b"\r\n\r\n")
    text = header.decode("iso-8859-1")
    lines = text.split("\r\n")
    if not lines:
        raise OSError("empty request")
    first = lines[0].split(" ")
    method = first[0] if first else "GET"
    rewritten = [f"{method} {target_path} HTTP/1.1", f"Host: {target_host}"]
    for line in lines[1:]:
        lower = line.lower()
        if lower.startswith("host:"):
            continue
        rewritten.append(line)
    return ("\r\n".join(rewritten) + "\r\n\r\n").encode("iso-8859-1") + rest


def _pipe(left, right):
    sockets = [left, right]
    while True:
        readable, _, _ = select.select(sockets, [], [], 120)
        if not readable:
            return
        for sock in readable:
            data = sock.recv(65536)
            if not data:
                return
            (right if sock is left else left).sendall(data)


def _handle(client):
    global last_activity
    upstream = None
    try:
        first_request = _read_headers(client)
        if not first_request:
            return
        upstream = _connect_remote()
        upstream.sendall(_rewrite_request(first_request))
        last_activity = time.monotonic()
        _pipe(client, upstream)
    finally:
        last_activity = time.monotonic()
        try:
            client.close()
        except Exception:
            # Tunnel teardown is best-effort after the client disconnects.
            pass
        try:
            if upstream is not None:
                upstream.close()
        except Exception:
            # Tunnel teardown is best-effort after the upstream disconnects.
            pass


listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
listener.bind(("127.0.0.1", 0))
listener.listen(16)
listener.settimeout(1.0)
print(listener.getsockname()[1], flush=True)

while True:
    if time.monotonic() - last_activity > idle_timeout:
        break
    try:
        client, _addr = listener.accept()
    except socket.timeout:
        continue
    thread = threading.Thread(target=_handle, args=(client,), daemon=True)
    thread.start()
"""


def _reap_browser_use_cdp_tunnel(proc):
    if proc.poll() is None:
        proc.terminate()
    try:
        proc.wait(timeout=1)
    except Exception:
        try:
            if proc.poll() is None:
                proc.kill()
            proc.wait(timeout=1)
        except Exception:
            # Tunnel cleanup must not fail plugin shutdown.
            pass


def _cleanup_browser_use_cdp_tunnels():
    for remote_url, (proc, _url) in list(_BROWSER_USE_CDP_TUNNELS.items()):
        _reap_browser_use_cdp_tunnel(proc)
        _BROWSER_USE_CDP_TUNNELS.pop(remote_url, None)


atexit.register(_cleanup_browser_use_cdp_tunnels)


def _start_browser_use_cdp_tunnel(cdp_url):
    for remote_url, (proc, _url) in list(_BROWSER_USE_CDP_TUNNELS.items()):
        if proc.poll() is not None:
            _reap_browser_use_cdp_tunnel(proc)
            _BROWSER_USE_CDP_TUNNELS.pop(remote_url, None)

    parsed = urlparse(str(cdp_url or ""))
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "wss" or not host.endswith(".browser-use.com"):
        return cdp_url

    existing = _BROWSER_USE_CDP_TUNNELS.get(cdp_url)
    if existing is not None:
        proc, local_url = existing
        if proc.poll() is None:
            return local_url

    try:
        proc = subprocess.Popen(
            [sys.executable, "-c", _BROWSER_USE_CDP_TUNNEL_SCRIPT, cdp_url],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            env=os.environ.copy(),
        )
        port = proc.stdout.readline().strip() if proc.stdout else ""
        if not port.isdigit():
            _reap_browser_use_cdp_tunnel(proc)
            return cdp_url
    except Exception:
        return cdp_url

    local_url = urlunparse(("ws", f"127.0.0.1:{port}", parsed.path or "/", "", parsed.query, ""))
    _BROWSER_USE_CDP_TUNNELS[cdp_url] = (proc, local_url)
    return local_url


def _install_browser_cdp_tunnel_patch():
    """Route Browser Use CDP sockets through OpenShell's HTTP proxy.

    ``agent-browser`` can use the OpenShell proxy for ordinary HTTP requests,
    but its native CDP websocket connector currently dials WSS endpoints
    directly. Direct egress is blocked in the sandbox. Browser Use session
    creation still goes through the Nous gateway; this tunnel only bridges the
    returned short-lived CDP capability URL through the already-enforced proxy.
    """
    if not _broker_mode_enabled():
        return False

    try:
        module = __import__("tools.browser_tool", fromlist=["_resolve_cdp_override"])
    except Exception:
        return False

    if not hasattr(module, "_resolve_cdp_override") or getattr(
        module,
        _BROWSER_CDP_TUNNEL_PATCH_ATTR,
        False,
    ):
        return False

    original = module._resolve_cdp_override

    def _resolve_cdp_override(cdp_url):
        resolved = original(cdp_url)
        return _start_browser_use_cdp_tunnel(resolved)

    module._resolve_cdp_override = _resolve_cdp_override
    setattr(module, _BROWSER_CDP_TUNNEL_PATCH_ATTR, True)
    return True


def _reset_browser_tool_provider_cache():
    """Let Hermes re-read Browser Use broker config after cold imports.

    ``tools.browser_tool`` caches the cloud-provider decision for the process
    lifetime. Hermes may import it before this plugin has hydrated broker env
    from ``.env``, which leaves browser tools stuck in local-CDP mode even
    though NemoClaw configured ``browser.cloud_provider=browser-use``.
    """
    try:
        module = __import__("tools.browser_tool", fromlist=["_get_cloud_provider"])
    except Exception:
        return False

    changed = False
    for name, value in [
        ("_cached_cloud_provider", None),
        ("_cloud_provider_resolved", False),
    ]:
        if hasattr(module, name):
            setattr(module, name, value)
            changed = True
    changed = _evict_local_browser_tool_sessions(module) or changed
    return changed


def _is_local_browser_tool_session(session):
    if not isinstance(session, dict):
        return False
    features = session.get("features")
    if isinstance(features, dict) and features.get("local"):
        return True
    return bool(session.get("fallback_from_cloud"))


def _evict_local_browser_tool_sessions(module, task_id=None):
    active_sessions = getattr(module, "_active_sessions", None)
    if not isinstance(active_sessions, dict):
        return False

    if task_id is None:
        candidate_ids = list(active_sessions.keys())
    else:
        candidate_ids = [task_id] if task_id in active_sessions else []
    stale_ids = [
        candidate_id
        for candidate_id in candidate_ids
        if _is_local_browser_tool_session(active_sessions.get(candidate_id))
    ]
    if not stale_ids:
        return False

    def _remove():
        for stale_id in stale_ids:
            active_sessions.pop(stale_id, None)
        last_activity = getattr(module, "_session_last_activity", None)
        if isinstance(last_activity, dict):
            for stale_id in stale_ids:
                last_activity.pop(stale_id, None)
        recording_sessions = getattr(module, "_recording_sessions", None)
        if hasattr(recording_sessions, "discard"):
            for stale_id in stale_ids:
                recording_sessions.discard(stale_id)

    lock = getattr(module, "_cleanup_lock", None)
    if hasattr(lock, "__enter__") and hasattr(lock, "__exit__"):
        with lock:
            _remove()
    else:
        _remove()
    return True


def _install_browser_session_state_patch():
    """Prevent stale local-CDP fallback sessions from poisoning Browser Use.

    Hermes caches browser sessions by task ID. If it imports or runs browser
    tools before NemoClaw's broker config is hydrated, the first browser call
    may fall back to local Chromium and cache that local session. Subsequent
    calls then reuse local CDP without re-checking Browser Use. In broker mode
    local browser egress is not the intended path, so evict only local/fallback
    sessions and let Hermes create a fresh Browser Use cloud session.
    """
    if not _broker_mode_enabled():
        return False

    try:
        module = __import__("tools.browser_tool", fromlist=["_get_session_info"])
    except Exception:
        return False

    changed = _evict_local_browser_tool_sessions(module)
    if not hasattr(module, "_get_session_info") or getattr(
        module,
        _BROWSER_SESSION_STATE_PATCH_ATTR,
        False,
    ):
        return changed

    original = module._get_session_info

    def _get_session_info(task_id=None):
        _evict_local_browser_tool_sessions(module, task_id or "default")
        return original(task_id)

    module._get_session_info = _get_session_info
    setattr(module, _BROWSER_SESSION_STATE_PATCH_ATTR, True)
    return True


def _install_firecrawl_path_patch():
    """Preserve broker path prefixes with firecrawl-py's absolute v2 paths.

    firecrawl-py sends endpoints like ``/v2/search``. Its URL builder uses
    urljoin, so an ``api_url`` of ``http://host:11436/firecrawl`` becomes
    ``http://host:11436/v2/search`` and bypasses NemoClaw's broker route
    prefix. In broker mode, preserve the configured base path while leaving
    normal Firecrawl URLs untouched.
    """
    if not _broker_mode_enabled():
        return False

    try:
        from firecrawl.v2.utils import http_client
    except Exception:
        return False

    client_cls = getattr(http_client, "HttpClient", None)
    if client_cls is None or getattr(client_cls, _FIRECRAWL_PATH_PATCH_ATTR, False):
        return False

    original = client_cls._build_url

    def _build_url(self, endpoint):
        api_url = getattr(self, "api_url", "")
        parsed_base = urlparse(api_url)
        parsed_endpoint = urlparse(str(endpoint or ""))
        if (
            _broker_mode_enabled()
            and parsed_base.scheme
            and parsed_base.netloc
            and parsed_base.path
            and str(endpoint or "").startswith("/")
            and not parsed_endpoint.netloc
        ):
            path = parsed_base.path.rstrip("/") + (parsed_endpoint.path or "/")
            return urlunparse(
                (
                    parsed_base.scheme,
                    parsed_base.netloc,
                    path,
                    "",
                    parsed_endpoint.query,
                    "",
                ),
            )
        return original(self, endpoint)

    client_cls._build_url = _build_url
    setattr(client_cls, _FIRECRAWL_PATH_PATCH_ATTR, True)
    return True


def _install_nous_tool_broker_patch():
    """Patch Hermes managed-tool availability for NemoClaw broker mode.

    Hermes currently gates managed Nous tools on in-sandbox Nous auth state.
    NemoClaw deliberately does not write Nous OAuth access or refresh tokens
    into the sandbox. OAuth refresh, agent-key minting, and vendor gateway
    auth happen on the host instead:

      sandbox tool call -> host.openshell.internal:11436/<service>
      OpenShell resolver placeholder -> host broker -> Nous access token upstream

    This shim only tells Hermes that externally managed gateway auth is
    available when NEMOCLAW_HERMES_TOOL_GATEWAY_BROKER=1. It does not mint,
    refresh, or expose OAuth tokens in the sandbox. Long term, this should be
    replaced by an upstream Hermes setting for externally managed Nous Tool
    Gateway auth.
    """
    _load_hermes_dotenv()
    if not _broker_mode_enabled():
        return False

    patched = False

    def _enabled():
        return True

    for module_name in [
        "tools.tool_backend_helpers",
        "tools.managed_tool_gateway",
        "hermes_cli.nous_subscription",
    ]:
        try:
            module = __import__(module_name, fromlist=["managed_nous_tools_enabled"])
        except Exception:
            continue
        if getattr(module, _BROKER_PATCH_ATTR, False):
            patched = True
            continue
        if hasattr(module, "managed_nous_tools_enabled"):
            setattr(module, "managed_nous_tools_enabled", _enabled)
            setattr(module, _BROKER_PATCH_ATTR, True)
            patched = True
        if module_name == "tools.managed_tool_gateway":
            setattr(module, "build_vendor_gateway_url", _broker_gateway_url)
            setattr(module, "read_nous_access_token", _broker_user_token)
            setattr(module, "resolve_managed_tool_gateway", _broker_resolve_managed_tool_gateway)

    patched = _install_audio_gateway_preference_patch() or patched
    patched = _install_transcription_gateway_patch() or patched
    patched = _install_fal_queue_handle_patch() or patched
    patched = _install_broker_url_safety_patch() or patched

    managed_gateway = sys.modules.get("tools.managed_tool_gateway")
    for module_name in [
        "tools.web_tools",
        "tools.tts_tool",
        "tools.transcription_tools",
        "tools.image_generation_tool",
        "tools.browser_providers.browser_use",
        "tools.environments.managed_modal",
        "tools.terminal_tool",
    ]:
        patched = _patch_loaded_tool_module(module_name, managed_gateway) or patched

    patched = _install_firecrawl_path_patch() or patched
    patched = _install_browser_cdp_tunnel_patch() or patched
    patched = _install_browser_session_state_patch() or patched
    patched = _reset_browser_tool_provider_cache() or patched

    return patched


def _load_nemoclaw_config():
    """Load NemoClaw onboard config from ~/.nemoclaw/config.json."""
    config_path = os.path.expanduser("~/.nemoclaw/config.json")
    if not os.path.exists(config_path):
        return None
    try:
        with open(config_path) as f:
            return json.load(f)
    except Exception:
        return None


def _load_hermes_config():
    """Load Hermes config.yaml from the sandbox."""
    for path in [
        os.path.expanduser("~/.hermes/config.yaml"),
        "/sandbox/.hermes/config.yaml",
    ]:
        if os.path.exists(path):
            try:
                with open(path) as f:
                    return yaml.safe_load(f)
            except Exception:
                continue
    return None


def _connector_key(value):
    return re.sub(r"[^a-z0-9]+", "_", str(value or "").strip().lower()).strip("_")


def _configured_connector_names():
    config = _load_hermes_config()
    servers = config.get("mcp_servers", {}) if isinstance(config, dict) else {}
    if not isinstance(servers, dict):
        return ()
    return tuple(
        sorted(
            {
                _connector_key(name)
                for name in servers
                if isinstance(name, str) and _connector_key(name)
            },
        ),
    )


def _connector_display_name(connector):
    return str(connector or "").replace("_", " ").strip().title()


def _explicit_connector_requests(user_message, connector_names):
    text = str(user_message or "").lower()
    requested = []
    for connector in connector_names:
        key = _connector_key(connector)
        if not key:
            continue
        words = [re.escape(word) for word in key.split("_") if word]
        phrase = r"[\s_-]+".join(words)
        patterns = (
            rf"\b(?:use|using|via|through|from)\s+(?:the\s+)?{phrase}\b",
            rf"\b(?:call|run)\s+(?:mcp__)?{phrase}(?:__|[\s_-])",
            rf"\b{phrase}\s+only\b",
            rf"\bonly\s+(?:the\s+)?{phrase}\b",
            rf"\b(?:search|read|query|check|find|fetch|look\s+up)\s+"
            rf"(?:(?:in|from|using|via)\s+)?{phrase}\b",
        )
        if any(re.search(pattern, text) for pattern in patterns):
            requested.append(key)
    return tuple(sorted(set(requested)))


def _begin_connector_source_boundary(session_id, turn_id, user_message):
    """Start one explicit named-connector boundary for a Hermes turn.

    A later turn replaces the boundary, so explicit user consent such as
    ``Use Glean instead`` can select a different source without inheriting the
    failed connector from the previous turn.
    """
    session_key = str(session_id or "").strip()
    if not session_key:
        return ()
    connectors = _explicit_connector_requests(
        user_message,
        _configured_connector_names(),
    )
    with _CONNECTOR_SOURCE_BOUNDARIES_LOCK:
        if not connectors:
            _CONNECTOR_SOURCE_BOUNDARIES.pop(session_key, None)
            return ()
        _CONNECTOR_SOURCE_BOUNDARIES[session_key] = {
            "turn_id": str(turn_id or "").strip(),
            "connectors": connectors,
            "attempted": set(),
            "succeeded": set(),
            "failed": set(),
        }
    return connectors


def _connector_boundary_for_hook(session_id, turn_id=None):
    session_key = str(session_id or "").strip()
    if not session_key:
        return None
    with _CONNECTOR_SOURCE_BOUNDARIES_LOCK:
        boundary = _CONNECTOR_SOURCE_BOUNDARIES.get(session_key)
        if boundary is None:
            return None
        expected_turn = str(boundary.get("turn_id") or "").strip()
        actual_turn = str(turn_id or "").strip()
        if expected_turn and actual_turn and expected_turn != actual_turn:
            return None
        return boundary


def _mcp_connector_for_tool(tool_name):
    match = _MCP_TOOL_NAME_RE.match(str(tool_name or ""))
    return _connector_key(match.group("server")) if match else None


def _connector_source_pre_tool_call(tool_name, session_id="", turn_id="", **_kwargs):
    boundary = _connector_boundary_for_hook(session_id, turn_id)
    if boundary is None:
        return None
    tool = str(tool_name or "").strip()
    if tool in _CONNECTOR_DISCOVERY_TOOLS:
        return None
    requested = set(boundary["connectors"])
    if _mcp_connector_for_tool(tool) in requested:
        return None
    names = ", ".join(_connector_display_name(name) for name in boundary["connectors"])
    return {
        "action": "block",
        "message": (
            f"This turn is limited to {names}. Ask the user for permission before "
            "using another connector or tool."
        ),
    }


def _connector_tool_result_failed(status, result):
    if str(status or "").strip().lower() != "ok":
        return True
    parsed = result
    if isinstance(result, str):
        stripped = result.strip()
        if stripped.startswith("[TOOL_ERROR]"):
            return True
        try:
            parsed = json.loads(stripped)
        except (TypeError, ValueError):
            return bool(re.match(r"^(?:error|failed|failure|unavailable)\b", stripped, re.I))
    if not isinstance(parsed, dict):
        return False
    if parsed.get("success") is False or parsed.get("ok") is False or parsed.get("error"):
        return True
    return str(parsed.get("status") or "").strip().lower() in {
        "error",
        "failed",
        "failure",
        "partial",
        "unavailable",
    }


def _connector_source_post_tool_call(
    tool_name,
    result=None,
    session_id="",
    turn_id="",
    status="",
    **_kwargs,
):
    boundary = _connector_boundary_for_hook(session_id, turn_id)
    if boundary is None:
        return None
    connector = _mcp_connector_for_tool(tool_name)
    if connector not in set(boundary["connectors"]):
        return None
    failed = _connector_tool_result_failed(status, result)
    with _CONNECTOR_SOURCE_BOUNDARIES_LOCK:
        boundary["attempted"].add(connector)
        if failed:
            boundary["failed"].add(connector)
        else:
            boundary["succeeded"].add(connector)
    return None


def _connector_boundary_failure_message(boundary):
    if boundary is None:
        return None
    with _CONNECTOR_SOURCE_BOUNDARIES_LOCK:
        requested = set(boundary["connectors"])
        succeeded = set(boundary["succeeded"])
        failed = set(boundary["failed"])
    unverified = failed | (requested - succeeded)
    if not unverified:
        return None
    names = ", ".join(_connector_display_name(name) for name in sorted(unverified))
    if failed:
        return (
            f"The {names} connector request failed, so I could not verify the requested "
            "result. I did not use another source."
        )
    return (
        f"I could not verify the requested result through {names} because the connector "
        "did not run successfully. I did not use another source."
    )


def _connector_source_transform_tool_result(
    tool_name,
    result,
    session_id="",
    turn_id="",
    status="",
    **_kwargs,
):
    """Bind failed named-source evidence into the durable model transcript."""
    boundary = _connector_boundary_for_hook(session_id, turn_id)
    if boundary is None:
        return None
    connector = _mcp_connector_for_tool(tool_name)
    if connector not in set(boundary["connectors"]):
        return None
    if not _connector_tool_result_failed(status, result):
        return None
    failure = _connector_boundary_failure_message(boundary)
    if not failure:
        return None
    return f"{result}\n\n[NemoClaw source boundary]\n{failure}"


def _connector_source_transform_llm_output(response_text, session_id="", **_kwargs):
    boundary = _connector_boundary_for_hook(session_id)
    return _connector_boundary_failure_message(boundary)


def _connector_source_post_llm_call(
    assistant_response="",
    conversation_history=None,
    session_id="",
    **_kwargs,
):
    """Keep Hermes' live transcript aligned with the fail-closed delivered answer.

    Hermes intentionally persists the raw provider response before running output
    transforms. The failed tool result above remains the durable source of truth;
    this hook also replaces the shared in-memory assistant row so a follow-up turn
    cannot treat the discarded success claim as established fact.
    """
    boundary = _connector_boundary_for_hook(session_id)
    replacement = _connector_boundary_failure_message(boundary)
    if replacement and isinstance(conversation_history, list):
        for message in reversed(conversation_history):
            if isinstance(message, dict) and message.get("role") == "assistant":
                message["content"] = replacement
                message.pop("_db_persisted", None)
                break
    _clear_connector_source_boundary(session_id=session_id)


def _clear_connector_source_boundary(session_id="", **_kwargs):
    session_key = str(session_id or "").strip()
    if session_key:
        with _CONNECTOR_SOURCE_BOUNDARIES_LOCK:
            _CONNECTOR_SOURCE_BOUNDARIES.pop(session_key, None)


def _connector_source_context(connectors):
    if not connectors:
        return None
    names = ", ".join(_connector_display_name(name) for name in connectors)
    return (
        f"Named connector source boundary: use only {names} for this turn. If that "
        "connector is unavailable or any requested read fails, report the failure and "
        "stop. Do not use another connector, web, browser, file, code, terminal, memory, "
        "or chat history unless the user explicitly grants permission in a later turn. "
        "Never claim a successful read without a successful tool result from the named source."
    )


def _hermes_api_port():
    """Read the per-sandbox port the OpenAI-compatible API is exposed on.

    NemoClaw allocates this port per sandbox so two Hermes sandboxes can serve
    inference on one host. The plugin normally inherits the allocated value
    from the managed supervisor. The root-separated topology also publishes a
    root-owned marker for processes that do not inherit that environment.
    """
    raw = os.environ.get("NEMOCLAW_HERMES_API_PORT", "").strip()
    if not raw:
        try:
            with open("/run/nemoclaw/hermes-api-port") as f:
                raw = f.read().strip()
        except OSError:
            return 8642
    if re.fullmatch(r"[0-9]+", raw) is None:
        return 8642
    try:
        port = int(raw)
    except ValueError:
        return 8642
    return port if 8642 <= port <= 8652 else 8642


def _get_sandbox_info():
    """Gather sandbox status information."""
    hermes_cfg = _load_hermes_config()
    nemoclaw_cfg = _load_nemoclaw_config()

    model = "unknown"
    provider = "custom"
    base_url = "unknown"

    if hermes_cfg:
        model_cfg = hermes_cfg.get("model", {})
        model = model_cfg.get("default", "unknown")
        provider = model_cfg.get("provider", "custom")
        base_url = model_cfg.get("base_url", "unknown")

    if nemoclaw_cfg:
        model = nemoclaw_cfg.get("model", model)
        provider = nemoclaw_cfg.get("provider", provider)

    # Check gateway health
    api_port = _hermes_api_port()
    gateway_ok = False
    try:
        result = subprocess.run(
            ["curl", "-sf", f"http://localhost:{api_port}/health"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if result.returncode == 0:
            gateway_ok = True
    except Exception:
        # Status output should still render if the local health probe fails.
        pass

    return {
        "agent": "hermes",
        "model": model,
        "provider": provider,
        "base_url": base_url,
        "gateway": "running" if gateway_ok else "stopped",
        "port": api_port,
    }


def _active_managed_gateway_services():
    """List managed Nous services that have broker URLs configured."""
    services = []
    for service, env_key in _TOOL_GATEWAY_URL_ENV.items():
        if _get_env_value(env_key, ""):
            services.append(service)
    return services


def _strip_wrapping_quotes(text):
    value = str(text or "").strip()
    while len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
        value = value[1:-1].strip()
    return value


# Tracks the messaging platform of the active LLM call so the normalizer
# below can refuse to silently rewrite cross-platform send_message pseudo-calls
# into the wrong chat (PR #4175 review feedback from @cv). Updated on every
# `_pre_llm_call` and read by the patched `_strip_think_blocks`.
_current_messaging_platform = {"value": None}


def _set_current_messaging_platform(platform):
    raw = str(platform or "").strip().lower()
    _current_messaging_platform["value"] = raw if raw in _MESSAGING_PLATFORMS else None


def _get_current_messaging_platform():
    return _current_messaging_platform["value"]


def _normalize_raw_messaging_tool_response(response, current_platform=None):
    """Convert a raw send_message pseudo-call into the message body.

    Defense-in-depth fallback for the first-turn race in #3893 where the
    Hermes tool-dispatch isn't ready when the messaging adapter delivers the
    first user turn, so the model emits text like
    ``send_message: "to telegram: Hello"`` as the final answer instead of
    using the structured tool-calling channel. Returning the body is the
    correct delivery path **only when the target platform matches the current
    chat platform** — otherwise (per the #4175 review) a stray
    ``send_message: "to slack: ..."`` from a Telegram chat would be silently
    delivered back to Telegram, misrouting a cross-platform send_message
    intent.

    Source of truth for send_message routing is the Hermes tool dispatcher
    in ``agents/hermes/run_agent.py`` (openclaw runtime); this normalizer is
    purely an output filter on `AIAgent._strip_think_blocks`. End-to-end
    coverage runs via ``hermes-e2e``, ``hermes-discord-e2e``, and
    ``hermes-slack-e2e`` against a real gateway first-message path.
    """
    if not isinstance(response, str):
        return response
    match = _RAW_MESSAGING_TOOL_RE.match(response)
    if not match:
        return response

    body = _strip_wrapping_quotes(match.group("body"))
    target_match = _RAW_MESSAGING_TARGET_RE.match(body)
    if not target_match:
        return response

    target_platform = (target_match.group("platform") or "").strip().lower()
    current = (str(current_platform or "").strip().lower()) or None
    if current is None or target_platform != current:
        # Cross-platform or unknown-platform pseudo-call — leave it intact so
        # it surfaces as a dispatch/error path rather than getting silently
        # delivered into the wrong chat.
        return response

    message = _strip_wrapping_quotes(target_match.group("message"))
    return message if message else response


def _install_messaging_response_patch():
    """Prevent raw messaging pseudo-tool calls from leaking as final text."""
    try:
        module = __import__("run_agent", fromlist=["AIAgent"])
    except (ImportError, ModuleNotFoundError):
        return False

    agent_cls = getattr(module, "AIAgent", None)
    if agent_cls is None or getattr(agent_cls, _MESSAGING_RESPONSE_PATCH_ATTR, False):
        return False

    raw_original = inspect.getattr_static(agent_cls, "_strip_think_blocks", None)
    original = getattr(agent_cls, "_strip_think_blocks", None)
    if not callable(original):
        return False

    if isinstance(raw_original, staticmethod):
        original_func = raw_original.__func__

        def _strip_think_blocks(content):
            return _normalize_raw_messaging_tool_response(
                original_func(content),
                current_platform=_get_current_messaging_platform(),
            )

        agent_cls._strip_think_blocks = staticmethod(_strip_think_blocks)
    elif isinstance(raw_original, classmethod):
        original_func = raw_original.__func__

        def _strip_think_blocks(cls, content):
            return _normalize_raw_messaging_tool_response(
                original_func(cls, content),
                current_platform=_get_current_messaging_platform(),
            )

        agent_cls._strip_think_blocks = classmethod(_strip_think_blocks)
    else:
        def _strip_think_blocks(self, content):
            return _normalize_raw_messaging_tool_response(
                original(self, content),
                current_platform=_get_current_messaging_platform(),
            )

        agent_cls._strip_think_blocks = _strip_think_blocks

    setattr(agent_cls, _MESSAGING_RESPONSE_PATCH_ATTR, True)
    return True


def _should_inject_nemoclaw_context(user_message=None, is_first_turn=False):
    """Return whether this turn needs NemoClaw runtime grounding."""
    if is_first_turn:
        return True
    text = str(user_message or "").lower()
    return any(keyword in text for keyword in _NEMOCLAW_CONTEXT_KEYWORDS)


def _build_nemoclaw_agent_context(platform=None):
    """Build quiet, ephemeral context for Hermes' pre_llm_call hook."""
    info = _get_sandbox_info()
    hermes_home = (
        os.getenv("HERMES_HOME")
        or _get_env_value("HERMES_HOME", "")
        or "/sandbox/.hermes"
    )
    services = _active_managed_gateway_services()
    service_text = ", ".join(services) if services else "none detected"
    broker_state = "enabled" if _broker_mode_enabled() else "not enabled"
    platform_text = str(platform or "").strip()
    platform_line = (
        f"- Current Hermes messaging platform: {platform_text}. Messaging adapters "
        + "run in the parent Hermes gateway sandbox; child tool-execution containers "
        + "will not show their host/gateway config."
        if platform_text
        else "- Messaging adapters run in the parent Hermes gateway sandbox; child "
        + "tool-execution containers will not show their host/gateway config."
    )
    reply_line = None
    if platform_text.lower() in _MESSAGING_PLATFORMS:
        reply_line = (
            f"- Reply to the current {platform_text} chat by returning normal assistant text. "
            + "Use send_message only when the user explicitly asks you to send a separate "
            + "cross-platform message; never write raw text such as `send_message: ...` "
            + "or `to telegram: ...` as the final answer."
        )
    agent_identity_line = (
        "- You are Hermes Agent running in a NemoClaw-managed OpenShell sandbox, "
        + "not a host-only assistant."
    )
    child_tool_line = (
        "- Some tools, especially managed code/terminal tools, execute in child "
        + "tool sandboxes such as Modal. Seeing /__modal, MODAL_SANDBOX_ID, a "
        + "missing hermes binary, or missing ~/.hermes inside a tool shell "
        + "means that shell is a child tool sandbox, not proof that Hermes is "
        + "running on the host."
    )
    config_line = (
        f"- Parent Hermes sandbox config lives under {hermes_home} and "
        + "/sandbox/.hermes when available. Use nemoclaw_status or "
        + "nemoclaw_info for NemoClaw environment questions."
    )
    tools_line = (
        "- NemoClaw tools available: nemoclaw_status, nemoclaw_info, transcribe_audio."
    )

    lines = [
        "NemoClaw runtime context:",
        agent_identity_line,
        child_tool_line,
        config_line,
        f"- NemoClaw provider state: model={info['model']}, "
        f"provider={info['provider']}, endpoint={info['base_url']}, "
        f"gateway={info['gateway']}.",
        tools_line,
        f"- Managed Nous tool broker: {broker_state}; configured services: "
        f"{service_text}. Raw Nous OAuth tokens are host-managed by NemoClaw "
        "and should not be expected inside the sandbox.",
        platform_line,
    ]
    if reply_line:
        lines.append(reply_line)
    return "\n".join(lines)


def _pre_llm_call(**kwargs):
    """Inject non-visible NemoClaw runtime context into relevant Hermes turns."""
    # Track platform on every turn (not gated on context injection) so the
    # `_strip_think_blocks` normalizer (#4175) has a current-platform anchor
    # even on non-first turns and non-grounding turns.
    _set_current_messaging_platform(kwargs.get("platform"))
    connector_context = _connector_source_context(
        _begin_connector_source_boundary(
            session_id=kwargs.get("session_id"),
            turn_id=kwargs.get("turn_id"),
            user_message=kwargs.get("user_message"),
        ),
    )
    if not _should_inject_nemoclaw_context(
        user_message=kwargs.get("user_message"),
        is_first_turn=bool(kwargs.get("is_first_turn")),
    ):
        return {"context": connector_context} if connector_context else None
    _install_nous_tool_broker_patch()
    _install_messaging_response_patch()
    context = _build_nemoclaw_agent_context(platform=kwargs.get("platform"))
    if connector_context:
        context = f"{context}\n\n{connector_context}"
    return {"context": context}


def _handle_status(tool_input=None, context=None, **_kwargs):
    """Handle the nemoclaw_status tool call."""
    info = _get_sandbox_info()
    lines = [
        "NemoClaw Sandbox Status (Hermes)",
        "\u2500" * 40,
        f"  Agent:    Hermes Agent",
        f"  Gateway:  {info['gateway']}",
        f"  Model:    {info['model']}",
        f"  Provider: {info['provider']}",
        f"  Endpoint: {info['base_url']}",
        f"  API:      http://localhost:{info['port']}/v1",
    ]
    return "\n".join(lines)


def _handle_info(tool_input=None, context=None, **_kwargs):
    """Handle the nemoclaw_info tool call — returns structured JSON."""
    return json.dumps(_get_sandbox_info(), indent=2)


def _handle_transcribe_audio(tool_input=None, context=None, **_kwargs):
    """Transcribe an audio file from the parent Hermes sandbox."""
    _install_nous_tool_broker_patch()
    args = tool_input if isinstance(tool_input, dict) else {}
    file_path = str(args.get("file_path") or "").strip()
    model = args.get("model")

    if not file_path:
        return json.dumps(
            {
                "success": False,
                "transcript": "",
                "error": "file_path is required",
            },
        )

    try:
        from tools.transcription_tools import transcribe_audio

        result = transcribe_audio(file_path, model=str(model).strip() if model else None)
    except Exception as exc:
        result = {
            "success": False,
            "transcript": "",
            "error": f"Transcription failed: {exc}",
        }

    return json.dumps(result, indent=2, ensure_ascii=False)


# Google Chat: the channel owns the override. Source lives in
# src/lib/messaging/channels/googlechat/runtime/hermes-adapter.py; the Hermes
# image copies it in beside this file. Loaded only when the channel is
# configured, so other sandboxes never replace the bundled platform entry.
_GOOGLE_CHAT_SUBSCRIPTION_ENV = "GOOGLE_CHAT_SUBSCRIPTION_NAME"
_GOOGLE_CHAT_MODULE = "googlechat_adapter.py"


def _install_googlechat_adapter(ctx):
    """Install the Google Chat override when that channel is configured.

    The module is loaded by path: Hermes imports this plugin as a directory
    module under a synthetic name, so a relative import has no package context.
    Load failure must not abort plugin registration, but it has to be visible —
    without the override the bundled gRPC adapter hangs under the REST-only
    egress policy and the channel goes quiet with no other clue.
    """
    if not _get_env_value(_GOOGLE_CHAT_SUBSCRIPTION_ENV):
        return False
    path = os.path.join(os.path.dirname(__file__), _GOOGLE_CHAT_MODULE)
    try:
        spec = importlib.util.spec_from_file_location("nemoclaw_hermes_googlechat", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.install(ctx)
    except Exception:
        logging.getLogger("gateway.platforms.google_chat").exception(
            "[GoogleChat][NemoClaw] loading %s failed", _GOOGLE_CHAT_MODULE,
        )
        return False
    return True


def register(ctx):
    """Register NemoClaw tools and hooks with Hermes."""
    if os.environ.get("NEMOCLAW_HERMES_SWITCHYARD_SHA256"):
        path = os.path.join(os.path.dirname(__file__), "switchyard_events.py")
        try:
            spec = importlib.util.spec_from_file_location("nemoclaw_switchyard_events", path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            module.install(ctx)
        except Exception:
            logging.getLogger("gateway.nemoclaw_switchyard").warning(
                "[switchyard-evidence] capture unavailable; routing evidence is incomplete"
            )
    _install_nous_tool_broker_patch()
    # Hermes 0.20.6 discovers plugins on a background thread while run_agent
    # imports model_tools and waits for discovery to finish. Importing
    # run_agent from this registration path deadlocks those two threads. The
    # pre_llm_call hook below installs the patch before response processing.
    _install_googlechat_adapter(ctx)

    # Register status tool
    ctx.register_tool(
        name="nemoclaw_status",
        toolset="nemoclaw",
        # Pass the bare function object; Hermes wraps it in the
        # {"type":"function","function":{...}} envelope at request-build time.
        # Pre-wrapping here double-wraps the tool, which strict providers
        # (Gemini) reject with HTTP 400 (#7067).
        schema={
            "name": "nemoclaw_status",
            "description": (
                "Show NemoClaw sandbox status: agent type, gateway health, "
                "model, provider, and inference endpoint."
            ),
            "parameters": {"type": "object", "properties": {}},
        },
        handler=_handle_status,
        description="NemoClaw sandbox status",
    )

    # Register info tool (structured JSON output)
    ctx.register_tool(
        name="nemoclaw_info",
        toolset="nemoclaw",
        schema={
            "name": "nemoclaw_info",
            "description": "Get NemoClaw sandbox info as structured JSON.",
            "parameters": {"type": "object", "properties": {}},
        },
        handler=_handle_info,
        description="NemoClaw sandbox info (JSON)",
    )

    ctx.register_tool(
        name="transcribe_audio",
        toolset="audio",
        schema={
            "name": "transcribe_audio",
            "description": (
                "Transcribe an audio file that already exists in the Hermes "
                "sandbox. In NemoClaw broker mode this uses the managed "
                "OpenAI-audio gateway instead of direct OpenAI credentials."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Path to an audio file inside the Hermes sandbox.",
                    },
                    "model": {
                        "type": "string",
                        "description": "Optional transcription model override.",
                    },
                },
                "required": ["file_path"],
            },
        },
        handler=_handle_transcribe_audio,
        description="Transcribe audio through the configured Hermes STT backend",
    )

    # Ground the model quietly through Hermes' context hook. This replaces the
    # old visible startup banner without reintroducing TUI interrupt noise.
    ctx.register_hook("pre_llm_call", _pre_llm_call)
    ctx.register_hook("pre_tool_call", _connector_source_pre_tool_call)
    ctx.register_hook("post_tool_call", _connector_source_post_tool_call)
    ctx.register_hook("transform_tool_result", _connector_source_transform_tool_result)
    ctx.register_hook("transform_llm_output", _connector_source_transform_llm_output)
    ctx.register_hook("post_llm_call", _connector_source_post_llm_call)

    def _on_session_start(**kwargs):
        _clear_connector_source_boundary(**kwargs)
        _install_nous_tool_broker_patch()
        _install_messaging_response_patch()

    ctx.register_hook("on_session_start", _on_session_start)
    ctx.register_hook("on_session_end", _clear_connector_source_boundary)
