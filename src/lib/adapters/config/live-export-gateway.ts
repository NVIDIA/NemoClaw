// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import os from "node:os";
import { isValidNemoClawPort } from "../../config/model";
import type { ObservedExportGateway } from "../../domain/config/export-evidence";
import {
  managedGatewayStateRootOwnershipFailure,
  resolveGatewayStateDirForPort,
} from "../../onboard/gateway/state-dir";
import { resolveGatewayName } from "../../onboard/gateway-binding/identity";
import type { SandboxEntry } from "../../state/registry/types";

export function resolveGatewayBinding(entry: Readonly<SandboxEntry>): {
  name: string;
  port: number;
} {
  const port = entry.gatewayPort;
  if (!isValidNemoClawPort(port)) {
    throw new Error("The persisted gateway port is incomplete or invalid.");
  }
  const name = resolveGatewayName(port);
  if (entry.gatewayName !== name) {
    throw new Error("The persisted gateway name and port disagree.");
  }
  return { name, port };
}

/** The NemoClaw gateway that the registry binds to a sandbox, with its ownership. */
export function exportGatewayFor(entry: Readonly<SandboxEntry>): ObservedExportGateway {
  const { name, port } = resolveGatewayBinding(entry);
  const configuredStateDir = process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR?.trim();
  const stateDir = resolveGatewayStateDirForPort({
    configured: configuredStateDir,
    home: os.homedir(),
    port,
  });
  const stateRootOwned =
    managedGatewayStateRootOwnershipFailure(
      { gatewayName: name, gatewayPort: port, stateDir },
      { allowLegacyManagedState: !configuredStateDir },
    ) === null;
  return {
    name,
    port,
    management: stateRootOwned ? "nemoclaw" : "unknown",
    stateRootOwned,
  };
}
