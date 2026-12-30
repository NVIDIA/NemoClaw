// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  type BuiltSandboxSettings,
  builtSandboxSettingNames,
  hasLocallyBuiltImage,
} from "../../domain/config/export-evidence";
import { inspectDockerSandboxNameLabeledContainers } from "../../onboard/openshell-docker-sandbox-containers";
import type { SandboxEntry } from "../../state/registry/types";
import { dockerContainerInspectFormat } from "../docker/inspect";

/** Docker prints only the named settings, so no credential in the container leaves Docker. */
function settingsFormat(names: readonly string[]): string {
  const quoted = names.map((name) => JSON.stringify(name)).join(" ");
  return `{{range .Config.Env}}{{if eq (index (split . "=") 0) ${quoted}}}{{json .}}{{println}}{{end}}{{end}}`;
}

function parseSetting(line: string, names: readonly string[]): [string, string] {
  const assignment = String(JSON.parse(line));
  const separator = assignment.indexOf("=");
  const name = assignment.slice(0, separator);
  if (!names.includes(name)) throw new Error("Docker returned an unexpected sandbox setting.");
  return [name, assignment.slice(separator + 1)];
}

/**
 * Read the settings of a sandbox whose image was built on this machine. The container holds them
 * even when the image is gone. Other sandboxes record their settings in the registry.
 */
export function readBuiltSandboxSettings(
  entry: Readonly<SandboxEntry>,
  sandboxId: string,
  deadlineMs: number,
): { readonly builtSettings?: BuiltSandboxSettings } {
  const names = builtSandboxSettingNames(entry.agent);
  if (!hasLocallyBuiltImage(entry) || names.length === 0) return {};
  const observation = inspectDockerSandboxNameLabeledContainers(entry.name);
  const container =
    observation.status === "observed"
      ? observation.rows.find((row) => row.sandboxId === sandboxId)
      : undefined;
  if (!container) throw new Error("The sandbox container could not be found.");
  const output = dockerContainerInspectFormat(settingsFormat(names), container.id, {
    timeout: Math.max(1, deadlineMs - Date.now()),
  });
  const settings = output
    .split("\n")
    .filter(Boolean)
    .map((line) => parseSetting(line, names));
  return { builtSettings: Object.fromEntries(settings) };
}
