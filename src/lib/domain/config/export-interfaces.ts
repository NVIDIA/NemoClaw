// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type { V1Alpha1ExportInterfaces } from "../../config/v1alpha1-export";
import { HERMES_DASHBOARD_DEFAULT_PORT } from "../../hermes-dashboard";
import type { VerifiedExportSource } from "./export-evidence";
import type { ExportOmission, ExportOmissionValue } from "./export-omissions";

export const OPENCLAW_DASHBOARD_MIN_PORT = 1024;
export const OPENCLAW_DASHBOARD_MAX_PORT = 65_425;
export const HERMES_TERMINAL_PORT = HERMES_DASHBOARD_DEFAULT_PORT;

export interface ExportInterfaceMapping {
  readonly interfaces?: V1Alpha1ExportInterfaces;
  readonly omissions: readonly ExportOmission[];
}

function omitted(field: string, why: string, value: ExportOmissionValue): ExportOmission {
  return {
    field,
    kind: "omitted",
    message: `${field} is not included in the exported YAML: ${why}`,
    value,
  };
}

function mapOpenClawInterfaces(
  source: Extract<VerifiedExportSource, { agent: "openclaw" }>,
): ExportInterfaceMapping {
  const dashboard = source.interfaces?.dashboard;
  const port = dashboard?.port;
  if (port === undefined) return { omissions: [] };
  const omissions: ExportOmission[] = [];
  if (dashboard?.bind === "0.0.0.0") {
    omissions.push(
      omitted(
        "interfaces.dashboard.bind",
        "v1 binds OpenClaw's dashboard and gateway-backed TUI to sandbox loopback only; use nemoclaw osh -- forward service or sandbox serviceExposures if external reachability is needed.",
        "0.0.0.0",
      ),
    );
  }
  if (port > OPENCLAW_DASHBOARD_MAX_PORT) {
    omissions.push(
      omitted(
        "interfaces.dashboard.port",
        `nvidia.fabric.openclaw requires a sandbox loopback port from ${OPENCLAW_DASHBOARD_MIN_PORT} through ${OPENCLAW_DASHBOARD_MAX_PORT} because OpenClaw reserves port through port + 110; choose a supported port in harness.settings.interfaces.dashboard.port.`,
        port,
      ),
    );
    return { omissions };
  }
  return {
    interfaces: { dashboard: { port } },
    omissions,
  };
}

/**
 * Map verified Classic interface state to v1 `harness.settings.interfaces` and operator-actionable
 * export report lines.
 */
export function mapExportInterfaces(source: VerifiedExportSource): ExportInterfaceMapping {
  switch (source.agent) {
    case "openclaw":
      return mapOpenClawInterfaces(source);
    case "hermes":
      return {
        interfaces: { terminal: { port: HERMES_TERMINAL_PORT } },
        omissions: [],
      };
    case "langchain-deepagents-code":
      return { omissions: [] };
    default:
      source satisfies never;
      throw new Error("Unsupported export agent.");
  }
}
