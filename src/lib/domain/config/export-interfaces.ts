// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import type {
  V1Alpha1ExportHarnessSettings,
  V1Alpha1FabricHarnessKind,
} from "../../config/v1alpha1-export";
import { HERMES_DASHBOARD_DEFAULT_PORT } from "../../hermes-dashboard";
import type { VerifiedExportSource } from "./export-evidence";
import type { ExportOmission, ExportOmissionValue } from "./export-omissions";

/**
 * Pi's terminal UI (`interfaces.terminal` + `sdk.enabled: false`) requires Fabric 0.8.0+
 * (NVIDIA/NemoClaw#15130). `v0.1.0` predates that support, so list releases once qualified.
 */
export const V1_RELEASES_WITH_PI_TERMINAL: readonly string[] = [];

export const OPENCLAW_DASHBOARD_MIN_PORT = 1024;
export const OPENCLAW_DASHBOARD_MAX_PORT = 65_425;
export const HERMES_TERMINAL_MIN_PORT = 1024;
export const HERMES_TERMINAL_MAX_PORT = 65_535;
export const HERMES_TERMINAL_DEFAULT_PORT = HERMES_DASHBOARD_DEFAULT_PORT;

const KNOWN_SOURCE_INTERFACES: Readonly<Record<VerifiedExportSource["agent"], readonly string[]>> =
  {
    openclaw: ["dashboard"],
    hermes: ["dashboard", "api", "terminal"],
    pi: ["terminal"],
    "langchain-deepagents-code": [],
  };

const FABRIC_HARNESS_KIND: Readonly<
  Record<VerifiedExportSource["agent"], V1Alpha1FabricHarnessKind>
> = {
  openclaw: "nvidia.fabric.openclaw",
  hermes: "nvidia.fabric.hermes",
  pi: "nvidia.fabric.pi",
  "langchain-deepagents-code": "nvidia.fabric.langchain.deepagents",
};

export function exportFabricAdapter(
  agent: VerifiedExportSource["agent"],
): V1Alpha1FabricHarnessKind {
  return FABRIC_HARNESS_KIND[agent];
}

export interface ExportTerminalChoice {
  readonly enabled?: boolean;
  readonly port?: number;
}

export interface ExportInterfaceMappingOptions {
  readonly v1Release?: string;
  readonly terminal?: ExportTerminalChoice;
  readonly existingSettings?: Readonly<Record<string, unknown>>;
}

export interface ExportInterfaceMapping {
  readonly harnessSettings?: V1Alpha1ExportHarnessSettings;
  readonly omissions: readonly ExportOmission[];
}

type PortResolution = { readonly port?: number; readonly omission?: ExportOmission };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function childObject(parent: unknown, key: string): Record<string, unknown> | undefined {
  if (!isPlainObject(parent)) return undefined;
  const child = parent[key];
  return isPlainObject(child) ? child : undefined;
}

function omitted(field: string, why: string, value?: ExportOmissionValue): ExportOmission {
  return {
    field,
    kind: "omitted",
    message: `${field} is not included in the exported YAML: ${why}`,
    ...(value === undefined ? {} : { value }),
  };
}

function isValidPortInRange(port: unknown, min: number, max: number): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= min && port <= max;
}

function normalizeExistingSettings(
  existingSettings: Readonly<Record<string, unknown>> | undefined,
): V1Alpha1ExportHarnessSettings | undefined {
  if (!existingSettings || Object.keys(existingSettings).length === 0) return undefined;
  return structuredClone(existingSettings) as V1Alpha1ExportHarnessSettings;
}

function mergeHarnessSettings(
  existingSettings: Readonly<Record<string, unknown>> | undefined,
  patch: {
    readonly interfaces?: Record<string, unknown>;
    readonly sdk?: Record<string, unknown>;
  },
): V1Alpha1ExportHarnessSettings | undefined {
  const base: Record<string, unknown> = isPlainObject(existingSettings)
    ? (structuredClone(existingSettings) as Record<string, unknown>)
    : {};
  if (patch.interfaces && Object.keys(patch.interfaces).length > 0) {
    base.interfaces = { ...(childObject(base, "interfaces") ?? {}), ...patch.interfaces };
  }
  if (patch.sdk && Object.keys(patch.sdk).length > 0) {
    base.sdk = { ...(childObject(base, "sdk") ?? {}), ...patch.sdk };
  }
  return Object.keys(base).length > 0 ? (base as V1Alpha1ExportHarnessSettings) : undefined;
}

function enabledExistingInterface(
  existingSettings: Readonly<Record<string, unknown>> | undefined,
  name: string,
): Record<string, unknown> {
  const copy = { ...(childObject(childObject(existingSettings, "interfaces"), name) ?? {}) };
  if (copy.enabled === false) delete copy.enabled;
  return copy;
}

function enabledExistingInterfacePort(
  existingSettings: Readonly<Record<string, unknown>> | undefined,
  interfaceName: string,
): number | undefined {
  const entry = childObject(childObject(existingSettings, "interfaces"), interfaceName);
  if (!entry || entry.enabled === false) return undefined;
  return typeof entry.port === "number" && Number.isInteger(entry.port) ? entry.port : undefined;
}

function hasChoiceOverride(terminal: ExportTerminalChoice | undefined): boolean {
  return terminal?.enabled === true || terminal?.port !== undefined;
}

function unknownInterfaceOmissions(
  agent: VerifiedExportSource["agent"],
  rawInterfaces: unknown,
): ExportOmission[] {
  if (!isPlainObject(rawInterfaces)) return [];
  const known = new Set(KNOWN_SOURCE_INTERFACES[agent]);
  const adapter = exportFabricAdapter(agent);
  return Object.entries(rawInterfaces)
    .filter(([name, value]) => !known.has(name) && value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, value]) =>
      omitted(
        `interfaces.${name}`,
        `${adapter} does not declare interface ${JSON.stringify(name)} in its v1 settings schema.`,
        value as ExportOmissionValue,
      ),
    );
}

function hasConflictingOpenClawPort(
  explicitPort: number | undefined,
  sourcePort: unknown,
  existingDashboardPort: number | undefined,
): boolean {
  return (
    explicitPort === undefined &&
    sourcePort !== undefined &&
    existingDashboardPort !== undefined &&
    sourcePort !== existingDashboardPort
  );
}

function resolveOpenClawDashboardPort(
  sourceDashboard: Record<string, unknown> | undefined,
  terminal: ExportTerminalChoice | undefined,
  existingDashboardPort: number | undefined,
): PortResolution {
  const sourcePort = sourceDashboard?.port;
  if (hasConflictingOpenClawPort(terminal?.port, sourcePort, existingDashboardPort)) {
    return {
      omission: omitted(
        "interfaces.dashboard.port",
        `source dashboard port ${String(sourcePort)} conflicts with existing harness.settings.interfaces.dashboard.port (${String(existingDashboardPort)}); pass --terminal-port <port> or reconcile harness.settings.interfaces.dashboard.port.`,
        sourcePort as ExportOmissionValue,
      ),
    };
  }
  const candidatePort = terminal?.port ?? sourcePort ?? existingDashboardPort;
  if (candidatePort === undefined) {
    return {
      omission: omitted(
        "interfaces.dashboard",
        "no sandbox loopback port is recorded for the OpenClaw Gateway; pass --terminal-port <port> or set harness.settings.interfaces.dashboard.port (1024-65425) in v1 YAML.",
        sourceDashboard as ExportOmissionValue | undefined,
      ),
    };
  }
  if (
    !isValidPortInRange(candidatePort, OPENCLAW_DASHBOARD_MIN_PORT, OPENCLAW_DASHBOARD_MAX_PORT)
  ) {
    return {
      omission: omitted(
        "interfaces.dashboard.port",
        `nvidia.fabric.openclaw requires a sandbox loopback port from ${OPENCLAW_DASHBOARD_MIN_PORT} through ${OPENCLAW_DASHBOARD_MAX_PORT} because OpenClaw reserves port through port + 110; choose a supported port in harness.settings.interfaces.dashboard.port.`,
        candidatePort as ExportOmissionValue,
      ),
    };
  }
  return { port: candidatePort };
}

function openClawSkipOmission(
  sourceDashboard: Record<string, unknown> | undefined,
  terminal: ExportTerminalChoice | undefined,
): ExportOmission | null | undefined {
  if (terminal?.enabled === false) {
    return sourceDashboard === undefined
      ? null
      : omitted(
          "interfaces.dashboard",
          "terminal UI export was disabled (--no-terminal); set harness.settings.interfaces.dashboard.port in v1 YAML to enable the Control UI and openclaw tui.",
          sourceDashboard as ExportOmissionValue,
        );
  }
  if (sourceDashboard === undefined && terminal === undefined) return null;
  if (sourceDashboard?.enabled === false && !hasChoiceOverride(terminal)) {
    return omitted(
      "interfaces.dashboard",
      "the source OpenClaw dashboard is disabled; set harness.settings.interfaces.dashboard.port (1024-65425) in v1 YAML to enable the Control UI and openclaw tui.",
      sourceDashboard as ExportOmissionValue,
    );
  }
  return undefined;
}

function mapOpenClawInterfaces(
  rawInterfaces: unknown,
  options: ExportInterfaceMappingOptions,
): ExportInterfaceMapping {
  const omissions = unknownInterfaceOmissions("openclaw", rawInterfaces);
  const existing = options.existingSettings;
  const sourceDashboard = childObject(rawInterfaces, "dashboard");
  const skip = openClawSkipOmission(sourceDashboard, options.terminal);
  if (skip !== undefined) {
    if (skip !== null) omissions.push(skip);
    return { harnessSettings: normalizeExistingSettings(existing), omissions };
  }

  const resolved = resolveOpenClawDashboardPort(
    sourceDashboard,
    options.terminal,
    enabledExistingInterfacePort(existing, "dashboard"),
  );
  if (resolved.port === undefined) {
    if (resolved.omission) omissions.push(resolved.omission);
    return { harnessSettings: normalizeExistingSettings(existing), omissions };
  }
  if (sourceDashboard?.bind === "0.0.0.0") {
    omissions.push(
      omitted(
        "interfaces.dashboard.bind",
        "v1 binds OpenClaw's dashboard and gateway-backed TUI to sandbox loopback only; use nemoclaw osh -- forward service or sandbox serviceExposures if external reachability is needed.",
        "0.0.0.0",
      ),
    );
  }
  return {
    harnessSettings: mergeHarnessSettings(existing, {
      interfaces: {
        dashboard: { ...enabledExistingInterface(existing, "dashboard"), port: resolved.port },
      },
    }),
    omissions,
  };
}

function unexportedHermesSourceInterfaces(
  rawInterfaces: unknown,
  existingSettings: Readonly<Record<string, unknown>> | undefined,
): ExportOmissionValue | undefined {
  if (!isPlainObject(rawInterfaces)) return undefined;
  const existingInterfaces = childObject(existingSettings, "interfaces") ?? {};
  const remaining: Record<string, ExportOmissionValue> = {};
  if (rawInterfaces.dashboard !== undefined && existingInterfaces.dashboard === undefined) {
    remaining.dashboard = rawInterfaces.dashboard as ExportOmissionValue;
  }
  if (rawInterfaces.api !== undefined && existingInterfaces.api === undefined) {
    remaining.api = rawInterfaces.api as ExportOmissionValue;
  }
  return Object.keys(remaining).length > 0 ? remaining : undefined;
}

function hermesClassicOmission(
  unexportedClassic: ExportOmissionValue | undefined,
  terminalExported: boolean,
): ExportOmission[] {
  if (unexportedClassic === undefined) return [];
  return [
    omitted(
      "interfaces",
      terminalExported
        ? "Classic Hermes api and dashboard settings (including dashboard.tui for browser chat) remain omitted while harness.settings.interfaces.terminal is exported."
        : "Classic Hermes api and dashboard settings (including dashboard.tui, which controls dashboard browser chat rather than the native terminal) are not enabled automatically in v1; pass --terminal or --terminal-port <port>, or set harness.settings.interfaces.terminal.port in v1 YAML to enable the native terminal UI.",
      unexportedClassic,
    ),
  ];
}

function validateExplicitHermesPort(
  explicitPort: unknown,
  v1DashboardPort: number | undefined,
  v1ApiPort: number | undefined,
): PortResolution {
  if (!isValidPortInRange(explicitPort, HERMES_TERMINAL_MIN_PORT, HERMES_TERMINAL_MAX_PORT)) {
    return {
      omission: omitted(
        "interfaces.terminal.port",
        `nvidia.fabric.hermes requires a sandbox loopback port from ${HERMES_TERMINAL_MIN_PORT} through ${HERMES_TERMINAL_MAX_PORT} for interfaces.terminal.port.`,
        explicitPort as ExportOmissionValue,
      ),
    };
  }
  if (v1DashboardPort !== undefined && explicitPort !== v1DashboardPort) {
    return {
      omission: omitted(
        "interfaces.terminal.port",
        `interfaces.terminal.port (${explicitPort}) must match enabled interfaces.dashboard.port (${v1DashboardPort}) in nvidia.fabric.hermes.`,
        explicitPort,
      ),
    };
  }
  if (v1ApiPort !== undefined && explicitPort === v1ApiPort) {
    return {
      omission: omitted(
        "interfaces.terminal.port",
        `interfaces.terminal.port (${explicitPort}) conflicts with enabled interfaces.api.port (${v1ApiPort}).`,
        explicitPort,
      ),
    };
  }
  return { port: explicitPort };
}

function resolveHermesPortFromDashboard(
  sourceDashboard: Record<string, unknown>,
  v1ApiPort: number | undefined,
): PortResolution {
  const publicPort = sourceDashboard.port;
  const internalPort = sourceDashboard.internalPort;
  if (publicPort !== undefined && internalPort !== undefined && publicPort !== internalPort) {
    return {
      omission: omitted(
        "interfaces.terminal.port",
        "Classic Hermes records separate public and internal dashboard ports; pass --terminal-port <port> or set harness.settings.interfaces.terminal.port in v1 YAML.",
        {
          port: publicPort as ExportOmissionValue,
          internalPort: internalPort as ExportOmissionValue,
        },
      ),
    };
  }
  if (
    isValidPortInRange(publicPort, HERMES_TERMINAL_MIN_PORT, HERMES_TERMINAL_MAX_PORT) &&
    publicPort !== v1ApiPort
  ) {
    return { port: publicPort };
  }
  return {
    omission: omitted(
      "interfaces.terminal.port",
      "no unambiguous sandbox loopback port is recorded for Hermes's terminal UI; pass --terminal-port <port> or set harness.settings.interfaces.terminal.port in v1 YAML.",
    ),
  };
}

function resolveHermesDefaultPort(
  choiceEnabled: boolean | undefined,
  v1ApiPort: number | undefined,
): PortResolution {
  if (choiceEnabled === true) {
    return validateExplicitHermesPort(HERMES_TERMINAL_DEFAULT_PORT, undefined, v1ApiPort);
  }
  return {
    omission: omitted(
      "interfaces.terminal.port",
      "nvidia.fabric.hermes requires an explicit port on interfaces.terminal; pass --terminal-port <port> or set harness.settings.interfaces.terminal.port in v1 YAML.",
    ),
  };
}

function resolveHermesTerminalPort(
  sourceDashboard: Record<string, unknown> | undefined,
  sourceTerminal: Record<string, unknown> | undefined,
  terminalChoice: ExportTerminalChoice | undefined,
  v1DashboardPort: number | undefined,
  v1ApiPort: number | undefined,
): PortResolution {
  const explicitPort = terminalChoice?.port ?? sourceTerminal?.port;
  if (explicitPort !== undefined) {
    return validateExplicitHermesPort(explicitPort, v1DashboardPort, v1ApiPort);
  }
  if (v1DashboardPort !== undefined) {
    return validateExplicitHermesPort(v1DashboardPort, v1DashboardPort, v1ApiPort);
  }
  if (sourceDashboard?.enabled === true) {
    return resolveHermesPortFromDashboard(sourceDashboard, v1ApiPort);
  }
  return resolveHermesDefaultPort(terminalChoice?.enabled, v1ApiPort);
}

function hermesSkipOmission(
  sourceTerminal: Record<string, unknown> | undefined,
  terminalChoice: ExportTerminalChoice | undefined,
): ExportOmission | null | undefined {
  if (terminalChoice?.enabled === false) {
    return sourceTerminal === undefined
      ? null
      : omitted(
          "interfaces.terminal",
          "terminal UI export was disabled (--no-terminal); set harness.settings.interfaces.terminal.port in v1 YAML to enable Hermes's terminal UI.",
          sourceTerminal as ExportOmissionValue,
        );
  }
  if (sourceTerminal?.enabled === false && !hasChoiceOverride(terminalChoice)) {
    return omitted(
      "interfaces.terminal",
      "the source Hermes terminal interface is disabled; set harness.settings.interfaces.terminal.port in v1 YAML to enable Hermes's terminal UI.",
      sourceTerminal as ExportOmissionValue,
    );
  }
  if (!hasChoiceOverride(terminalChoice) && sourceTerminal === undefined) return null;
  return undefined;
}

function mapHermesInterfaces(
  rawInterfaces: unknown,
  options: ExportInterfaceMappingOptions,
): ExportInterfaceMapping {
  const omissions = unknownInterfaceOmissions("hermes", rawInterfaces);
  const existing = options.existingSettings;
  const sourceDashboard = childObject(rawInterfaces, "dashboard");
  const sourceTerminal = childObject(rawInterfaces, "terminal");
  const unexportedClassic = unexportedHermesSourceInterfaces(rawInterfaces, existing);
  const skip = hermesSkipOmission(sourceTerminal, options.terminal);
  if (skip !== undefined) {
    omissions.push(...hermesClassicOmission(unexportedClassic, false));
    if (skip !== null) omissions.push(skip);
    return { harnessSettings: normalizeExistingSettings(existing), omissions };
  }

  const resolved = resolveHermesTerminalPort(
    sourceDashboard,
    sourceTerminal,
    options.terminal,
    enabledExistingInterfacePort(existing, "dashboard"),
    enabledExistingInterfacePort(existing, "api"),
  );
  if (resolved.port === undefined) {
    omissions.push(...hermesClassicOmission(unexportedClassic, false));
    if (resolved.omission) omissions.push(resolved.omission);
    return { harnessSettings: normalizeExistingSettings(existing), omissions };
  }

  omissions.push(...hermesClassicOmission(unexportedClassic, true));
  return {
    harnessSettings: mergeHarnessSettings(existing, {
      interfaces: {
        terminal: { ...enabledExistingInterface(existing, "terminal"), port: resolved.port },
      },
    }),
    omissions,
  };
}

function piImplicitSdkReview(
  existing: Readonly<Record<string, unknown>> | undefined,
): ExportOmission | null {
  const existingTerminal = childObject(childObject(existing, "interfaces"), "terminal");
  if (existingTerminal && existingTerminal.enabled !== false) return null;
  return {
    field: "interfaces.terminal",
    kind: "review",
    message:
      "Pi defaults to SDK invocation in v1; set harness.settings.interfaces.terminal: {} and harness.settings.sdk.enabled: false (with a Fabric 0.8.0+ bundle and image) only when you want interactive terminal UI access instead of fabric-agent-ctl invoke.",
  };
}

function piSkipOmission(
  sourceTerminal: Record<string, unknown> | undefined,
  terminalChoice: ExportTerminalChoice | undefined,
  existing: Readonly<Record<string, unknown>> | undefined,
): ExportOmission | null | undefined {
  if (terminalChoice?.enabled === false) {
    return sourceTerminal === undefined
      ? null
      : omitted(
          "interfaces.terminal",
          "terminal UI export was disabled (--no-terminal); v1 keeps Pi SDK invocation enabled.",
          sourceTerminal as ExportOmissionValue,
        );
  }
  if (sourceTerminal?.enabled === false && !hasChoiceOverride(terminalChoice)) {
    return omitted(
      "interfaces.terminal",
      "the source Pi terminal interface is disabled; v1 keeps Pi SDK invocation enabled.",
      sourceTerminal as ExportOmissionValue,
    );
  }
  if (!hasChoiceOverride(terminalChoice) && sourceTerminal === undefined) {
    return piImplicitSdkReview(existing);
  }
  return undefined;
}

function piCompatibilityOmission(
  port: unknown,
  v1Release: string | undefined,
  existing: Readonly<Record<string, unknown>> | undefined,
): ExportOmission | undefined {
  if (port !== undefined) {
    return omitted(
      "interfaces.terminal.port",
      "nvidia.fabric.pi's terminal interface uses a socket launcher and accepts no port; omit the port and set harness.settings.interfaces.terminal: {} with harness.settings.sdk.enabled: false.",
      port as ExportOmissionValue,
    );
  }
  if (v1Release !== undefined && !V1_RELEASES_WITH_PI_TERMINAL.includes(v1Release)) {
    return omitted(
      "interfaces.terminal",
      `Agent Configs release ${JSON.stringify(v1Release)} predates Pi terminal UI support (#15130); deploy with a target bundle and image that include Fabric 0.8.0+ Pi TUI support and set harness.settings.interfaces.terminal: {} with harness.settings.sdk.enabled: false.`,
    );
  }
  if (childObject(existing, "sdk")?.enabled === true) {
    return omitted(
      "interfaces.terminal",
      "Pi's terminal interface requires harness.settings.sdk.enabled: false, which conflicts with existing harness.settings.sdk.enabled: true.",
    );
  }
  return undefined;
}

function mapPiInterfaces(
  rawInterfaces: unknown,
  options: ExportInterfaceMappingOptions,
): ExportInterfaceMapping {
  const omissions = unknownInterfaceOmissions("pi", rawInterfaces);
  const existing = options.existingSettings;
  const sourceTerminal = childObject(rawInterfaces, "terminal");
  const skip = piSkipOmission(sourceTerminal, options.terminal, existing);
  if (skip !== undefined) {
    if (skip !== null) omissions.push(skip);
    return { harnessSettings: normalizeExistingSettings(existing), omissions };
  }

  const incompatible = piCompatibilityOmission(
    options.terminal?.port ?? sourceTerminal?.port,
    options.v1Release,
    existing,
  );
  if (incompatible) {
    omissions.push(incompatible);
    return { harnessSettings: normalizeExistingSettings(existing), omissions };
  }

  omissions.push({
    field: "sdk.enabled",
    kind: "changed",
    before: "true",
    after: "false",
    message:
      "sdk.enabled: Pi's v1 terminal UI requires harness.settings.sdk.enabled: false (disabling fabric-agent-ctl invoke) and a target bundle and image with Fabric 0.8.0+ Pi TUI support (#15130).",
  });
  return {
    harnessSettings: mergeHarnessSettings(existing, {
      interfaces: { terminal: enabledExistingInterface(existing, "terminal") },
      sdk: { enabled: false },
    }),
    omissions,
  };
}

function mapDeepAgentsInterfaces(
  rawInterfaces: unknown,
  options: ExportInterfaceMappingOptions,
): ExportInterfaceMapping {
  const omissions = unknownInterfaceOmissions("langchain-deepagents-code", rawInterfaces);
  if (hasChoiceOverride(options.terminal)) {
    omissions.push(
      omitted(
        "interfaces.terminal",
        "nvidia.fabric.langchain.deepagents declares no v1 terminal UI interface.",
        options.terminal?.port ?? true,
      ),
    );
  }
  return { harnessSettings: normalizeExistingSettings(options.existingSettings), omissions };
}

/**
 * Map Classic interface observations and user terminal intent to v1 `harness.settings`,
 * validated against the selected target release and adapter schema.
 */
export function mapExportInterfaces(
  source: Pick<VerifiedExportSource, "agent" | "interfaces">,
  options: ExportInterfaceMappingOptions = {},
): ExportInterfaceMapping {
  switch (source.agent) {
    case "openclaw":
      return mapOpenClawInterfaces(source.interfaces, options);
    case "hermes":
      return mapHermesInterfaces(source.interfaces, options);
    case "pi":
      return mapPiInterfaces(source.interfaces, options);
    case "langchain-deepagents-code":
      return mapDeepAgentsInterfaces(source.interfaces, options);
    default:
      source.agent satisfies never;
      throw new Error("Unsupported export agent.");
  }
}
