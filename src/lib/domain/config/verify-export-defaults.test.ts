// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import YAML from "yaml";
import { describe, expect, it } from "vitest";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import { snapshot, tunedSnapshot } from "./export-source-test-fixture";

function explicitOpenClawDefaultsSnapshot() {
  return tunedSnapshot({
    NEMOCLAW_CONTEXT_WINDOW: "131072",
    NEMOCLAW_MAX_TOKENS: "4096",
    NEMOCLAW_REASONING: "false",
    NEMOCLAW_REASONING_EFFORT: "default",
    NEMOCLAW_AGENT_TIMEOUT: "600",
  });
}

describe("effective v1alpha1 export defaults (#12132)", () => {
  it("preserves source values whether their startup inputs were explicit or omitted", async () => {
    const baseline = await exportSnapshots([snapshot()]);
    const explicit = await exportSnapshots([explicitOpenClawDefaultsSnapshot()]);
    expect(explicit.outcome.ok).toBe(true);
    expect(explicit.writeStdout.mock.calls).toEqual(baseline.writeStdout.mock.calls);
    const config = asExportedConfig(YAML.parse(explicit.writeStdout.mock.calls[0]![0]));
    const sandbox = config.spec.sandboxes.alpha!;
    // contextWindow has no v1 route-override home, so only the model carries over.
    // maxTokens and the timeout are always exported; the other tuning has no v1 home.
    expect(sandbox.agent.inference.routes[0]!.overrides).toEqual({
      model: "gpt-5",
      maxTokens: 4096,
    });
    expect(sandbox.harness).toEqual({
      kind: "nvidia.fabric.openclaw",
      runtime: { timeout_seconds: 600 },
      settings: {
        interfaces: { dashboard: { port: 18_789 } },
        tools: { toolSearch: true },
      },
    });
  });
});
