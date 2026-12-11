// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

import { createCliOpenShellSandboxLifecycle } from "../../adapters/openshell/sandbox-lifecycle-cli";
import {
  completeManagedStartupForVerifiedCreate,
  finalizeOrdinaryCreateRequest,
  shouldHoldOpenClawInBackupQuiesceBeforeRelease,
} from "./orchestration";

describe("ordinary sandbox create orchestration handoff", () => {
  it("passes the final semantic request and options through the identity-labelled create path", async () => {
    const streamCreate = vi.fn().mockResolvedValue({ status: 0, output: "created" });
    const lifecycle = createCliOpenShellSandboxLifecycle({ capture: vi.fn(), streamCreate });

    const request = finalizeOrdinaryCreateRequest({
      plan: {
        sandboxName: "alpha",
        source: { reference: "/tmp/context/Dockerfile" },
        policyPath: "/tmp/policy.yaml",
        providers: ["nvidia"],
        labels: { "nemoclaw.dev/create-attempt": "nonce-1" },
      },
      gatewayName: "nemoclaw-8091",
      startupCommand: ["env", "MODE=test", "nemoclaw-start"],
      environment: { PATH: "/usr/bin" },
      workingDirectory: "/tmp/context",
      compatibilityPolicyPath: null,
      compatibility: false,
      rebuildPolicySourcePath: null,
    });
    await lifecycle.createSandbox(request, { initialPhase: "create" });

    expect(request).toEqual(
      expect.objectContaining({
        target: { kind: "named", gatewayName: "nemoclaw-8091" },
        source: { reference: "/tmp/context/Dockerfile" },
        policyPath: "/tmp/policy.yaml",
        providers: ["nvidia"],
        startupCommand: ["env", "MODE=test", "nemoclaw-start"],
        workingDirectory: "/tmp/context",
      }),
    );
    expect(streamCreate.mock.calls[0]![1]).toEqual(
      expect.arrayContaining(["--label", "nemoclaw.dev/create-attempt=nonce-1"]),
    );
    expect(streamCreate.mock.calls[0]![3]).toMatchObject({
      cwd: "/tmp/context",
      initialPhase: "create",
    });
  });

  it("preserves the selected rebuild policy when compatibility routing removes GPU options", () => {
    const request = finalizeOrdinaryCreateRequest({
      plan: {
        sandboxName: "alpha",
        source: { reference: "/tmp/context/Dockerfile" },
        policyPath: "/tmp/live-policy.yaml",
        driverConfigJson: JSON.stringify({ docker: { cdi_devices: ["nvidia.com/gpu=all"] } }),
        gpu: {},
      },
      gatewayName: "nemoclaw-8091",
      startupCommand: ["nemoclaw-start"],
      environment: { PATH: "/usr/bin" },
      compatibilityPolicyPath: "/tmp/generated-compatibility-policy.yaml",
      compatibility: true,
      rebuildPolicySourcePath: "/tmp/captured-live-policy.yaml",
    });

    expect(request.policyPath).toBe("/tmp/live-policy.yaml");
    expect(request.gpu).toBeUndefined();
    expect(request.driverConfigJson).toBeUndefined();
  });

  it("requests pre-release OpenClaw backup quiesce only for OpenClaw rebuild or backup-restore flows", () => {
    expect(
      shouldHoldOpenClawInBackupQuiesceBeforeRelease({
        agent: "openclaw",
        rebuildPolicySourcePath: "/tmp/captured-live-policy.yaml",
        restoreBackupPath: null,
      }),
    ).toBe(true);
    expect(
      shouldHoldOpenClawInBackupQuiesceBeforeRelease({
        agent: "openclaw",
        rebuildPolicySourcePath: null,
        restoreBackupPath: "/backups/alpha/latest",
      }),
    ).toBe(true);
    expect(
      shouldHoldOpenClawInBackupQuiesceBeforeRelease({
        agent: "openclaw",
        rebuildPolicySourcePath: null,
        restoreBackupPath: null,
      }),
    ).toBe(false);
    expect(
      shouldHoldOpenClawInBackupQuiesceBeforeRelease({
        agent: "hermes",
        rebuildPolicySourcePath: "/tmp/captured-live-policy.yaml",
        restoreBackupPath: "/backups/alpha/latest",
      }),
    ).toBe(false);
  });

  it.each([
    {
      label: "OpenClaw rebuild with outer rebuild policy and null inner restoreBackupPath",
      agent: "openclaw" as const,
      rebuildPolicySourcePath: "/tmp/captured-live-policy.yaml",
      restoreBackupPath: null,
      expectedHold: true,
    },
    {
      label: "OpenClaw standalone recreate with restoreBackupPath",
      agent: "openclaw" as const,
      rebuildPolicySourcePath: null,
      restoreBackupPath: "/backups/alpha/latest",
      expectedHold: true,
    },
    {
      label: "fresh OpenClaw create without rebuild or restore",
      agent: "openclaw" as const,
      rebuildPolicySourcePath: null,
      restoreBackupPath: null,
      expectedHold: undefined,
    },
    {
      label: "non-OpenClaw managed agent rebuild",
      agent: "hermes" as const,
      rebuildPolicySourcePath: "/tmp/captured-live-policy.yaml",
      restoreBackupPath: "/backups/alpha/latest",
      expectedHold: undefined,
    },
  ])(
    "forwards the backup-quiesce flag through the managed-startup completion handoff for $label",
    ({ agent, rebuildPolicySourcePath, restoreBackupPath, expectedHold }) => {
      const completeProviderManagedStartup = vi.fn().mockReturnValue(null);
      const runtime = {
        completeProviderManagedStartup,
        applyProviderManagedStartupRootRequest: vi.fn(),
        finalizeProviderManagedStartupSharedState: vi.fn(),
        stageOpenClawManagedStartupBackupQuiesce: vi.fn(),
        releaseProviderManagedStartupHold: vi.fn(),
      } as never;

      completeManagedStartupForVerifiedCreate(
        {
          runtimeProvider: {} as never,
          sandboxName: "alpha",
          sandboxId: "sandbox-1",
          bootstrapIdentity: "c".repeat(64),
          request: {
            schemaVersion: 1,
            agent,
            encodedProfile: "encoded",
            profileFingerprint: "d".repeat(64),
            corporateCaB64: null,
          },
          rebuildPolicySourcePath,
          restoreBackupPath,
          expectedContainerId: null,
        },
        {},
        runtime,
      );

      expect(completeProviderManagedStartup).toHaveBeenCalledOnce();
      const callInput = completeProviderManagedStartup.mock.calls[0]?.[0] as {
        readonly holdOpenClawInBackupQuiesce?: boolean;
      };
      expect(callInput.holdOpenClawInBackupQuiesce).toBe(expectedHold);
    },
  );
});
