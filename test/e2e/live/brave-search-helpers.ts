// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import YAML from "yaml";

const BRAVE_REFERENCE_PATTERN = String.raw`openshell:resolve:env:(?:(?:v[0-9]{1,20}|s[a-f0-9]{64})_)?BRAVE_API_KEY`;

// Launch the real agent and inspect its owned child after the wrapper execs
// Node. Cross-tree gateway environ reads are blocked by Yama; the original
// #7425 regression observes this agent child and a fresh login shell.
export const BRAVE_AGENT_BOUNDARY = String.raw`
import pathlib, re, subprocess, sys, time

def inspect(process):
    try:
        argv = process.joinpath("cmdline").read_bytes().split(b"\0")
        executable = pathlib.Path(argv[0].decode(errors="replace")).name
        agent = executable in ("node", "openclaw", "openclaw.real") and (
            any(b"openclaw" in arg for arg in argv) and b"agent" in argv)
        if not agent:
            return 97
        entries = process.joinpath("environ").read_bytes().split(b"\0")
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        return 97
    values = [entry.split(b"=", 1)[1] for entry in entries if entry.startswith(b"BRAVE_API_KEY=")]
    return 98 if any(value and not re.fullmatch(rb"${BRAVE_REFERENCE_PATTERN}", value) for value in values) else 0

if len(sys.argv) > 1 and sys.argv[1] == "--inspect-process":
    status = inspect(pathlib.Path(sys.argv[2]))
else:
    command = sys.argv[1:] or ["sh", "-lc", "exec openclaw agent --agent main --json --session-id e2e-brave-isolation -m 'Reply with READY. Do not use tools.'"]
    child = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    status = 97
    try:
        deadline = time.monotonic() + 10
        while child.poll() is None and time.monotonic() < deadline:
            status = inspect(pathlib.Path("/proc") / str(child.pid))
            if status != 97:
                break
            time.sleep(0.05)
    finally:
        # OpenShell denies process-group signals. Reap our direct child here;
        # the test's administrator sandbox deletion owns descendant cleanup.
        try:
            child.terminate()
        except ProcessLookupError:
            pass
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=5)
sys.exit(status)
`;

export const BRAVE_SHELL_BOUNDARY = String.raw`
python3 - <<'PY'
import os, re, sys
value = os.environ.get("BRAVE_API_KEY", "")
sys.exit(0 if not value or re.fullmatch(r"${BRAVE_REFERENCE_PATTERN}", value) else 98)
PY
`;

/**
 * What `config export --output -` published for the Brave sandbox, or that it refused. Podman
 * refuses export; Docker writes the YAML to stdout. The E2E runner replaces each secret it knows
 * with `[REDACTED]` before returning output, so either form counts as the key in the output.
 */
export function braveExportOutcome(
  result: { exitCode: number | null; stdout: string; stderr: string },
  sandboxName: string,
  key: string,
) {
  const output = `${result.stdout}\n${result.stderr}`;
  const keyInOutput = output.includes(key) || output.includes("[REDACTED]");
  if (result.exitCode !== 0) {
    return {
      exported: false,
      podmanRefusal: result.stderr.includes("Podman compatibility is deferred"),
      keyInOutput,
    };
  }
  const document = YAML.parse(result.stdout);
  const sandbox = document.spec.sandboxes[sandboxName];
  return {
    exported: true,
    integration: document.spec.integrations["brave-search"],
    integrationRefs: sandbox.agent.integrationRefs,
    plugins: sandbox.harness.settings.plugins,
    mounts: sandbox.driverConfig.docker.mounts,
    pluginVolume: `openclaw-plugins-${document.metadata.uid}`,
    keyInOutput,
  };
}
