// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isErrnoException } from "../core/errno";
import { isSupportedGatewayDockerHost } from "../domain/docker-host";
import {
  gatewayIdForStateDir,
  NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV,
} from "./docker-driver-gateway-config";
import {
  createDockerDriverGatewayPortListenerHelpers,
  type DockerDriverGatewayPortListenerOptions,
  type DockerDriverGatewayPortListenerScan,
  type DockerDriverGatewayServicePortOwnership,
  type DockerDriverGatewayServicePortOwnershipOptions,
  type GatewayPortListenerRawScan,
} from "./docker-driver-gateway-port-listener";
import {
  getDockerDriverGatewayTargetIdentityDrift,
  hasDockerDriverGatewayEnvironment,
  isDockerDriverGatewayProcessIdentity,
  readDockerDriverGatewayProcessEnvironment,
  readDockerDriverGatewayProcessIdentity,
} from "./docker-driver-gateway-process-identity";
import { readGatewayProcEntry } from "./gateway/process-proc-entry";
import { HOST_GATEWAY_PGREP_PATTERN } from "./host-gateway-process";
import * as dockerDriverGatewayRuntimeMarker from "./docker-driver-gateway-runtime-marker";
import {
  isPortableExperimentalProfile,
  resolveCurrentOpenShellComputePlan,
} from "./docker-driver-platform";
import * as gatewayBinding from "./gateway-binding";
import {
  gatewayProcessCmdlineMatches,
  OPENSHELL_GATEWAY_PROCESS_NAMES,
} from "./gateway-process-identity";
import { resolveOpenshell } from "./openshell-cli";
import type { PortProbeResult } from "./preflight";

// Keep the listener option type on the established runtime facade while the
// implementation remains isolated in docker-driver-gateway-port-listener.ts.
export type { DockerDriverGatewayPortListenerOptions } from "./docker-driver-gateway-port-listener";

import * as vmDriverProcess from "./vm-driver-process";

const OPENSHELL_SUPERVISOR_MANIFEST_DIGESTS: Readonly<Record<string, string>> = {
  "0.1.12": "sha256:3750e2cb0dfda4b7985cec1e3975520174483b42561517a6971d838c1f47916f",
  "0.1.11": "sha256:32be028b0d174e7e2144d3c373ff7b377110f2ed6456c51a2fbd0d66f5365820",
  "0.1.14": "sha256:bb353738f0204e8ca591e5835f572d639ac842e12b3ef89fe192e882c824490c",
  "0.1.13": "sha256:ada21677d2a9c8eb5b7ae10bc626f354cd83e1c96cef7d314c407b4975353433",
  "0.1.10": "sha256:3bfb2f5a145a9e93495870682bf5fda242df76e0f3017a9279355e7606fbf3f2",
  "0.0.72": "sha256:80ed9cda5bf672fefdb9dcd4604b40a8b09c0891b6eb9d03e10227c7e3dfb49d",
  "0.0.99": "sha256:ea3632b6e9528e2309103af5b6949606fcdc83ca1f69e8db81482a25bea84bb6",
  "0.0.101": "sha256:b58be5e40c788977ffa0e8305a8cad9c656efdf1a3fe182582a00ca870bb0edb",
  "0.0.116": "sha256:c8c42aef16c200063e32cbf72e553e4ead027085427b555efafd95063ecead42",
  "0.1.2": "sha256:d7b5264bb6bc56f4796e6fa3617b8e4a8d785be0b7293542efd8cc250b0fb67a",
  "0.1.3": "sha256:4ab2b970cdb02c7518ba4ccbbadb4861ae9a8d0b8770e5b160697f0453b0a8e4",
  "0.1.5": "sha256:fabcd01f656e9d23df4386f82e80b4f48b90f3452d7d5c58889007643a069161",
  "0.1.7": "sha256:a07864bd0c546716039c2000a919f50ce8f7f1f67ba37dda350cf64d3a7cfb06",
  "0.1.9": "sha256:f1ec231b5dbe5b6a40c33acb2ac847995aabb959a56134ef6d7d7aa4f43199d3",
};
const QUALIFIED_STABLE_OPENSHELL_VERSION = "0.1.14";
const QUALIFIED_SANDBOX_RUNTIME_IMAGE =
  "quay.io/ai-openshell/sandbox@sha256:a8eca740f677d1ca166bb9862a86f903e3f17eb02f83f11c427c78d9e4f9200d";

/** Resolve the canonical gateway name without bypassing the binding owner. */
export function resolveDockerDriverGatewayName(gatewayPort: number): string {
  return gatewayBinding.resolveGatewayName(gatewayPort);
}

/** Resolve the canonical state-directory name without bypassing the binding owner. */
export function resolveDockerDriverGatewayStateDirName(gatewayPort: number): string {
  return gatewayBinding.resolveGatewayStateDirName(gatewayPort);
}

export type DockerDriverGatewayRuntimeDrift = { reason: string };

type RunCapture = (args: string[], opts?: { ignoreError?: boolean }) => string;
type RunCaptureEx = (args: readonly string[]) => {
  stdout: string;
  exitCode: number | null;
  timedOut: boolean;
};
type DockerDriverGatewayEnvModule = typeof import("./docker-driver-gateway-env");

// Source boundary: OpenShell does not currently expose an authoritative local
// host-gateway identity/drift endpoint for the Docker-driver runtime NemoClaw
// started for this port/configuration. Until that exists, reuse must fail
// closed here for missing binaries or PID files, dead or foreign PIDs,
// unreadable Linux /proc env/exe state, replaced gateway executables, stale
// runtime markers, non-matching port owners, and macOS VM-driver children still
// attached to a Docker-driver gateway. These heuristics can be retired when
// OpenShell owns and reports the same runtime identity fields directly.
export interface DockerDriverGatewayRuntimeDeps {
  gatewayPort: number | (() => number);
  getCachedOpenshellBinary(): string | null;
  getBlueprintMaxOpenshellVersion(): string | null;
  getInstalledOpenshellVersion(versionOutput?: string | null): string | null;
  isOpenshellDevVersion(versionOutput: string | null | undefined): boolean;
  loadDockerDriverGatewayEnv?(): DockerDriverGatewayEnvModule;
  runCapture: RunCapture;
  runCaptureEx?: RunCaptureEx;
  shouldUseOpenshellDevChannel(): boolean;
  supportedOpenshellFallbackVersion: string;
  enableBindMounts?: () => boolean;
}

export function createDockerDriverGatewayRuntimeHelpers(deps: DockerDriverGatewayRuntimeDeps): {
  clearDockerDriverGatewayRuntimeFiles(): void;
  createGatewayServicePortOwnership(
    portCheck: PortProbeResult,
    opts: DockerDriverGatewayServicePortOwnershipOptions,
  ): DockerDriverGatewayServicePortOwnership;
  getDockerDriverGatewayEnv(
    versionOutput?: string | null,
    platform?: NodeJS.Platform,
  ): Record<string, string>;
  getDockerDriverGatewayPid(): number | null;
  getDockerDriverGatewayPidFile(): string;
  getDockerDriverGatewayPortListenerScan(
    portCheck: PortProbeResult,
    opts?: DockerDriverGatewayPortListenerOptions,
  ): DockerDriverGatewayPortListenerScan;
  /** Unfiltered listener enumeration; see getGatewayPortListenerRawScan (#6576). */
  getGatewayPortListenerRawScan(
    portCheck: PortProbeResult,
    opts?: DockerDriverGatewayPortListenerOptions,
  ): GatewayPortListenerRawScan;
  /** Compatibility view for callers that only need the verified PID list. */
  getDockerDriverGatewayPortListenerPids(
    portCheck: PortProbeResult,
    opts?: DockerDriverGatewayPortListenerOptions,
  ): number[];
  getDockerDriverGatewayPortListenerPid(
    portCheck: PortProbeResult,
    opts?: DockerDriverGatewayPortListenerOptions,
  ): number | null;
  getDockerDriverGatewayRuntimeDrift(
    pid: number,
    desiredEnv: Record<string, string>,
    gatewayBin?: string | null,
    platform?: NodeJS.Platform,
  ): DockerDriverGatewayRuntimeDrift | null;
  getDockerDriverGatewayReuseDrift(
    pid: number,
    desiredEnv: Record<string, string>,
    gatewayBin?: string | null,
    trustedServicePid?: number | null,
    platform?: NodeJS.Platform,
  ): DockerDriverGatewayRuntimeDrift | null;
  getDockerDriverGatewayRuntimeDriftFromSnapshot(snapshot: {
    processEnv: Record<string, string> | null;
    processExe: string | null;
    desiredEnv: Record<string, string>;
    gatewayBin?: string | null;
  }): DockerDriverGatewayRuntimeDrift | null;
  getDockerDriverGatewayStateDir(): string;
  isDockerDriverGatewayPortListener(
    portCheck: PortProbeResult,
    opts?: Parameters<
      ReturnType<
        typeof createDockerDriverGatewayRuntimeHelpers
      >["getDockerDriverGatewayPortListenerPid"]
    >[1],
  ): boolean;
  isDockerDriverGatewayProcess(
    pid: number,
    gatewayBin?: string | null,
    opts?: { requireDockerDriverEnv?: boolean },
  ): boolean;
  isDockerDriverGatewayProcessAlive(): boolean;
  isDockerDriverGatewayStateInUse(): boolean;
  isPidAlive(pid: number): boolean;
  rememberDockerDriverGatewayPid(pid: number): void;
  resolveOpenShellGatewayBinary(): string | null;
  resolveOpenShellSandboxBinary(): string | null;
  resolveOpenShellComputeDriverBinary(driverName?: string): string | null;
  shouldRequireDockerDriverEnv(platform?: NodeJS.Platform): boolean;
} {
  const dockerDriverGatewayEnv: DockerDriverGatewayEnvModule =
    deps.loadDockerDriverGatewayEnv?.() ?? require("./docker-driver-gateway-env");

  const currentGatewayPort = () =>
    typeof deps.gatewayPort === "function" ? deps.gatewayPort() : deps.gatewayPort;

  function getDockerDriverGatewayStateDir(): string {
    return gatewayBinding.resolveGatewayStateDirForPort({
      configured: process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR,
      home: os.homedir(),
      port: currentGatewayPort(),
    });
  }

  function getDockerDriverGatewayPidFile(): string {
    return path.join(getDockerDriverGatewayStateDir(), "openshell-gateway.pid");
  }

  function resolveSiblingBinary(binaryName: string): string | null {
    const openshellBin = deps.getCachedOpenshellBinary() || resolveOpenshell();
    if (typeof openshellBin !== "string" || openshellBin.length === 0) return null;
    const sibling = path.join(path.dirname(openshellBin), binaryName);
    if (fs.existsSync(sibling)) return sibling;
    return null;
  }

  function resolveOpenShellGatewayBinary(): string | null {
    const configured = process.env.NEMOCLAW_OPENSHELL_GATEWAY_BIN;
    if (configured && configured.trim()) return path.resolve(configured.trim());
    const sibling = resolveSiblingBinary("openshell-gateway");
    if (sibling) return sibling;
    // Keep the standalone gateway fallbacks coherent with the CLI resolver
    // (resolveOpenshell): `/opt/homebrew/bin` is the Apple Silicon Homebrew
    // prefix and is often missing from the onboarding shell's PATH (#5334).
    for (const candidate of [
      path.join(os.homedir(), ".local", "bin", "openshell-gateway"),
      "/opt/homebrew/bin/openshell-gateway",
      "/usr/local/bin/openshell-gateway",
      "/usr/bin/openshell-gateway",
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  function resolveOpenShellSandboxBinary(): string | null {
    const configured = process.env.NEMOCLAW_OPENSHELL_SANDBOX_BIN;
    if (configured && configured.trim()) return path.resolve(configured.trim());
    const sibling = resolveSiblingBinary("openshell-sandbox");
    if (sibling) return sibling;
    // Apple Silicon Homebrew prefix kept in sync with the other resolvers (#5334).
    for (const candidate of [
      path.join(os.homedir(), ".local", "bin", "openshell-sandbox"),
      "/opt/homebrew/bin/openshell-sandbox",
      "/usr/local/bin/openshell-sandbox",
      "/usr/bin/openshell-sandbox",
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  function resolveOpenShellComputeDriverBinary(
    driverName: string = resolveCurrentOpenShellComputePlan().driverName,
  ): string | null {
    const gateway = resolveOpenShellGatewayBinary();
    if (!gateway) return null;
    // OpenShell 0.1.13 launcher.rs searches libexec before the gateway's sibling.
    // Resolve symlinks as current_exe does, including Homebrew installations.
    let gatewayPath: string;
    try {
      gatewayPath = fs.realpathSync(gateway);
    } catch {
      return null;
    }
    const gatewayDir = path.dirname(gatewayPath);
    const prefix = path.dirname(gatewayDir);
    const binaryName = `openshell-driver-${driverName}`;
    const directories = [
      path.join(prefix, "libexec"),
      path.join(prefix, "libexec", "openshell"),
      path.join(os.homedir(), ".local", "libexec", "openshell"),
      "/usr/libexec/openshell",
      "/usr/local/libexec/openshell",
      "/usr/local/libexec",
      gatewayDir,
    ];
    for (const directory of directories) {
      const candidate = path.join(directory, binaryName);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        // The gateway selects the first file even if execution will fail.
        // Do not admit a later executable that the gateway would never launch.
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        } catch {
          return null;
        }
      } catch {
        continue;
      }
    }
    return null;
  }

  function getOpenShellDockerSupervisorImage(versionOutput: string | null = null): string {
    const installedVersion = deps.getInstalledOpenshellVersion(versionOutput);
    if (deps.shouldUseOpenshellDevChannel() || deps.isOpenshellDevVersion(versionOutput)) {
      throw new Error(
        `OpenShell Docker-driver gateway recovery requires exact stable OpenShell ${QUALIFIED_STABLE_OPENSHELL_VERSION}; development builds are not supported.`,
      );
    }
    const supportedVersion =
      installedVersion ??
      deps.getBlueprintMaxOpenshellVersion() ??
      deps.supportedOpenshellFallbackVersion;
    if (supportedVersion !== QUALIFIED_STABLE_OPENSHELL_VERSION) {
      throw new Error(
        `OpenShell Docker-driver gateway recovery requires exact stable OpenShell ${QUALIFIED_STABLE_OPENSHELL_VERSION}; found ${supportedVersion}. Re-run onboarding to reconcile the installed runtime.`,
      );
    }
    const manifestDigest = OPENSHELL_SUPERVISOR_MANIFEST_DIGESTS[supportedVersion];
    const qualifiedImage = manifestDigest
      ? `quay.io/ai-openshell/supervisor@${manifestDigest}`
      : `quay.io/ai-openshell/supervisor:${supportedVersion}`;
    const configuredImage = process.env.OPENSHELL_DOCKER_SUPERVISOR_IMAGE;
    if (configuredImage && configuredImage !== qualifiedImage) {
      throw new Error(
        `Stable OpenShell ${supportedVersion} requires the reviewed Docker supervisor image ${qualifiedImage}; found override ${configuredImage}.`,
      );
    }
    return qualifiedImage;
  }

  function getDockerDriverGatewayEnv(
    versionOutput: string | null = null,
    platform: NodeJS.Platform = process.platform,
  ): Record<string, string> {
    const sandboxRuntimeImage = process.env.OPENSHELL_SANDBOX_RUNTIME_IMAGE;
    if (sandboxRuntimeImage && sandboxRuntimeImage !== QUALIFIED_SANDBOX_RUNTIME_IMAGE) {
      throw new Error(
        `Stable OpenShell ${QUALIFIED_STABLE_OPENSHELL_VERSION} requires the reviewed sandbox runtime image ${QUALIFIED_SANDBOX_RUNTIME_IMAGE}; found override ${sandboxRuntimeImage}.`,
      );
    }
    const dockerHost = process.env.DOCKER_HOST;
    let podmanSocketPath: string | undefined;
    if (isPortableExperimentalProfile()) {
      const candidate = dockerHost?.trim();
      if (!candidate || !isSupportedGatewayDockerHost(dockerHost)) {
        throw new Error(
          "Portable OpenShell gateway requires the prepared absolute rootless Podman socket.",
        );
      }
      podmanSocketPath = candidate.slice("unix://".length);
    }
    const gatewayEnvOptions = {
      platform,
      gatewayPort: currentGatewayPort(),
      stateDir: getDockerDriverGatewayStateDir(),
      dockerNetworkName: process.env.OPENSHELL_DOCKER_NETWORK_NAME || "openshell-docker",
      podmanSocketPath,
      getDockerSupervisorImage: () => getOpenShellDockerSupervisorImage(versionOutput),
      sandboxRuntimeImage: QUALIFIED_SANDBOX_RUNTIME_IMAGE,
      resolveSandboxBin: resolveOpenShellSandboxBinary,
      enableBindMounts: deps.enableBindMounts?.() === true,
    };
    const gatewayEnv = dockerDriverGatewayEnv.buildDockerDriverGatewayEnv(gatewayEnvOptions);
    // Protected qualification also uses this module with the older controller helper.
    // Its config omits the image pin, so retain the gateway's driver override.
    gatewayEnv.OPENSHELL_SANDBOX_RUNTIME_IMAGE = QUALIFIED_SANDBOX_RUNTIME_IMAGE;
    if (gatewayEnv.OPENSHELL_LOCAL_TLS_DIR) {
      process.env.OPENSHELL_LOCAL_TLS_DIR = gatewayEnv.OPENSHELL_LOCAL_TLS_DIR;
    }
    return gatewayEnv;
  }

  function isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return isErrnoException(error) && error.code === "EPERM";
    }
  }

  function getDockerDriverGatewayPid(): number | null {
    try {
      const raw = fs.readFileSync(getDockerDriverGatewayPidFile(), "utf-8").trim();
      const pid = Number.parseInt(raw, 10);
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }

  function readProcessEnv(pid: number): Record<string, string> | null {
    return readDockerDriverGatewayProcessEnvironment(pid);
  }

  function hasDockerDriverGatewayEnv(pid: number): boolean {
    return hasDockerDriverGatewayEnvironment(
      readProcessEnv(pid),
      dockerDriverGatewayEnv.getDockerDriverGatewayEndpoint(currentGatewayPort()),
    );
  }

  function readProcessExe(pid: number): string | null {
    return readGatewayProcEntry(pid, "exe");
  }

  function normalizeGatewayExecutablePath(value: string | null | undefined): string | null {
    if (!value) return null;
    const withoutDeletedSuffix = value.replace(/ \(deleted\)$/, "");
    try {
      return fs.realpathSync.native(withoutDeletedSuffix);
    } catch {
      return path.resolve(withoutDeletedSuffix);
    }
  }

  function processIdentityMatchesGatewayBinary(
    identity: string,
    gatewayBin?: string | null,
  ): boolean {
    return gatewayProcessCmdlineMatches(identity, gatewayBin, {
      processNames: OPENSHELL_GATEWAY_PROCESS_NAMES,
      resolveExecutablePath: normalizeGatewayExecutablePath,
    });
  }

  function shouldRequireDockerDriverEnv(platform: NodeJS.Platform = process.platform): boolean {
    return platform === "linux";
  }

  function getDockerDriverGatewayRuntimeDriftFromSnapshot({
    processEnv,
    processExe,
    desiredEnv,
    gatewayBin,
  }: {
    processEnv: Record<string, string> | null;
    processExe: string | null;
    desiredEnv: Record<string, string>;
    gatewayBin?: string | null;
  }): DockerDriverGatewayRuntimeDrift | null {
    if (!processEnv) {
      return { reason: "could not verify process environment" };
    }
    for (const key of dockerDriverGatewayEnv.DOCKER_DRIVER_GATEWAY_RUNTIME_ENV_KEYS) {
      const actual = processEnv[key];
      const desired = desiredEnv[key];
      if (typeof desired !== "string") {
        if (key === "NEMOCLAW_DOCKER_ENABLE_BIND_MOUNTS" && actual !== undefined) {
          return { reason: `${key}=${actual} (expected <unset>)` };
        }
        continue;
      }
      if (actual !== desired) {
        return { reason: `${key}=${actual || "<unset>"} (expected ${desired})` };
      }
    }

    if (processExe === null) {
      return { reason: "could not verify process executable" };
    }
    if (processExe.endsWith(" (deleted)")) {
      return { reason: "gateway executable was replaced on disk" };
    }
    const expectedExe = normalizeGatewayExecutablePath(gatewayBin);
    const actualExe = normalizeGatewayExecutablePath(processExe);
    if (expectedExe && actualExe && actualExe !== expectedExe) {
      return { reason: `executable=${actualExe} (expected ${expectedExe})` };
    }
    return null;
  }

  function getDockerDriverGatewayRuntimeDrift(
    pid: number,
    desiredEnv: Record<string, string>,
    gatewayBin?: string | null,
    platform: NodeJS.Platform = process.platform,
  ): DockerDriverGatewayRuntimeDrift | null {
    const identityDrift = getDockerDriverGatewayTargetIdentityDrift({
      gatewayBin,
      gatewayPort: currentGatewayPort(),
      identity: readDockerDriverGatewayProcessIdentity(pid, captureProcessArgs),
      normalizeGatewayExecutablePath,
    });
    if (identityDrift) return identityDrift;
    if (platform === "darwin" && desiredEnv.OPENSHELL_DRIVERS === "docker") {
      const markerDrift =
        dockerDriverGatewayRuntimeMarker.getDockerDriverGatewayRuntimeMarkerDriftForStateDir(
          getDockerDriverGatewayStateDir(),
          {
            pid,
            desiredEnv,
            endpoint: dockerDriverGatewayEnv.getDockerDriverGatewayEndpoint(currentGatewayPort()),
            gatewayBin,
            dockerHost: process.env.DOCKER_HOST || null,
            platform,
            arch: process.arch,
          },
        );
      if (markerDrift) return markerDrift;
      if (
        vmDriverProcess.hasOpenShellVmDriverChildProcess(pid, (args) =>
          deps.runCapture([...args], { ignoreError: true }),
        )
      ) {
        return { reason: "VM driver child process is still attached to the gateway" };
      }
    }
    if (!shouldRequireDockerDriverEnv(platform)) return null;
    return getDockerDriverGatewayRuntimeDriftFromSnapshot({
      processEnv: readProcessEnv(pid),
      processExe: readProcessExe(pid),
      desiredEnv,
      gatewayBin,
    });
  }

  function getDockerDriverGatewayReuseDrift(
    pid: number,
    desiredEnv: Record<string, string>,
    gatewayBin?: string | null,
    trustedServicePid?: number | null,
    platform: NodeJS.Platform = process.platform,
  ): DockerDriverGatewayRuntimeDrift | null {
    if (pid !== trustedServicePid)
      return getDockerDriverGatewayRuntimeDrift(pid, desiredEnv, gatewayBin, platform);
    if (platform === "linux") {
      return getDockerDriverGatewayRuntimeDriftFromSnapshot({
        processEnv: readProcessEnv(pid),
        processExe: readProcessExe(pid),
        desiredEnv,
        gatewayBin,
      });
    }
    if (
      platform === "darwin" &&
      desiredEnv.OPENSHELL_DRIVERS === "docker" &&
      vmDriverProcess.hasOpenShellVmDriverChildProcess(pid, (args) =>
        deps.runCapture([...args], { ignoreError: true }),
      )
    ) {
      return { reason: "VM driver child process is still attached to the gateway" };
    }
    return null;
  }

  function captureProcessArgs(pid: number): string {
    return deps
      .runCapture(["ps", "-p", String(pid), "-o", "args="], {
        ignoreError: true,
      })
      .trim();
  }

  function isDockerDriverGatewayProcess(
    pid: number,
    gatewayBin?: string | null,
    opts: { requireDockerDriverEnv?: boolean } = {},
  ): boolean {
    return isDockerDriverGatewayProcessIdentity({
      pid,
      gatewayBin,
      captureProcessArgs,
      processIdentityMatchesGatewayBinary,
      requireDockerDriverEnv: opts.requireDockerDriverEnv === true,
      hasDockerDriverGatewayEnv,
    });
  }

  function isDockerDriverGatewayProcessAlive(): boolean {
    const pid = getDockerDriverGatewayPid();
    if (pid === null || !isPidAlive(pid)) return false;
    if (
      !isDockerDriverGatewayProcess(pid, resolveOpenShellGatewayBinary(), {
        requireDockerDriverEnv: shouldRequireDockerDriverEnv(),
      })
    ) {
      clearDockerDriverGatewayRuntimeFiles();
      return false;
    }
    return true;
  }

  function readProcessEnvironmentFromPs(pid: number): Record<string, string> | null {
    const command = deps
      .runCapture(["ps", "eww", "-p", String(pid), "-o", "command="], { ignoreError: true })
      .trim();
    const prefix = `${NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV}=`;
    const value = command.split(/\s+/).find((token) => token.startsWith(prefix));
    return value
      ? { [NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV]: value.slice(prefix.length) }
      : null;
  }

  /**
   * Fail-closed recovery probe for every direct gateway process that can still
   * use the selected state directory, including a service-manager replacement
   * whose PID differs from the recorded standalone process.
   */
  function isDockerDriverGatewayStateInUse(): boolean {
    if (isDockerDriverGatewayProcessAlive()) return true;
    if (!deps.runCaptureEx) return true;
    const scan = deps.runCaptureEx(["pgrep", "-f", HOST_GATEWAY_PGREP_PATTERN]);
    if (scan.timedOut || (scan.exitCode !== 0 && scan.exitCode !== 1)) return true;
    if (scan.exitCode === 1) return false;
    const selectedNamespace = gatewayIdForStateDir(getDockerDriverGatewayStateDir());
    const gatewayBin = resolveOpenShellGatewayBinary();
    const lines = scan.stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
    if (lines.length === 0) return true;
    for (const line of lines) {
      const recorded = line.trim();
      if (!/^[1-9]\d*$/.test(recorded)) return true;
      const pid = Number(recorded);
      if (!Number.isSafeInteger(pid) || !isPidAlive(pid)) continue;
      if (!isDockerDriverGatewayProcess(pid, gatewayBin, { requireDockerDriverEnv: false })) {
        return true;
      }
      const processEnv = readProcessEnv(pid) ?? readProcessEnvironmentFromPs(pid);
      if (!processEnv) return true;
      if (processEnv[NEMOCLAW_OPENSHELL_SANDBOX_NAMESPACE_ENV] === selectedNamespace) return true;
    }
    return false;
  }

  function clearDockerDriverGatewayRuntimeFiles(): void {
    fs.rmSync(getDockerDriverGatewayPidFile(), { force: true });
    dockerDriverGatewayRuntimeMarker.clearDockerDriverGatewayRuntimeMarker(
      getDockerDriverGatewayStateDir(),
    );
  }

  function rememberDockerDriverGatewayPid(pid: number): void {
    dockerDriverGatewayRuntimeMarker.writeDockerDriverGatewayPidFile(
      getDockerDriverGatewayPidFile(),
      pid,
    );
  }

  // Bind listener discovery to this factory's liveness and process-identity
  // dependencies. Returning the configured methods keeps onboard on one
  // authoritative runtime instance rather than constructing a second factory.
  const {
    createGatewayServicePortOwnership,
    getDockerDriverGatewayPortListenerPid,
    getDockerDriverGatewayPortListenerScan,
    getGatewayPortListenerRawScan,
    isDockerDriverGatewayPortListener,
  } = createDockerDriverGatewayPortListenerHelpers({
    gatewayPort: currentGatewayPort,
    runCaptureEx:
      deps.runCaptureEx ??
      ((args) => {
        try {
          return { stdout: deps.runCapture([...args]), exitCode: 0, timedOut: false };
        } catch {
          return { stdout: "", exitCode: null, timedOut: false };
        }
      }),
    isPidAlive,
    isDockerDriverGatewayProcess: (pid, gatewayBin, platform) =>
      isDockerDriverGatewayProcess(pid, gatewayBin, {
        requireDockerDriverEnv: shouldRequireDockerDriverEnv(platform),
      }),
  });
  const getDockerDriverGatewayPortListenerPids = (
    portCheck: PortProbeResult,
    opts: DockerDriverGatewayPortListenerOptions = {},
  ): number[] => getDockerDriverGatewayPortListenerScan(portCheck, opts).pids;

  return {
    clearDockerDriverGatewayRuntimeFiles,
    createGatewayServicePortOwnership,
    getDockerDriverGatewayEnv,
    getDockerDriverGatewayPid,
    getDockerDriverGatewayPidFile,
    getDockerDriverGatewayPortListenerScan,
    getGatewayPortListenerRawScan,
    getDockerDriverGatewayPortListenerPids,
    getDockerDriverGatewayPortListenerPid,
    getDockerDriverGatewayReuseDrift,
    getDockerDriverGatewayRuntimeDrift,
    getDockerDriverGatewayRuntimeDriftFromSnapshot,
    getDockerDriverGatewayStateDir,
    isDockerDriverGatewayPortListener,
    isDockerDriverGatewayProcess,
    isDockerDriverGatewayProcessAlive,
    isDockerDriverGatewayStateInUse,
    isPidAlive,
    rememberDockerDriverGatewayPid,
    resolveOpenShellGatewayBinary,
    resolveOpenShellSandboxBinary,
    resolveOpenShellComputeDriverBinary,
    shouldRequireDockerDriverEnv,
  };
}
