// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { existsSync as defaultExistsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { dockerSpawnSync } from "./adapters/docker/exec";
import { isSupportedDockerContextName, isSupportedGatewayDockerHost } from "./domain/docker-host";
import { buildDockerSubprocessEnv } from "./subprocess-env";

export type ContainerRuntime = "podman" | "colima" | "docker-desktop" | "docker" | "unknown";

export interface PlatformLookupOptions {
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
  env?: NodeJS.ProcessEnv;
}

export interface WslDetectionOptions {
  isWsl?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  release?: string;
  procVersion?: string;
}

export interface DockerHostDetectionOptions extends PlatformLookupOptions, WslDetectionOptions {
  env?: NodeJS.ProcessEnv;
  existsSync?: (filePath: string) => boolean;
  probeDockerHost?: DockerHostProbe;
  resolveDockerContextHost?: DockerContextHostResolver;
  inspectCurrentDockerContext?: () => { name: string; dockerHost: string } | null;
  resolveSocketRealPath?: (socketPath: string) => string | null;
}

export interface DockerHostDetection {
  dockerHost: string;
  source: "env" | "context" | "socket";
  socketPath: string | null;
}

/** Resolve a Docker context name to the endpoint it selects, or null. */
export type DockerContextHostResolver = (context: string) => string | null;

export type DockerVersionIdentity = "docker" | "podman" | "unknown";

export interface DockerHostProbeResult {
  reachable: boolean;
  identity: DockerVersionIdentity;
  /**
   * The probe never reached a verdict: no process result was returned, the
   * result contained an error, or the process had no exit status.
   * Unreachability was not observed, so this must not license a redirect.
   * A timeout keeps the host default because the probe has no verdict.
   * A longer timeout can produce a verdict and permit fallback selection.
   */
  inconclusive?: boolean;
}

export type DockerHostProbe = (dockerHost: string | undefined) => DockerHostProbeResult;

type WindowsInteropCapture = (
  command: readonly string[],
  options?: { ignoreError?: boolean; timeout?: number },
) => string;

export interface WindowsInteropCaptureResult {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
}

export type WindowsInteropCaptureEx = (
  command: string[],
  options?: { timeout?: number },
) => WindowsInteropCaptureResult;

export interface WindowsProcessTcpListenerProbe {
  processName: string;
  port: number;
  timeoutMs: number;
  nowMs?: () => number;
  sleepMs?: (milliseconds: number) => void;
  runCaptureEx?: WindowsInteropCaptureEx;
}

export interface WindowsProcessTcpListenerObservation {
  status: "loopback" | "non-loopback" | "omitted" | "failed";
  /** Sorted unique PIDs of matching Windows processes observed during the probe, if available. */
  pids: readonly number[];
}

// Reserve part of the shared listener probe budget so native fallback still runs if PowerShell stalls.
const WINDOWS_LISTENER_FALLBACK_RESERVE_MS = 1_000;
const WINDOWS_NETSTAT_MAX_ATTEMPTS = 8;
const WINDOWS_NETSTAT_RETRY_DELAY_MS = 100;
const WINDOWS_POWERSHELL_PIDS_PREFIX = "PIDS:";
const RUN_CAPTURE_EX_SYMBOL = Symbol.for("nemoclaw.runner.runCaptureEx");

function resolveWindowsInteropCaptureEx(
  runCaptureImpl: WindowsInteropCapture,
  explicit?: WindowsInteropCaptureEx,
): WindowsInteropCaptureEx | undefined {
  if (explicit) return explicit;
  const attached = (runCaptureImpl as unknown as Record<symbol, unknown>)[RUN_CAPTURE_EX_SYMBOL];
  return typeof attached === "function" ? (attached as WindowsInteropCaptureEx) : undefined;
}

function defaultSleepMs(milliseconds: number): void {
  if (milliseconds <= 0 || !Number.isFinite(milliseconds)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function isWindowsLoopbackAddress(address: string): boolean {
  return address === "127.0.0.1" || address === "::1";
}

function parseWindowsPowerShellListenerOutput(output: string): {
  addresses: string[];
  pids: number[];
} {
  const addresses: string[] = [];
  const pidSet = new Set<number>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith(WINDOWS_POWERSHELL_PIDS_PREFIX)) {
      for (const token of line.slice(WINDOWS_POWERSHELL_PIDS_PREFIX.length).split(",")) {
        const trimmed = token.trim();
        if (!/^\d+$/.test(trimmed)) continue;
        const pid = Number(trimmed);
        if (Number.isSafeInteger(pid) && pid > 0) pidSet.add(pid);
      }
      continue;
    }
    addresses.push(line);
  }
  return { addresses, pids: [...pidSet].sort((a, b) => a - b) };
}

/** Parse matching PIDs from `tasklist.exe /FO CSV /NH` output. */
export function parseWindowsTasklistPids(output: string, imageName: string): Set<number> {
  const expectedImage = imageName.toLowerCase();
  const pids = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^"([^"]+)","(\d+)",/.exec(line.trim());
    if (!match || match[1].toLowerCase() !== expectedImage) continue;
    const pid = Number(match[2]);
    if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
  }
  return pids;
}

/** Parse local addresses of listening TCP sockets on `port` owned by `processPids` from `netstat.exe -ano`. */
export function parseWindowsNetstatListenerAddresses(
  output: string,
  port: number,
  processPids: ReadonlySet<number>,
): string[] {
  const expectedPort = String(port);
  const addresses: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    if (columns.length !== 5 || columns[0] !== "TCP") continue;
    // Match foreign 0.0.0.0:0 / [::]:0 instead of English LISTENING so non-English Windows works.
    if (columns[2] !== "0.0.0.0:0" && columns[2] !== "[::]:0") continue;
    if (!/^\d+$/.test(columns[4])) continue;
    const pid = Number(columns[4]);
    if (!processPids.has(pid)) continue;
    const colonIndex = columns[1].lastIndexOf(":");
    if (colonIndex <= 0) continue;
    if (columns[1].slice(colonIndex + 1) !== expectedPort) continue;
    const rawAddress = columns[1].slice(0, colonIndex);
    const address =
      rawAddress.startsWith("[") && rawAddress.endsWith("]") ? rawAddress.slice(1, -1) : rawAddress;
    if (address) addresses.push(address);
  }
  return addresses;
}

function hasWindowsNetstatTcpRows(output: string): boolean {
  for (const line of output.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    if (columns.length === 5 && columns[0] === "TCP" && /^\d+$/.test(columns[4])) {
      return true;
    }
  }
  return false;
}

function captureWindowsInterop(
  runCaptureImpl: WindowsInteropCapture,
  runCaptureExImpl: WindowsInteropCaptureEx | undefined,
  command: string[],
  timeoutMs: number,
): { ok: boolean; stdout: string } {
  if (runCaptureExImpl) {
    const result = runCaptureExImpl(command, { timeout: timeoutMs });
    return {
      ok: result.exitCode === 0 && !result.timedOut,
      stdout: result.stdout,
    };
  }
  return {
    ok: true,
    stdout: runCaptureImpl(command, { ignoreError: true, timeout: timeoutMs }),
  };
}

function probeWindowsLoopbackListenersWithNetstat(
  runCaptureImpl: WindowsInteropCapture,
  runCaptureExImpl: WindowsInteropCaptureEx | undefined,
  processName: string,
  port: number,
  remainingTimeoutMs: () => number,
  sleepMsImpl: (milliseconds: number) => void,
): WindowsProcessTcpListenerObservation {
  if (/["\r\n\0]/.test(processName)) return { status: "failed", pids: [] };
  const tasklistTimeoutMs = remainingTimeoutMs();
  if (tasklistTimeoutMs <= 0) return { status: "failed", pids: [] };
  const imageName = processName.toLowerCase().endsWith(".exe") ? processName : `${processName}.exe`;
  const tasklistResult = captureWindowsInterop(
    runCaptureImpl,
    runCaptureExImpl,
    ["tasklist.exe", "/FI", `IMAGENAME eq ${imageName}`, "/FO", "CSV", "/NH"],
    tasklistTimeoutMs,
  );
  if (!tasklistResult.ok) return { status: "failed", pids: [] };
  const processPids = parseWindowsTasklistPids(tasklistResult.stdout, imageName);
  if (processPids.size === 0) return { status: "failed", pids: [] };
  const sortedPids = [...processPids].sort((a, b) => a - b);
  let observedValidTcpTable = false;
  for (let attempt = 0; attempt < WINDOWS_NETSTAT_MAX_ATTEMPTS; attempt += 1) {
    const netstatTimeoutMs = remainingTimeoutMs();
    if (netstatTimeoutMs <= 0) {
      return { status: "failed", pids: sortedPids };
    }
    const netstatResult = captureWindowsInterop(
      runCaptureImpl,
      runCaptureExImpl,
      ["netstat.exe", "-ano"],
      netstatTimeoutMs,
    );
    if (!netstatResult.ok || !hasWindowsNetstatTcpRows(netstatResult.stdout)) {
      return { status: "failed", pids: sortedPids };
    }
    observedValidTcpTable = true;
    const addresses = parseWindowsNetstatListenerAddresses(netstatResult.stdout, port, processPids);
    if (addresses.length > 0) {
      return {
        status: addresses.every(isWindowsLoopbackAddress) ? "loopback" : "non-loopback",
        pids: sortedPids,
      };
    }
    if (attempt + 1 < WINDOWS_NETSTAT_MAX_ATTEMPTS) {
      const remaining = remainingTimeoutMs();
      if (remaining <= WINDOWS_NETSTAT_RETRY_DELAY_MS) {
        return { status: "failed", pids: sortedPids };
      }
      sleepMsImpl(WINDOWS_NETSTAT_RETRY_DELAY_MS);
    }
  }
  return { status: observedValidTcpTable ? "omitted" : "failed", pids: sortedPids };
}

/** Observe whether matching Windows process listeners on a TCP port use loopback only. */
export function probeWindowsProcessTcpListener(
  runCaptureImpl: WindowsInteropCapture,
  probe: WindowsProcessTcpListenerProbe,
): WindowsProcessTcpListenerObservation {
  const processName = probe.processName.trim();
  if (
    !processName ||
    !Number.isInteger(probe.port) ||
    probe.port < 1 ||
    probe.port > 65_535 ||
    !Number.isFinite(probe.timeoutMs) ||
    probe.timeoutMs <= 0
  ) {
    return { status: "failed", pids: [] };
  }
  const nowMs = probe.nowMs ?? (() => performance.now());
  const sleepMsImpl = probe.sleepMs ?? defaultSleepMs;
  const deadlineMs = nowMs() + probe.timeoutMs;
  const remainingTimeoutMs = (): number => Math.floor(deadlineMs - nowMs());
  const fallbackReserveMs = Math.min(
    WINDOWS_LISTENER_FALLBACK_RESERVE_MS,
    Math.floor(probe.timeoutMs / 3),
  );
  const primaryTimeoutMs = Math.max(1, Math.floor(probe.timeoutMs - fallbackReserveMs));
  const quotedProcessName = `'${processName.replace(/'/g, "''")}'`;
  // Match listening sockets by foreign endpoint (RemotePort 0 + 0.0.0.0/::) rather than
  // -State Listen because Windows 11 26H1 ARM64 Build 28000.3501 can report active listeners as Closed.
  const script =
    `$processPids = @(Get-Process ${quotedProcessName} -ErrorAction SilentlyContinue | ` +
    "Select-Object -ExpandProperty Id); " +
    "if ($processPids.Count -gt 0) { " +
    `$rows = @(Get-NetTCPConnection -LocalPort ${probe.port} -ErrorAction SilentlyContinue | ` +
    "Where-Object { $processPids -contains $_.OwningProcess -and $_.RemotePort -eq 0 -and " +
    "($_.RemoteAddress -eq '0.0.0.0' -or $_.RemoteAddress -eq '::') }); " +
    "if ($rows.Count -gt 0) { " +
    `'${WINDOWS_POWERSHELL_PIDS_PREFIX}' + (($processPids | Sort-Object -Unique) -join ','); ` +
    "$rows | Select-Object -ExpandProperty LocalAddress } }";
  const runCaptureExImpl = resolveWindowsInteropCaptureEx(runCaptureImpl, probe.runCaptureEx);
  const primaryResult = captureWindowsInterop(
    runCaptureImpl,
    runCaptureExImpl,
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
    primaryTimeoutMs,
  );
  if (primaryResult.ok) {
    const { addresses, pids } = parseWindowsPowerShellListenerOutput(primaryResult.stdout);
    if (addresses.length > 0) {
      return {
        status: addresses.every(isWindowsLoopbackAddress) ? "loopback" : "non-loopback",
        pids,
      };
    }
  }
  // Fall back to direct IP Helper tools when WMI/CIM Get-NetTCPConnection returns empty or fails.
  return probeWindowsLoopbackListenersWithNetstat(
    runCaptureImpl,
    runCaptureExImpl,
    processName,
    probe.port,
    remainingTimeoutMs,
    sleepMsImpl,
  );
}

/** Require every matching Windows process listener on a TCP port to use loopback. */
export function windowsProcessListensOnlyOnLoopback(
  runCaptureImpl: WindowsInteropCapture,
  probe: WindowsProcessTcpListenerProbe,
): boolean {
  return probeWindowsProcessTcpListener(runCaptureImpl, probe).status === "loopback";
}

const DOCKER_PROBE_TIMEOUT_MS = 3_000;
const DOCKER_PROBE_MAX_BUFFER_BYTES = 1024 * 1024;

function isWsl(opts: WslDetectionOptions = {}): boolean {
  // Explicit override — lets tests pin behavior regardless of the host kernel.
  // Useful because the WSL detection below consults `os.release()`, which
  // returns a "microsoft"-tagged string on WSL2 hosts even when env vars are
  // unset. Without this override, any test calling functions that consult
  // `isWsl()` becomes non-deterministic on WSL2 dev machines.
  if (typeof opts.isWsl === "boolean") return opts.isWsl;

  const platform = opts.platform ?? process.platform;
  if (platform !== "linux") return false;

  const env = opts.env ?? process.env;
  const release = opts.release ?? os.release();
  const procVersion = opts.procVersion ?? "";

  return (
    Boolean(env.WSL_DISTRO_NAME) ||
    Boolean(env.WSL_INTEROP) ||
    /microsoft/i.test(release) ||
    /microsoft/i.test(procVersion)
  );
}

function inferContainerRuntime(info = ""): ContainerRuntime {
  const normalized = String(info).toLowerCase();
  if (!normalized.trim()) return "unknown";
  if (normalized.includes("podman")) return "podman";
  if (normalized.includes("colima")) return "colima";
  if (normalized.includes("docker desktop")) return "docker-desktop";
  if (normalized.includes("docker")) return "docker";
  return "unknown";
}

/**
 * Classify the engine identity from the explicit
 * `docker version --format '{{json .}}'` banner.
 *
 * Podman's Docker-compatible `/info` endpoint does not always name Podman.
 * The `/version` payload retains a `Podman Engine` component. Docker Engine,
 * Docker Desktop, and Colima retain a Docker platform or engine component.
 */
function classifyDockerVersionIdentity(versionOutput = ""): DockerVersionIdentity {
  const text = String(versionOutput || "").trim();
  if (!text) return "unknown";
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (/podman/i.test(text)) return "podman";
    return /docker engine/i.test(text) ? "docker" : "unknown";
  }
  const server = (parsed as Record<string, unknown> | null)?.Server;
  if (!server || typeof server !== "object") return "unknown";
  const serverRecord = server as Record<string, unknown>;
  const platformName = (serverRecord.Platform as Record<string, unknown> | undefined)?.Name;
  if (typeof platformName === "string" && /podman/i.test(platformName)) return "podman";
  const components = serverRecord.Components;
  const componentNames = Array.isArray(components)
    ? components.flatMap((component) => {
        const name =
          component && typeof component === "object"
            ? (component as Record<string, unknown>).Name
            : undefined;
        return typeof name === "string" ? [name] : [];
      })
    : [];
  if (componentNames.some((name) => /podman/i.test(name))) return "podman";
  if (
    (typeof platformName === "string" && /^docker (?:engine|desktop)\b/i.test(platformName)) ||
    componentNames.some((name) => name.trim().toLowerCase() === "engine")
  ) {
    return "docker";
  }
  return "unknown";
}

/**
 * Probe the Docker CLI in the same environment the CLI's real Docker
 * commands run in (`buildSubprocessEnv`), minus the authority under test.
 *
 * The probe predicts whether those commands will reach a daemon, so any
 * name they get and it does not can flip its verdict: `SSH_AUTH_SOCK`
 * authenticates an `ssh://` Docker context, and the proxy names decide how
 * a `tcp://` one is routed. A verdict from a narrower environment can call
 * a daemon unreachable that every later command talks to, which sends
 * detection to a fallback socket the host never meant to use (#10367).
 */
function buildDockerProbeEnv(
  source: NodeJS.ProcessEnv,
  dockerHost: string | undefined,
): Record<string, string> {
  return buildDockerSubprocessEnv(source, dockerHost);
}

const DOCKER_CONTEXT_HOST_FORMAT = "{{.Endpoints.docker.Host}}";

/**
 * Resolve the endpoint an explicitly selected Docker context names.
 *
 * `docker context inspect` reads the local context store and never contacts a
 * daemon, so the endpoint is known before any reachability verdict exists. A
 * context that cannot be resolved has no endpoint to redirect to either, so
 * the caller keeps the host default and lets the real command report why.
 */
function resolveDockerContextHost(context: string, source: NodeJS.ProcessEnv): string | null {
  if (!isSupportedDockerContextName(context)) return null;
  const result = dockerSpawnSync(
    ["context", "inspect", context, "--format", DOCKER_CONTEXT_HOST_FORMAT],
    {
      encoding: "utf-8",
      env: buildDockerProbeEnv(source, undefined),
      timeout: DOCKER_PROBE_TIMEOUT_MS,
      maxBuffer: DOCKER_PROBE_MAX_BUFFER_BYTES,
    },
  );
  if (!result || result.error || result.status !== 0) return null;
  const host = String(result.stdout ?? "").trim();
  if (!host || /[\0\r\n]/u.test(host)) return null;
  return host;
}

function inspectCurrentDockerContext(
  source: NodeJS.ProcessEnv,
  resolveContextHost: DockerContextHostResolver,
): { name: string; dockerHost: string } | null {
  // Docker CLI 24.0.7, 2026-10-28: `docker context show` returned `default`.
  // The existing inspect formatter returned `unix:///var/run/docker.sock`.
  const result = dockerSpawnSync(["context", "show"], {
    encoding: "utf-8",
    env: buildDockerProbeEnv(source, undefined),
    timeout: DOCKER_PROBE_TIMEOUT_MS,
    maxBuffer: DOCKER_PROBE_MAX_BUFFER_BYTES,
  });
  if (!result || result.error || result.status !== 0) return null;
  const name = String(result.stdout ?? "").trim();
  if (name === "default" || !isSupportedDockerContextName(name)) return null;
  const dockerHost = resolveContextHost(name);
  return dockerHost ? { name, dockerHost } : null;
}

function resolveSocketRealPath(socketPath: string): string | null {
  try {
    return realpathSync(socketPath);
  } catch {
    return null;
  }
}

/** Export the CLI's current local endpoint for consumers that do not read Docker contexts. */
function selectCurrentDockerContext(
  opts: DockerHostDetectionOptions,
  env: NodeJS.ProcessEnv,
): DockerHostDetection | null {
  try {
    const current = (
      opts.inspectCurrentDockerContext ??
      (() =>
        inspectCurrentDockerContext(
          env,
          opts.resolveDockerContextHost ?? ((name) => resolveDockerContextHost(name, env)),
        ))
    )();
    if (
      !current ||
      current.name === "default" ||
      !isSupportedDockerContextName(current.name) ||
      !current.dockerHost ||
      !isSupportedGatewayDockerHost(current.dockerHost)
    ) {
      return null;
    }
    const dockerHost = current.dockerHost.trim();
    const socketPath = dockerHost.slice("unix://".length);
    if (socketPath === "/var/run/docker.sock") return null;
    const resolvePath = opts.resolveSocketRealPath ?? resolveSocketRealPath;
    const selectedPath = resolvePath(socketPath);
    if (!selectedPath || selectedPath === resolvePath("/var/run/docker.sock")) return null;
    return { dockerHost, source: "context", socketPath: null };
  } catch {
    // Context inspection cannot displace a working authority when it fails.
    return null;
  }
}

function probeDockerHost(
  dockerHost: string | undefined,
  source: NodeJS.ProcessEnv,
): DockerHostProbeResult {
  const result = dockerSpawnSync(["version", "--format", "{{json .}}"], {
    encoding: "utf-8",
    env: buildDockerProbeEnv(source, dockerHost),
    timeout: DOCKER_PROBE_TIMEOUT_MS,
    maxBuffer: DOCKER_PROBE_MAX_BUFFER_BYTES,
  });
  if (!result || result.error || result.status === null) {
    return { reachable: false, identity: "unknown", inconclusive: true };
  }
  if (result.status !== 0) return { reachable: false, identity: "unknown" };
  return {
    reachable: true,
    identity: classifyDockerVersionIdentity(String(result.stdout ?? "")),
  };
}

function containerCanReachHostLoopback(
  runtime: ContainerRuntime,
  opts: WslDetectionOptions = {},
): boolean {
  // Whether a sandbox container can reach the host's 127.0.0.1 directly,
  // without an auth proxy fronting host-side services like Ollama or vLLM.
  //
  // Docker Desktop bridges the WSL host's loopback back into containers
  // (running in the docker-desktop VM) via host.docker.internal — so the
  // local Ollama daemon bound to 127.0.0.1:11434 is reachable as-is.
  //
  // Native dockerd installed inside a WSL distro only sees the Docker
  // bridge gateway (e.g. 172.17.0.1); 127.0.0.1 on the WSL host is
  // invisible from any container on that bridge. NemoClaw fronts Ollama
  // with the auth proxy in this topology (issue #3695).
  //
  // Anywhere off WSL (macOS Docker Desktop, regular Linux native Docker),
  // NemoClaw always runs the auth proxy.
  return isWsl(opts) && runtime === "docker-desktop";
}

function shouldPatchCoredns(runtime: ContainerRuntime, opts: WslDetectionOptions = {}): boolean {
  // CoreDNS patching is needed for Colima and Podman (both use custom network bridges).
  // On WSL2, the host DNS is not routable from k3s pods — skip and let setup-dns-proxy.sh handle it.
  if (isWsl(opts)) return false;
  return runtime === "colima" || runtime === "podman";
}

function dedupe(paths: string[]): string[] {
  return [...new Set(paths)];
}

function getColimaDockerSocketCandidates(opts: PlatformLookupOptions = {}): string[] {
  const home = opts.home ?? process.env.HOME ?? "/tmp";
  return [
    path.join(home, ".colima/default/docker.sock"),
    path.join(home, ".config/colima/default/docker.sock"),
    // Some Colima profiles (and older layouts) place the socket at the
    // top-level ~/.colima/docker.sock rather than under default/. Reported
    // in #3503 — keep as a candidate so detection succeeds without the
    // user having to symlink to /var/run/docker.sock.
    path.join(home, ".colima/docker.sock"),
  ];
}

function findColimaDockerSocket(
  opts: PlatformLookupOptions & {
    existsSync?: (filePath: string) => boolean;
  } = {},
): string | null {
  const fileExists = opts.existsSync ?? defaultExistsSync;
  return getColimaDockerSocketCandidates(opts).find((socketPath) => fileExists(socketPath)) ?? null;
}

function getPodmanSocketCandidates(opts: PlatformLookupOptions = {}): string[] {
  const home = opts.home ?? process.env.HOME ?? "/tmp";
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const uid = opts.uid ?? process.getuid?.() ?? 1000;

  if (platform === "darwin") {
    return [
      path.join(home, ".local/share/containers/podman/machine/podman.sock"),
      "/var/run/docker.sock",
    ];
  }

  if (platform === "linux") {
    // Rootless Podman puts its socket under the session runtime directory.
    // `XDG_RUNTIME_DIR` names that directory and is not always `/run/user/$UID`
    // — systemd user sessions on some hosts relocate it, and the DNS commands
    // have honoured it since before they shared this candidate list (#10632).
    const runtimeDir = env.XDG_RUNTIME_DIR;
    return dedupe([
      ...(runtimeDir ? [path.join(runtimeDir, "podman/podman.sock")] : []),
      `/run/user/${String(uid)}/podman/podman.sock`,
      "/run/podman/podman.sock",
    ]);
  }

  return [];
}

function getDockerSocketCandidates(opts: PlatformLookupOptions = {}): string[] {
  const home = opts.home ?? process.env.HOME ?? "/tmp";
  const platform = opts.platform ?? process.platform;

  if (platform === "darwin") {
    return [
      ...getColimaDockerSocketCandidates({ home }),
      ...getPodmanSocketCandidates({ home, platform }),
      path.join(home, ".docker/run/docker.sock"),
    ];
  }

  if (platform === "linux") {
    const uid = opts.uid ?? process.getuid?.() ?? 1000;
    // The rootless Docker daemon puts its socket in the same runtime
    // directory as Podman's, and was never a candidate here (#10367).
    // Order decides only between candidates that identify as the same
    // engine; two engines that both answer still abort the selection below.
    return [
      "/run/docker.sock",
      "/var/run/docker.sock",
      `/run/user/${String(uid)}/docker.sock`,
      ...getPodmanSocketCandidates({ env: opts.env, home, platform, uid: opts.uid }),
    ];
  }

  return [];
}

/** One reachable fallback socket that identified itself as a known engine. */
export interface DockerAuthorityCandidate {
  readonly socketPath: string;
  readonly identity: "docker" | "podman";
}

/**
 * Two reachable fallback sockets that identify as different engines while the
 * host default authority refuses to answer. NemoClaw does not choose between
 * them (#8816, #10253); this record lets preflight explain why (#10622).
 */
export interface DockerAuthorityConflict {
  /** [the candidate selected first, the differing candidate], in probe order. */
  readonly candidates: readonly [DockerAuthorityCandidate, DockerAuthorityCandidate];
}

interface DockerAuthoritySelection {
  selection: DockerHostDetection | null;
  conflict: DockerAuthorityConflict | null;
}

/**
 * Probe the ambient Docker authority and the fallback sockets once, returning
 * the selection detectDockerHost makes and the engine conflict, if any, that
 * made it decline. The policy stays fail-closed (#8816, #10253).
 */
function selectDockerAuthority(opts: DockerHostDetectionOptions = {}): DockerAuthoritySelection {
  const env = opts.env ?? process.env;
  // The Docker CLI gives an explicit DOCKER_HOST precedence when both selectors
  // are set. A context still selects the daemon when DOCKER_HOST is absent, so
  // a discovered fallback socket must never replace it: redirecting a host that
  // named its own authority runs NemoClaw against a daemon the operator did not
  // choose, and reports readiness for that other daemon (#11719). Resolving the
  // context to its endpoint keeps every later consumer — readiness probes,
  // preflight, and the container-engine authority — measuring the same daemon.
  const dockerHost = String(env.DOCKER_HOST ?? "").trim();
  if (dockerHost) {
    return {
      selection: {
        dockerHost,
        source: "env",
        socketPath: null,
      },
      conflict: null,
    };
  }

  const context = String(env.DOCKER_CONTEXT ?? "").trim();
  if (context) {
    const resolveContextHost =
      opts.resolveDockerContextHost ?? ((name: string) => resolveDockerContextHost(name, env));
    const contextHost = resolveContextHost(context);
    // Only a supported local socket is recorded as the endpoint. Any other
    // endpoint, and a context that does not resolve, keeps the host default so
    // this selection never widens what a later consumer is allowed to contact.
    return {
      selection:
        contextHost && isSupportedGatewayDockerHost(contextHost)
          ? { dockerHost: contextHost, source: "context", socketPath: null }
          : null,
      conflict: null,
    };
  }

  const probe = opts.probeDockerHost ?? ((dockerHost) => probeDockerHost(dockerHost, env));
  const ambient = probe(undefined);
  if (ambient.inconclusive) return { selection: null, conflict: null };
  if (ambient.reachable) {
    // Pin the same daemon for OpenShell, which does not read Docker contexts.
    return { selection: selectCurrentDockerContext(opts, env), conflict: null };
  }

  // A failed default probe permits fallback discovery; an inconclusive probe does not.

  const fileExists = opts.existsSync ?? defaultExistsSync;
  let selection: DockerHostDetection | null = null;
  let selected: DockerAuthorityCandidate | null = null;
  for (const socketPath of getDockerSocketCandidates({ ...opts, env })) {
    if (!fileExists(socketPath)) continue;
    const dockerHost = `unix://${socketPath}`;
    const observation = probe(dockerHost);
    if (!observation.reachable) continue;
    if (observation.identity === "unknown") continue;
    if (selected && observation.identity !== selected.identity) {
      return {
        selection: null,
        conflict: {
          candidates: [selected, { socketPath, identity: observation.identity }],
        },
      };
    }
    if (selection) continue;
    selected = { socketPath, identity: observation.identity };
    selection = { dockerHost, source: "socket", socketPath };
  }

  return { selection, conflict: null };
}

/** Select the Docker authority the CLI should use, or null to keep the host default. */
function detectDockerHost(opts: DockerHostDetectionOptions = {}): DockerHostDetection | null {
  return selectDockerAuthority(opts).selection;
}

/**
 * Report the engine conflict that made detectDockerHost decline to select a
 * fallback socket, or null when no such conflict was observed.
 */
function observeDockerAuthorityConflict(
  opts: DockerHostDetectionOptions = {},
): DockerAuthorityConflict | null {
  return selectDockerAuthority(opts).conflict;
}

export {
  classifyDockerVersionIdentity,
  containerCanReachHostLoopback,
  detectDockerHost,
  findColimaDockerSocket,
  getColimaDockerSocketCandidates,
  getDockerSocketCandidates,
  getPodmanSocketCandidates,
  inferContainerRuntime,
  isWsl,
  probeDockerHost,
  observeDockerAuthorityConflict,
  shouldPatchCoredns,
};
