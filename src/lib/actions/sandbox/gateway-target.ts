// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { GATEWAY_PORT } from "../../core/ports";
import {
  registryEntryGatewayPort,
  resolveGatewayName,
  resolveSandboxGatewayName,
  type SandboxGatewayBinding,
} from "../../onboard/gateway-binding";
import * as registry from "../../state/registry";
import { findSandboxAcrossGatewayRoots, isSameRegistryFile } from "../../state/registry/cross-port";

export function getKnownSandboxTarget(sandboxName: string): registry.SandboxEntry | null {
  return findSandboxAcrossGatewayRoots(sandboxName)?.entry ?? null;
}

export function gatewayRegistryCommand(command: string, port = GATEWAY_PORT): string {
  return `NEMOCLAW_GATEWAY_PORT=${port} ${command}`;
}

export function getSandboxRegistryLocation(sandboxName: string): "current" | number | null {
  const hit = findSandboxAcrossGatewayRoots(sandboxName);
  if (!hit) return null;
  if (isSameRegistryFile(hit.registryFile, registry.REGISTRY_FILE)) return "current";
  return hit.registryGatewayPort ?? null;
}

export function listPersistedSandboxTargets(): registry.SandboxEntry[] {
  return registry.listSandboxes().sandboxes;
}

export function getDefaultSandboxTargetName(): string | null {
  return registry.getDefault();
}

export function getKnownSandboxTargetGatewayName(sandboxName = ""): string | null {
  const sb = sandboxName ? getKnownSandboxTarget(sandboxName) : null;
  return sb ? resolveSandboxGatewayName(sb) : null;
}

export function getSelectedGatewayName(): string {
  return resolveGatewayName(GATEWAY_PORT);
}

export function getSandboxTargetGatewayName(sandboxName = ""): string {
  return getKnownSandboxTargetGatewayName(sandboxName) ?? getSelectedGatewayName();
}

/** Resolve a gateway directly from the already-authoritative persisted row. */
export function getPersistedSandboxTargetGatewayName(sandbox: SandboxGatewayBinding): string {
  return resolveSandboxGatewayName(sandbox);
}

/** Resolve the complete canonical gateway binding from one persisted sandbox row. */
export function getPersistedSandboxTargetGateway(
  sandbox: SandboxGatewayBinding & { name: string },
): {
  gatewayName: string;
  gatewayPort: number;
  selectedInProcess: boolean;
} {
  const gatewayPort = registryEntryGatewayPort(sandbox);
  const gatewayName = resolveGatewayName(gatewayPort);
  return { gatewayName, gatewayPort, selectedInProcess: gatewayPort === GATEWAY_PORT };
}

export function gatewayNamePattern(gatewayName: string): RegExp {
  return new RegExp(
    `Gateway:\\s+${gatewayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$)`,
    "i",
  );
}
