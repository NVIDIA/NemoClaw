// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  raw,
  mockSearchLiveSource,
  mockSupportedLiveSource,
  exportLiveSource,
} from "../../../../test/support/config-export-harness";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import { MessagingSetupApplier } from "../../messaging/applier/setup-applier";
import { compactSandboxMessagingPlanForPersistence } from "../../messaging/persistence";
import type { SandboxEntry } from "../../state/registry/types";
import { entry } from "./live-export-source-test-fixture";

describe("default OpenClaw registry agent export", () => {
  // Onboarding records the default OpenClaw agent as null; older rows omit the field.
  const { agent: _agent, ...withoutAgent } = entry;
  // Onboarding persists the compact plan, which the registry entry type does not model.
  const onboardedMessaging = {
    schemaVersion: 1,
    plan: compactSandboxMessagingPlanForPersistence(
      MessagingSetupApplier.emptyPlan("alpha", "openclaw"),
    ),
  } as unknown as SandboxEntry["messaging"];

  it.each([
    ["null", { ...entry, agent: null }],
    ["absent", withoutAgent],
  ] as const)(
    "exports OpenClaw when the registry agent is %s and no channel is configured",
    async (_label, row) => {
      mockSupportedLiveSource(3, 3, { ...row, messaging: onboardedMessaging });
      const { result, writeStdout, publish } = await exportLiveSource();

      expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
      const document = asExportedConfig(YAML.parse(writeStdout.mock.calls[0]![0]));
      expect(document.spec.sandboxes.alpha!.harness.kind).toBe("nvidia.fabric.openclaw");
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it("exports OpenClaw Tavily when the registry agent is null", async () => {
    mockSearchLiveSource("tavily", "openclaw", null);
    const { result, writeStdout } = await exportLiveSource();

    expect(result).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    const document = asExportedConfig(YAML.parse(writeStdout.mock.calls[0]![0]));
    expect(document.spec.sandboxes.alpha!.agent.integrationRefs).toEqual(["tavily-search"]);
    expect(raw.getProviderProfile).toHaveBeenCalledWith(
      { id: "tavily", workspace: "default" },
      { signal: expect.any(AbortSignal) },
    );
  });
});
