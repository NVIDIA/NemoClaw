// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { expectNoSandboxDelete } from "../../../../test/helpers/rebuild-delete-assertions";
import {
  createRebuildFlowHarness,
  installRebuildFlowTestHooks,
} from "../../../../test/helpers/rebuild-flow-generic-harness";
import { nativeProviderRebuildScenario } from "./rebuild-flow-test-fixtures";

describe("rebuildSandbox flow: legacy NVIDIA compatibility", () => {
  installRebuildFlowTestHooks();

  it.each(["openclaw", undefined])(
    "rejects legacy NVIDIA with agent %s before backup or deletion (#14323)",
    async (agent) => {
      const harness = createRebuildFlowHarness({
        sandboxEntry: {
          agent,
          provider: "nvidia-prod",
          model: "test/model",
          credentialEnv: "NVIDIA_API_KEY",
        },
      });
      const entryBefore = structuredClone(harness.getSandboxEntry());
      await expect(
        harness.rebuildSandbox("alpha", ["--yes", "--force"], { throwOnError: true }),
      ).rejects.toThrow("Legacy NVIDIA Endpoints rebuild is unsupported");
      expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
      expectNoSandboxDelete(harness.runOpenshellSpy);
      expect(harness.onboardSpy).not.toHaveBeenCalled();
      expect(harness.removeSandboxRegistryEntrySpy).not.toHaveBeenCalled();
      expect(harness.getSandboxEntry()).toEqual(entryBefore);
      const diagnostics = harness.errorSpy.mock.calls.flat().map(String).join("\n");
      expect(diagnostics).toContain("onboard --name <new-sandbox-name>");
      expect(diagnostics).toContain("different sandbox name");
      expect(diagnostics).toContain("select NVIDIA Endpoints");
      expect(diagnostics).toContain("transfer-state-manually");
      expect(diagnostics).toContain("Keep the original sandbox and any backups");
    },
  );

  it("keeps native NVIDIA rebuilds supported (#14323)", async () => {
    const { overrides } = nativeProviderRebuildScenario(false);
    const harness = createRebuildFlowHarness(overrides);
    Object.assign(harness.session, {
      sandboxName: "alpha",
      provider: "nvidia-prod",
      model: "test/model",
      credentialEnv: overrides.sandboxEntry.credentialEnv,
    });
    await expect(
      harness.rebuildSandbox("alpha", ["--yes", "--force"], { throwOnError: true }),
    ).resolves.toBeUndefined();
    expect(harness.backupSandboxStateSpy).toHaveBeenCalledOnce();
    expect(harness.onboardSpy).toHaveBeenCalledOnce();
  });
});
