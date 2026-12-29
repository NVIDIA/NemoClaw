// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import YAML from "yaml";

/**
 * What `config export --output -` published for a Tavily sandbox, or that it refused. Podman
 * refuses export; Docker writes the YAML to stdout. The E2E runner replaces each secret it knows
 * with `[REDACTED]` before returning output, so either form counts as the key in the output.
 */
export function tavilyExportOutcome(
  result: { exitCode: number | null; stdout: string; stderr: string },
  sandboxName: string,
  key: string,
) {
  const output = `${result.stdout}\n${result.stderr}`;
  const keyInOutput = output.includes(key) || output.includes("[REDACTED]");
  if (result.exitCode !== 0) {
    return {
      exported: false,
      podmanRefusal: result.stderr.includes("Podman compatibility is deferred"),
      keyInOutput,
    };
  }
  const document = YAML.parse(result.stdout);
  const sandbox = document.spec.sandboxes[sandboxName];
  return {
    exported: true,
    integration: document.spec.integrations?.["tavily-search"],
    integrationRefs: sandbox.agent.integrationRefs,
    plugins: sandbox.harness.settings?.plugins,
    mounts: sandbox.driverConfig?.docker?.mounts,
    pluginVolume: `openclaw-plugins-${document.metadata.uid}`,
    keyInOutput,
  };
}
