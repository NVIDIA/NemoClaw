// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

import { DEFAULT_GATEWAY_PORT } from "./state-dir";
import {
  getTrustedActiveLinuxOpenShellGatewayUserServiceRuntimeEvidence,
  type TrustedActiveLinuxOpenShellGatewayUserServiceRuntimeEvidence,
} from "../docker-driver-gateway-service";
import { loadGatewayManagementDeclaration } from "../gateway-management";
import { canonicalGatewayTargetMatches } from "../gateway-process-identity";
import {
  processEnvironmentUsesSelectedGatewayState,
  readGatewayProcessEnvironment,
} from "./process-environment";
import { readGatewayProcEntry } from "./process-proc-entry";

export interface ManagedServiceRuntimeOwnershipOptions {
  gatewayName: string;
  gatewayPort: number;
  stateDir: string;
  platform: NodeJS.Platform;
  uid: number;
  recoveryRecordedAt?: string;
  requireDefaultDockerDaemon?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ManagedServiceRuntimeOwnershipDeps {
  getServiceRuntimeEvidence?: (
    env: NodeJS.ProcessEnv,
  ) => TrustedActiveLinuxOpenShellGatewayUserServiceRuntimeEvidence | null;
  loadDeclaration?: typeof loadGatewayManagementDeclaration;
  readProcessUid?: (pid: number) => number | null;
  readProcessExecutable?: (pid: number) => string | null;
  readProcessEnvironment?: (pid: number) => Record<string, string> | null;
  normalizeExecutablePath?: (filePath: string) => string;
}

function defaultReadProcessUid(pid: number): number | null {
  try {
    return fs.statSync(`/proc/${String(pid)}`).uid;
  } catch {
    return null;
  }
}

function defaultNormalizeExecutablePath(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function parseEndpointPort(raw: string | undefined): number | null {
  if (!raw?.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.port) return Number(url.port);
    return url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : null;
  } catch {
    return null;
  }
}

function resolveDriverFromProcessEnv(processEnv: Readonly<Record<string, string>>): string | null {
  if (processEnv.NETAVARK_FW?.trim()) return null;
  const driver = processEnv.OPENSHELL_DRIVERS?.trim().toLowerCase();
  if (driver === "docker" && !processEnv.OPENSHELL_PODMAN_SOCKET?.trim()) return "docker";
  if (driver === "podman") return "podman";
  return null;
}

/**
 * Prove runtime-provider ownership from the trusted active Linux systemd gateway service
 * when standalone runtime.json is absent. Fails closed on external supervision,
 * non-default Docker daemons, process identity drift, or restarted un-authored recovery.
 */
export function resolveOwnedManagedServiceGatewayRuntimeProviderId(
  options: ManagedServiceRuntimeOwnershipOptions,
  deps: ManagedServiceRuntimeOwnershipDeps = {},
): string | null {
  if (
    options.platform !== "linux" ||
    options.gatewayPort !== DEFAULT_GATEWAY_PORT ||
    !canonicalGatewayTargetMatches(options.gatewayName, options.gatewayPort)
  ) {
    return null;
  }

  const env = options.env ?? process.env;
  const declarationResult = (deps.loadDeclaration ?? loadGatewayManagementDeclaration)({ env });
  if (!declarationResult.ok) return null;
  const declaration = declarationResult.declaration;
  if (declaration?.mode === "externally-supervised") return null;
  if (
    declaration?.stateDir &&
    path.resolve(declaration.stateDir) !== path.resolve(options.stateDir)
  ) {
    return null;
  }
  if (declaration?.endpoint && parseEndpointPort(declaration.endpoint) !== options.gatewayPort) {
    return null;
  }

  const evidence = (
    deps.getServiceRuntimeEvidence ??
    ((serviceEnv) =>
      getTrustedActiveLinuxOpenShellGatewayUserServiceRuntimeEvidence({
        env: serviceEnv,
        platform: "linux",
      }))
  )(env);
  if (!evidence?.executablePath) return null;

  const readUid = deps.readProcessUid ?? defaultReadProcessUid;
  const readExe = deps.readProcessExecutable ?? ((pid) => readGatewayProcEntry(pid, "exe"));
  const readEnv = deps.readProcessEnvironment ?? readGatewayProcessEnvironment;
  const normalizeExe = deps.normalizeExecutablePath ?? defaultNormalizeExecutablePath;

  const expectedExe = normalizeExe(evidence.executablePath);
  if (readUid(evidence.pid) !== options.uid) return null;
  const exeBefore = readExe(evidence.pid);
  if (!exeBefore || exeBefore.endsWith(" (deleted)") || normalizeExe(exeBefore) !== expectedExe) {
    return null;
  }
  const processEnv = readEnv(evidence.pid);
  const exeAfter = readExe(evidence.pid);
  if (!processEnv || exeAfter !== exeBefore || readUid(evidence.pid) !== options.uid) {
    return null;
  }

  const expectedDbUrl = `sqlite:${path.join(options.stateDir, "openshell.db")}`;
  if (
    processEnv.OPENSHELL_DB_URL !== expectedDbUrl ||
    !processEnvironmentUsesSelectedGatewayState(processEnv, options.stateDir) ||
    processEnv.OPENSHELL_SERVER_PORT?.trim() !== String(options.gatewayPort) ||
    parseEndpointPort(processEnv.OPENSHELL_GRPC_ENDPOINT) !== options.gatewayPort
  ) {
    return null;
  }

  const dockerHost = processEnv.DOCKER_HOST?.trim() || null;
  if (
    (options.requireDefaultDockerDaemon || options.recoveryRecordedAt !== undefined) &&
    dockerHost !== null &&
    dockerHost !== "unix:///var/run/docker.sock"
  ) {
    return null;
  }

  if (options.recoveryRecordedAt !== undefined) {
    // ExecMainStartTimestamp has 1-second resolution; require the upper bound to predate failure.
    const recordedAt = Date.parse(options.recoveryRecordedAt);
    const startedAt = evidence.startedAtMs;
    if (
      startedAt === null ||
      !Number.isFinite(recordedAt) ||
      !Number.isFinite(startedAt) ||
      startedAt + 1_000 >= recordedAt
    ) {
      return null;
    }
  }

  return resolveDriverFromProcessEnv(processEnv);
}
