// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_GATEWAY_PORT, resolveGatewayStateDirForPort } from "./gateway/state-dir";

export const DOCKER_DRIVER_GATEWAY_RUNTIME_MARKER_VERSION = 1;

export function resolveDockerDriverGatewayStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = env.HOME || os.homedir(),
  gatewayPort: number = DEFAULT_GATEWAY_PORT,
): string {
  return resolveGatewayStateDirForPort({
    configured: env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR,
    home: homeDir,
    port: gatewayPort,
  });
}

export function resolveDockerDriverGatewayPidFile(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = env.HOME || os.homedir(),
): string {
  return path.join(resolveDockerDriverGatewayStateDir(env, homeDir), "openshell-gateway.pid");
}

export type DockerDriverGatewayRuntimeMarker = {
  version: typeof DOCKER_DRIVER_GATEWAY_RUNTIME_MARKER_VERSION;
  pid: number;
  driver: string;
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
  endpoint: string;
  desiredEnvHash: string;
  gatewayBin: string | null;
  openshellVersion: string | null;
  dockerHost: string | null;
  createdAt: string;
};

export type DockerDriverGatewayRuntimeMarkerInput = {
  pid: number;
  desiredEnv: Record<string, string>;
  endpoint: string;
  gatewayBin?: string | null;
  openshellVersion?: string | null;
  dockerHost?: string | null;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  createdAt?: string;
  runtimeProviderId?: string;
};

export type DockerDriverGatewayRuntimeMarkerDrift = { reason: string };

export function hashDockerDriverGatewayEnv(env: Record<string, string>): string {
  const stablePairs = Object.keys(env)
    .sort()
    .map((key) => [key, env[key]] as const);
  return crypto.createHash("sha256").update(JSON.stringify(stablePairs)).digest("hex");
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  const trimmed = String(value ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeGatewayBin(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  if (!normalized) return null;
  try {
    return fs.realpathSync.native(normalized);
  } catch {
    return path.resolve(normalized);
  }
}

export function buildDockerDriverGatewayRuntimeMarker({
  pid,
  desiredEnv,
  endpoint,
  gatewayBin = null,
  openshellVersion = null,
  dockerHost = null,
  platform = process.platform,
  arch = process.arch,
  createdAt = new Date().toISOString(),
  runtimeProviderId = desiredEnv.NEMOCLAW_RUNTIME_PROVIDER_ID ?? "docker",
}: DockerDriverGatewayRuntimeMarkerInput): DockerDriverGatewayRuntimeMarker {
  const driver = runtimeProviderId.trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(driver)) {
    throw new Error("Gateway runtime provider identity is invalid.");
  }
  return {
    version: DOCKER_DRIVER_GATEWAY_RUNTIME_MARKER_VERSION,
    pid,
    driver,
    platform,
    arch,
    endpoint,
    desiredEnvHash: hashDockerDriverGatewayEnv(desiredEnv),
    gatewayBin: normalizeGatewayBin(gatewayBin),
    openshellVersion: normalizeOptionalString(openshellVersion),
    dockerHost: normalizeOptionalString(dockerHost),
    createdAt,
  };
}

function isRuntimeMarker(value: unknown): value is DockerDriverGatewayRuntimeMarker {
  if (!value || typeof value !== "object") return false;
  const marker = value as Partial<DockerDriverGatewayRuntimeMarker>;
  return (
    marker.version === DOCKER_DRIVER_GATEWAY_RUNTIME_MARKER_VERSION &&
    typeof marker.driver === "string" &&
    /^[a-z][a-z0-9-]{0,63}$/u.test(marker.driver) &&
    Number.isInteger(marker.pid) &&
    typeof marker.platform === "string" &&
    typeof marker.arch === "string" &&
    typeof marker.endpoint === "string" &&
    typeof marker.desiredEnvHash === "string" &&
    (typeof marker.gatewayBin === "string" || marker.gatewayBin === null) &&
    (typeof marker.openshellVersion === "string" || marker.openshellVersion === null) &&
    (typeof marker.dockerHost === "string" || marker.dockerHost === null) &&
    typeof marker.createdAt === "string"
  );
}

export function parseDockerDriverGatewayRuntimeMarker(
  raw: string,
): DockerDriverGatewayRuntimeMarker | null {
  try {
    const parsed = JSON.parse(raw);
    return isRuntimeMarker(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readDockerDriverGatewayRuntimeMarker(
  markerPath: string,
): DockerDriverGatewayRuntimeMarker | null {
  try {
    return parseDockerDriverGatewayRuntimeMarker(fs.readFileSync(markerPath, "utf-8"));
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return null;
    }
    return null;
  }
}

export type OwnedDockerDriverGatewayRuntimeFileState =
  | { status: "ok"; content: string }
  | { status: "missing" }
  | { status: "untrusted" };

/** Read a current-user runtime authority file without following links, distinguishing absence from untrusted state. */
export function readOwnedDockerDriverGatewayRuntimeFileState(
  filePath: string,
  uid: number,
): OwnedDockerDriverGatewayRuntimeFileState {
  if (typeof fs.constants.O_NOFOLLOW !== "number") return { status: "untrusted" };
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.size > 64 * 1024) {
      return { status: "untrusted" };
    }
    return { status: "ok", content: fs.readFileSync(descriptor, "utf8") };
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return { status: "missing" };
    }
    return { status: "untrusted" };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

/** Read a current-user runtime authority file without following links. */
export function readOwnedDockerDriverGatewayRuntimeFile(
  filePath: string,
  uid: number,
): string | null {
  const result = readOwnedDockerDriverGatewayRuntimeFileState(filePath, uid);
  return result.status === "ok" ? result.content : null;
}

export function writeDockerDriverGatewayRuntimeMarker(
  markerPath: string,
  marker: DockerDriverGatewayRuntimeMarker,
): void {
  fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });
  fs.chmodSync(markerPath, 0o600);
}

export function getDockerDriverGatewayRuntimeMarkerPath(stateDir: string): string {
  return path.join(stateDir, "runtime.json");
}

export function clearDockerDriverGatewayRuntimeMarker(stateDir: string): void {
  fs.rmSync(getDockerDriverGatewayRuntimeMarkerPath(stateDir), { force: true });
}

export function writeDockerDriverGatewayPidFile(pidFile: string, pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  fs.mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(pidFile, `${pid}\n`, { encoding: "utf-8", mode: 0o600 });
}

export function writeDockerDriverGatewayRuntimeMarkerForStateDir(
  stateDir: string,
  input: DockerDriverGatewayRuntimeMarkerInput,
): void {
  writeDockerDriverGatewayRuntimeMarker(
    getDockerDriverGatewayRuntimeMarkerPath(stateDir),
    buildDockerDriverGatewayRuntimeMarker(input),
  );
}

export function getDockerDriverGatewayRuntimeMarkerDrift(
  marker: DockerDriverGatewayRuntimeMarker | null,
  expected: DockerDriverGatewayRuntimeMarkerInput,
): DockerDriverGatewayRuntimeMarkerDrift | null {
  if (!marker) return { reason: "missing Docker-driver runtime marker" };
  const desired = buildDockerDriverGatewayRuntimeMarker(expected);
  if (marker.pid !== desired.pid)
    return { reason: `runtime marker pid=${marker.pid} (expected ${desired.pid})` };
  if (marker.driver !== desired.driver) {
    return {
      reason: `runtime marker provider=${marker.driver} (expected ${desired.driver})`,
    };
  }
  if (marker.platform !== desired.platform) {
    return { reason: `runtime marker platform=${marker.platform} (expected ${desired.platform})` };
  }
  if (marker.arch !== desired.arch) {
    return { reason: `runtime marker arch=${marker.arch} (expected ${desired.arch})` };
  }
  if (marker.endpoint !== desired.endpoint) {
    return { reason: `runtime marker endpoint=${marker.endpoint} (expected ${desired.endpoint})` };
  }
  if (marker.desiredEnvHash !== desired.desiredEnvHash) {
    return { reason: "runtime marker env hash does not match desired Docker-driver env" };
  }
  if (marker.gatewayBin !== desired.gatewayBin) {
    return {
      reason: `runtime marker gateway=${marker.gatewayBin || "<unset>"} (expected ${desired.gatewayBin || "<unset>"})`,
    };
  }
  if (
    expected.openshellVersion !== undefined &&
    marker.openshellVersion !== desired.openshellVersion
  ) {
    return {
      reason: `runtime marker openshell=${marker.openshellVersion || "<unknown>"} (expected ${desired.openshellVersion || "<unknown>"})`,
    };
  }
  if (marker.dockerHost !== desired.dockerHost) {
    return {
      reason: `runtime marker DOCKER_HOST=${marker.dockerHost || "<unset>"} (expected ${desired.dockerHost || "<unset>"})`,
    };
  }
  return null;
}

export function getDockerDriverGatewayRuntimeMarkerDriftForStateDir(
  stateDir: string,
  expected: DockerDriverGatewayRuntimeMarkerInput,
): DockerDriverGatewayRuntimeMarkerDrift | null {
  return getDockerDriverGatewayRuntimeMarkerDrift(
    readDockerDriverGatewayRuntimeMarker(getDockerDriverGatewayRuntimeMarkerPath(stateDir)),
    expected,
  );
}
