#!/usr/bin/env python3
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
"""Bound sidebar restart observation in pinned Hermes v2026.9.14 / 0.21.3.

The final image can inherit a prebuilt dashboard without build dependencies.
Patch its authenticated source and complete static asset graph offline. Native
updates and other restart callers retain their existing terminal-state policy.
Remove this patch when the minimum Hermes release bounds sidebar observation.
"""
from __future__ import annotations

import argparse
import hashlib
import re
from pathlib import Path

ORIGINAL_ACTIONS = "b62737fcf9042bcebcf6877b205ddd07c5f5462ae60be1e85999fd964912562d"
ORIGINAL_CLIENT_SOURCE_SHA256 = "9c769111dd3ad3c87b4568350248071205cf2b48e2158183105751a1abe757b6"
ORIGINAL_DIST = "14228918542cec320297702ee518d46e6c3fd18462b6e8e20e5e08d7be943801"
PATCHED_ACTIONS = "4170efb716504ef115caa7402b16bbf698d391a4dd03c42db8522f2c0add2766"
PATCHED_CLIENT_SOURCE_SHA256 = "f51982f7d2ac05fccc9ca6edffb5619894052bf5eb704f5bcc49fabe4e0d2749"
PATCHED_DIST = "39ae50e5488211c9d8894f24a3eb8ced2e3f97772cfbc7f4c8c59915085a0905"
ENTRY = "assets/index-CnW5Ca1G.js"
API = "assets/api-CCLpdCSW.js"

SOURCE_OBSERVER = '''    if (activeAction === "restart") {
      if (!restartSequence) return;
      return observeRestart({
        deadlineAt: restartSequence.deadline,
        getActionStatus: (signal, onAuthNavigation) =>
          api.getActionStatus("gateway-restart", 200, signal, onAuthNavigation),
        getStatus: (signal) => api.getStatus(signal),
        onStatus: setActionStatus,
        onComplete: (resp, metadata) => {
          nextRestart((current) => current === restartSequence ? null : current);
          const ok = resp.exit_code === 0;
          const shared = ok ? sharedGatewayProfiles(metadata) : null;
          setToast({
            type: ok ? "success" : "error",
            message: ok
              ? shared ? sharedGatewayRestartedMessage(shared.length) : restartMessages.current.actionFinished
              : `${restartMessages.current.actionFailed} (exit ${resp.exit_code})`,
          });
        },
        onUnknown: () => {
          setActiveAction(null);
          setActionStatus(null);
          setToast({ type: "error", message: RESTART_UNKNOWN });
        },
      });
    }
'''
BUNDLE_OBSERVER = '''if(r===`restart`){if(!nemoclawRestartSequence)return;return nemoclawRestartObserver.observeRestart({deadlineAt:nemoclawRestartSequence.deadline,getActionStatus:(e,t)=>X.getActionStatus(`gateway-restart`,200,e,t),getStatus:e=>X.getStatus(e),onStatus:o,onComplete:(e,t)=>{nemoclawNextRestart(e=>e===nemoclawRestartSequence?null:e);let n=e.exit_code===0,r=n?_t(t):null;c({type:n?`success`:`error`,message:n?r?yt(r.length):nemoclawRestartMessages.current.actionFinished:`${nemoclawRestartMessages.current.actionFailed} (exit ${e.exit_code})`})},onUnknown:()=>{i(null),o(null),c({type:`error`,message:nemoclawRestartObserver.RESTART_UNKNOWN})}});}'''


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def manifest(files: dict[str, bytes]) -> str:
    return sha("".join(f"{name}\0{sha(data)}\n" for name, data in sorted(files.items())).encode())


def replace_once(source: str, before: str, after: str) -> str:
    if source.count(before) != 1:
        raise ValueError("Hermes dashboard source shape changed")
    return source.replace(before, after, 1)


def transform(actions: str, api: str, files: dict[str, bytes], observer: bytes, runtime: bytes):
    actions = 'import { observeRestart, RESTART_UNKNOWN } from "@/lib/nemoclaw-restart-observer";\n' + actions
    actions = replace_once(actions, 'import { useCallback, useEffect, useState } from "react";', 'import { useCallback, useEffect, useRef, useState } from "react";')
    actions = replace_once(actions, "  const { t } = useI18n();", "  const { t } = useI18n();\n  const [restartSequence, nextRestart] = useState<{ deadline: number } | null>(null);\n  const restartMessages = useRef(t.status);\n  restartMessages.current = t.status;")
    actions = replace_once(actions, "    if (!toast) return;", "    if (!toast || toast.message === RESTART_UNKNOWN) return;")
    actions = replace_once(actions, "  useEffect(() => {\n    if (!activeAction) return;\n", "  useEffect(() => {\n" + SOURCE_OBSERVER + "  }, [activeAction, restartSequence]);\n\n  useEffect(() => {\n    if (!activeAction || activeAction === \"restart\") return;\n")
    actions = replace_once(actions, "          await api.restartGateway();\n          setActiveAction(action);", "          await api.restartGateway();\n          setActiveAction(action);\n          nextRestart({ deadline: Date.now() + 60_000 });")
    actions = replace_once(actions, "      setPendingAction(action);", "      setToast(null);\n      setPendingAction(action);")
    api = replace_once(api, "  allowUnauthorized?: boolean;", "  allowUnauthorized?: boolean;\n  onAuthNavigation?: () => void;")
    api = replace_once(api, '  if (res.status === 401) {', '  if (init?.signal?.aborted) throw new Error("Request cancelled");\n  if (res.status === 401) {')
    api = replace_once(api, '      /* non-JSON 401 — let it fall through */\n    }', '      /* non-JSON 401 — let it fall through */\n    }\n    if (init?.signal?.aborted) throw new Error("Request cancelled");')
    api = replace_once(api, "      window.location.assign(body.login_url);", "      options?.onAuthNavigation?.();\n      window.location.assign(body.login_url);")
    api = replace_once(api, "      if (attemptDashboardTokenReloadOnce()) {", "      if (attemptDashboardTokenReloadOnce()) {\n        options?.onAuthNavigation?.();")
    api = replace_once(api, 'getStatus: () => fetchJSON<StatusResponse>("/api/status"),', 'getStatus: (signal?: AbortSignal) => fetchJSON<StatusResponse>("/api/status", { signal }),')
    api = replace_once(api, '''getActionStatus: (name: string, lines = 200) =>
    fetchJSON<ActionStatusResponse>(
      `/api/actions/${encodeURIComponent(name)}/status?lines=${lines}`,
    ),''', '''getActionStatus: (name: string, lines = 200, signal?: AbortSignal, onAuthNavigation?: () => void) =>
    fetchJSON<ActionStatusResponse>(
      `/api/actions/${encodeURIComponent(name)}/status?lines=${lines}`,
      { signal },
      { onAuthNavigation },
    ),''')
    entry = files[ENTRY].decode()
    entry = replace_once(entry, "[s,c]=(0,Z.useState)(null),{t:l}=Y();", "[s,c]=(0,Z.useState)(null),{t:l}=Y();let[nemoclawRestartSequence,nemoclawNextRestart]=(0,Z.useState)(null),nemoclawRestartMessages=(0,Z.useRef)(l.status);nemoclawRestartMessages.current=l.status;")
    entry = replace_once(entry, "(0,Z.useEffect)(()=>{if(!r)return;let e=gn[r]", "(0,Z.useEffect)(()=>{" + BUNDLE_OBSERVER + "},[r,nemoclawRestartSequence]),(0,Z.useEffect)(()=>{if(!r||r===`restart`)return;let e=gn[r]")
    entry = replace_once(entry, "if(!s)return;let e=setTimeout(()=>c(null),4e3)", "if(!s||s.message===nemoclawRestartObserver.RESTART_UNKNOWN)return;let e=setTimeout(()=>c(null),4e3)")
    entry = replace_once(entry, "async e=>{n(e),o(null);try", "async e=>{c(null),n(e),o(null);try")
    entry = replace_once(entry, "await X.restartGateway(),i(e);else", "await X.restartGateway(),i(e),nemoclawNextRestart({deadline:Date.now()+6e4});else")
    files = dict(files)
    files[ENTRY] = runtime + b"\n" + entry.encode()
    api_bundle = files[API].decode()
    api_bundle = replace_once(api_bundle, '});if(a.status===401)', '});if(t?.signal?.aborted)throw Error(`Request cancelled`);if(a.status===401)')
    api_bundle = replace_once(api_bundle, 'e=await a.clone().json()}catch{}', 'e=await a.clone().json()}catch{}if(t?.signal?.aborted)throw Error(`Request cancelled`);')
    api_bundle = replace_once(api_bundle, "return window.location.assign(e.login_url),new Promise", "return n?.onAuthNavigation?.(),window.location.assign(e.login_url),new Promise")
    api_bundle = replace_once(api_bundle, "&&N())return new Promise", "&&N())return n?.onAuthNavigation?.(),new Promise")
    api_bundle = replace_once(api_bundle, "getStatus:()=>W(`/api/status`)", "getStatus:e=>W(`/api/status`,{signal:e})")
    api_bundle = replace_once(api_bundle, 'getActionStatus:(e,t=200)=>W(`/api/actions/${encodeURIComponent(e)}/status?lines=${t}`)', 'getActionStatus:(e,t=200,n,r)=>W(`/api/actions/${encodeURIComponent(e)}/status?lines=${t}`,{signal:n},{onAuthNavigation:r})')
    files[API] = api_bundle.encode()

    # Include every transformation input in the cache namespace. Expected output
    # hashes are excluded to avoid making the digest depend on itself.
    recipe = re.sub(r'^PATCHED_(?:ACTIONS|CLIENT_SOURCE_SHA256|DIST) = "[^"\n]+"$', "EXPECTED_OUTPUT_HASH", Path(__file__).read_text(), flags=re.M).encode()
    prefix = "nc-" + sha(recipe + observer + runtime)[:16] + "-"
    names = {Path(name).name: prefix + Path(name).name for name in files if name.endswith(".js")}
    if len(names) != sum(name.endswith(".js") for name in files):
        raise ValueError("Hermes dashboard has ambiguous asset names")
    pattern = re.compile("|".join(re.escape(name) for name in sorted(names, key=len, reverse=True)))
    output = {}
    for name, data in files.items():
        if name.endswith((".html", ".js", ".css")):
            data = pattern.sub(lambda match: names[match.group()], data.decode()).encode()
        target = str(Path(name).with_name(names[Path(name).name])) if name.endswith(".js") else name
        output[target] = data
    return actions.encode(), api.encode(), output


def patch(root: Path, payload: Path) -> None:
    actions_path = root / "web/src/contexts/SystemActions.tsx"
    api_path = root / "web/src/lib/api.ts"
    helper_path = root / "web/src/lib/nemoclaw-restart-observer.ts"
    dist = root / "hermes_cli/web_dist"
    if any(p.is_symlink() for p in dist.rglob("*")):
        raise ValueError("Hermes dashboard contains a symlink")
    files = {p.relative_to(dist).as_posix(): p.read_bytes() for p in dist.rglob("*") if p.is_file()}
    actions, api = actions_path.read_bytes(), api_path.read_bytes()
    observer = (payload / "dashboard-restart-observer.ts").read_bytes()
    runtime = (payload / "dashboard-restart-observer.bundle").read_bytes()
    current = (sha(actions), sha(api), manifest(files))
    if current == (PATCHED_ACTIONS, PATCHED_CLIENT_SOURCE_SHA256, PATCHED_DIST):
        if not helper_path.is_file() or helper_path.read_bytes() != observer:
            raise ValueError("Hermes dashboard observer source changed")
        return
    if current != (ORIGINAL_ACTIONS, ORIGINAL_CLIENT_SOURCE_SHA256, ORIGINAL_DIST) or helper_path.exists():
        raise ValueError("Hermes dashboard source or complete bundle identity changed")
    patched_actions, patched_api, output = transform(actions.decode(), api.decode(), files, observer, runtime)
    if (sha(patched_actions), sha(patched_api), manifest(output)) != (PATCHED_ACTIONS, PATCHED_CLIENT_SOURCE_SHA256, PATCHED_DIST):
        raise ValueError("Hermes dashboard transformation identity changed")
    # All validation precedes writes. This runs in image assembly, before serving.
    actions_path.write_bytes(patched_actions)
    api_path.write_bytes(patched_api)
    helper_path.write_bytes(observer)
    for name, data in output.items():
        (dist / name).write_bytes(data)
    for name in files.keys() - output.keys():
        (dist / name).unlink()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("root", nargs="?", type=Path, default=Path("/opt/hermes"))
    parser.add_argument("--payload", type=Path, default=Path(__file__).parent)
    args = parser.parse_args()
    try:
        patch(args.root, args.payload)
    except (OSError, ValueError, KeyError) as error:
        raise SystemExit(f"ERROR: {error}") from error


if __name__ == "__main__":
    main()
