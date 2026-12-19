// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";

// Historical runtime fixtures must retain their independently trusted operational bytes.
export function selectHistoricalGatewayDriverDiscovery(source: string): string {
  if (source.includes("    const gatewayEnvOptions = {")) {
    const projectedEnv = `    };
    const gatewayEnv = dockerDriverGatewayEnv.buildDockerDriverGatewayEnv(gatewayEnvOptions);
    // Protected qualification also uses this module with the older controller helper.
    // Its config omits the image pin, so retain the gateway's driver override.
    gatewayEnv.OPENSHELL_SANDBOX_RUNTIME_IMAGE = QUALIFIED_SANDBOX_RUNTIME_IMAGE;`;
    assert.ok(source.includes(projectedEnv), "historical gateway environment call boundary");
    source = source
      .replace(
        "    const gatewayEnvOptions = {",
        "    const gatewayEnv = dockerDriverGatewayEnv.buildDockerDriverGatewayEnv({",
      )
      .replace(projectedEnv, "    });");
  }
  if (source.includes("const QUALIFIED_SANDBOX_RUNTIME_IMAGE =")) {
    const guardStart = source.indexOf(
      "    const sandboxRuntimeImage = process.env.OPENSHELL_SANDBOX_RUNTIME_IMAGE;",
    );
    const guardEnd = source.indexOf("    const dockerHost = process.env.DOCKER_HOST;", guardStart);
    assert.ok(
      guardStart >= 0 && guardEnd > guardStart,
      "historical sandbox image guard boundaries",
    );
    source = (source.slice(0, guardStart) + source.slice(guardEnd))
      .replace(/const QUALIFIED_SANDBOX_RUNTIME_IMAGE =\n  "[^"\n]+";\n/u, "")
      .replace("      sandboxRuntimeImage: QUALIFIED_SANDBOX_RUNTIME_IMAGE,\n", "");
    assert.ok(
      !source.includes("QUALIFIED_SANDBOX_RUNTIME_IMAGE"),
      "historical sandbox image fixture",
    );
  }
  const start = source.indexOf("  function resolveOpenShellComputeDriverBinary(");
  if (start === -1) {
    assert.ok(
      !source.includes("resolveOpenShellComputeDriverBinary") &&
        !source.includes("resolveCurrentOpenShellComputePlan"),
      "historical source must not contain partial driver discovery",
    );
    return source;
  }
  const end = source.indexOf("  function getOpenShellDockerSupervisorImage(", start);
  assert.ok(start !== -1 && end > start, "historical driver discovery boundaries");
  const withoutResolver = source.slice(0, start) + source.slice(end);
  const currentImport = `import {
  isPortableExperimentalProfile,
  resolveCurrentOpenShellComputePlan,
} from "./docker-driver-platform";`;
  assert.ok(withoutResolver.includes(currentImport), "historical driver import boundary");
  return withoutResolver
    .replace(
      currentImport,
      'import { isPortableExperimentalProfile } from "./docker-driver-platform";',
    )
    .replace("  resolveOpenShellComputeDriverBinary(driverName?: string): string | null;\n", "")
    .replace("    resolveOpenShellComputeDriverBinary,\n", "");
}

export function selectHistoricalGatewayProcessReader(source: string): string {
  source = selectHistoricalGatewayDriverDiscovery(source);
  const currentImport = 'import { readGatewayProcEntry } from "./gateway/process-proc-entry";\n';
  const currentReader =
    '  function readProcessExe(pid: number): string | null {\n    return readGatewayProcEntry(pid, "exe");\n  }';
  assert.ok(source.includes(currentImport), "historical process reader import boundary");
  assert.ok(source.includes(currentReader), "historical process reader body boundary");
  return source
    .replace(currentImport, "")
    .replace(
      currentReader,
      "  function readProcessExe(pid: number): string | null {\n    try {\n      const procExePath = `/proc/${pid}/exe`;\n      if (!fs.existsSync(procExePath)) return null;\n      return fs.readlinkSync(procExePath);\n    } catch {\n      return null;\n    }\n  }",
    );
}

export function selectPreparedGatewayRuntime(source: string): string {
  // Keep this historical preparation fixture on its already trusted executable reader.
  const historicalSource = selectHistoricalGatewayProcessReader(source);
  return [
    [
      "  getDockerDriverGatewayPid(): number | null;",
      `  getDockerDriverGatewayPreparation(
    versionOutput?: string | null,
    platform?: NodeJS.Platform,
  ): import("./docker-driver-gateway-env").DockerDriverGatewayPreparation;
  getDockerDriverGatewayPid(): number | null;`,
    ],
    [
      `  function getDockerDriverGatewayEnv(
    versionOutput: string | null = null,
    platform: NodeJS.Platform = process.platform,
  ): Record<string, string> {`,
      `  function getDockerDriverGatewayPreparation(
    versionOutput: string | null = null,
    platform: NodeJS.Platform = process.platform,
  ): import("./docker-driver-gateway-env").DockerDriverGatewayPreparation {`,
    ],
    [
      "const gatewayEnv = dockerDriverGatewayEnv.buildDockerDriverGatewayEnv({",
      "const preparation = dockerDriverGatewayEnv.prepareDockerDriverGatewayEnv({",
    ],
    [
      `    if (gatewayEnv.OPENSHELL_LOCAL_TLS_DIR) {
      process.env.OPENSHELL_LOCAL_TLS_DIR = gatewayEnv.OPENSHELL_LOCAL_TLS_DIR;
    }
    return gatewayEnv;`,
      `    if (preparation.gatewayEnv.OPENSHELL_LOCAL_TLS_DIR) {
      process.env.OPENSHELL_LOCAL_TLS_DIR = preparation.gatewayEnv.OPENSHELL_LOCAL_TLS_DIR;
    }
    return preparation;
  }

  function getDockerDriverGatewayEnv(
    versionOutput: string | null = null,
    platform: NodeJS.Platform = process.platform,
  ): Record<string, string> {
    return getDockerDriverGatewayPreparation(versionOutput, platform).gatewayEnv;`,
    ],
    [
      "    getDockerDriverGatewayEnv,",
      "    getDockerDriverGatewayEnv,\n    getDockerDriverGatewayPreparation,",
    ],
  ].reduce((result, [expected, replacement]) => {
    assert.ok(result.includes(expected), `preparation fixture must contain ${expected}`);
    return result.replaceAll(expected, replacement);
  }, historicalSource);
}
