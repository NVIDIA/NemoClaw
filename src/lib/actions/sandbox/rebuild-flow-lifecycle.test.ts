// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import { expectNoSandboxDelete } from "../../../../test/helpers/rebuild-delete-assertions";
import { makePlan } from "../../../../test/helpers/messaging-conflict-fixtures";
import {
  createRebuildFlowHarness,
  createHarnessTempDir,
  installRebuildFlowTestHooks,
  originalSandboxName,
  portableAgentLifecycle,
  snapshotEnv,
  tempFiles,
} from "../../../../test/helpers/rebuild-flow-generic-harness";
import { makePreparedRecoveryManifest } from "./rebuild-flow-test-fixtures";
import * as policies from "../../policy";
import { parseNetworkPolicies } from "../../policy/preset-parsing";
import { HERMES_API_PORT_ENV, resolveOnboardHermesApiPort } from "../../onboard/hermes-api-port";
import { enforceRemovedImmutabilityMigrationBoundary } from "../../state/migrations/removed-immutability";
import type { SandboxRuntimeSnapshot } from "../../state/registry/runtime-snapshot";
import { openClawLifecycle, registry } from "../../../../test/helpers/rebuild-flow-harness";

const enforceRemovedImmutabilityMigrationBoundaryReal = enforceRemovedImmutabilityMigrationBoundary;

function dockerGpuRuntimeSnapshot(device = "nvidia.com/gpu=0"): SandboxRuntimeSnapshot {
  return {
    schemaVersion: 1,
    providerId: "docker",
    providerHandle: "provider-handle",
    lifecycleState: "running",
    lifecycleGeneration: "generation-1",
    runtime: {
      schemaVersion: 1,
      providerId: "docker",
      runtime: { kind: "docker-container", handle: "c".repeat(64) },
      acceleration: { kind: "gpu", vendor: "nvidia", devices: [device] },
    },
  };
}

describe("rebuildSandbox flow: lifecycle", () => {
  installRebuildFlowTestHooks();

  it.each([undefined, "/srv/nemoclaw/recreated-gateway"])(
    "uses the recorded gateway directory during rebuild unless explicitly overridden (%s)",
    async (explicitStateDir) => {
      const originalStateDir = "/srv/nemoclaw/original-gateway";
      const restoreEnv = snapshotEnv(["NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR"]);
      try {
        process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR = explicitStateDir ?? "";
        const observed: (string | undefined)[] = [];
        const harness = createRebuildFlowHarness({
          sandboxEntry: { openshellGatewayStateDir: originalStateDir },
          preflightAuthoritativeRebuildTarget: () => {
            observed.push(process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR);
          },
          onboard: () => {
            const actualStateDir = process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR;
            observed.push(actualStateDir);
            registry.updateSandbox("alpha", { openshellGatewayStateDir: actualStateDir });
          },
        });
        await harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true });
        expect(observed).toEqual([
          explicitStateDir ?? originalStateDir,
          explicitStateDir ?? originalStateDir,
        ]);
        expect(harness.getSandboxEntry().openshellGatewayStateDir).toBe(
          explicitStateDir ?? originalStateDir,
        );
        expect(process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR).toBe(explicitStateDir ?? "");
      } finally {
        restoreEnv();
      }
    },
  );

  it("restores the caller gateway directory after rebuild preflight fails", async () => {
    const restoreEnv = snapshotEnv(["NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR"]);
    try {
      process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR = "";
      let observed: string | undefined;
      const harness = createRebuildFlowHarness({
        sandboxEntry: { openshellGatewayStateDir: "/srv/nemoclaw/original-gateway" },
        preflightAuthoritativeRebuildTarget: () => {
          observed = process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR;
          throw new Error("injected preflight failure");
        },
      });
      await expect(
        harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
      ).rejects.toThrow("Replacement onboarding preflight failed");
      expect(observed).toBe("/srv/nemoclaw/original-gateway");
      expect(process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR).toBe("");
      expectNoSandboxDelete(harness.runOpenshellSpy);
    } finally {
      restoreEnv();
    }
  });

  it.each([undefined, "8650"])(
    "keeps a rebuilt Hermes API port from pinning the next sandbox (caller value: %s) (#13628)",
    async (callerPort) => {
      const restoreEnv = snapshotEnv([HERMES_API_PORT_ENV]);
      try {
        void (callerPort === undefined
          ? delete process.env[HERMES_API_PORT_ENV]
          : (process.env[HERMES_API_PORT_ENV] = callerPort));
        const ports = { alpha: 8642, beta: 8643 } as Record<string, number>;
        const getSandbox = (name: string) => ({ name, hermesApiPort: ports[name] });
        let rebuiltPort: number | undefined;
        const harness = createRebuildFlowHarness({
          onboard: () => {
            rebuiltPort = resolveOnboardHermesApiPort("alpha", {
              getSandbox,
              allowRegisteredOverride: true,
            });
          },
        });
        await harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true });

        expect(rebuiltPort).toBe(callerPort ? Number(callerPort) : 8642);
        expect(process.env[HERMES_API_PORT_ENV]).toBe(callerPort);
        expect(
          resolveOnboardHermesApiPort("beta", { getSandbox, allowRegisteredOverride: true }),
        ).toBe(callerPort ? Number(callerPort) : 8643);
      } finally {
        restoreEnv();
      }
    },
  );

  it("restores the caller Hermes port when replacement onboarding fails after publication (#13628)", async () => {
    const restoreEnv = snapshotEnv([HERMES_API_PORT_ENV]);
    try {
      delete process.env[HERMES_API_PORT_ENV];
      const ports = { alpha: 8642, beta: 8643 } as Record<string, number>;
      const getSandbox = (name: string) => ({ name, hermesApiPort: ports[name] });
      let publishedPort: number | undefined;
      const harness = createRebuildFlowHarness({
        onboard: () => {
          publishedPort = resolveOnboardHermesApiPort("alpha", {
            getSandbox,
            allowRegisteredOverride: true,
          });
          throw new Error("injected post-publication onboarding failure");
        },
      });

      await expect(
        harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
      ).rejects.toThrow("Recreate failed (sandbox destroyed)");
      expect(publishedPort).toBe(8642);
      expect(process.env[HERMES_API_PORT_ENV]).toBeUndefined();
      expect(
        resolveOnboardHermesApiPort("beta", { getSandbox, allowRegisteredOverride: true }),
      ).toBe(8643);
    } finally {
      restoreEnv();
    }
  });

  it.each(["relative/gateway", "/"])(
    "rejects an unsafe recorded gateway directory before rebuild effects (%s)",
    async (openshellGatewayStateDir) => {
      const restoreEnv = snapshotEnv(["NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR"]);
      try {
        delete process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR;
        const harness = createRebuildFlowHarness({ sandboxEntry: { openshellGatewayStateDir } });
        await expect(
          harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
        ).rejects.toThrow(/gateway state directory|shared NemoClaw state root/u);
        expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
        expect(harness.onboardSpy).not.toHaveBeenCalled();
        expectNoSandboxDelete(harness.runOpenshellSpy);
        expect(process.env.NEMOCLAW_OPENSHELL_GATEWAY_STATE_DIR).toBeUndefined();
      } finally {
        restoreEnv();
      }
    },
  );

  it("rejects schema-5 before rebuild effects and rechecks under the lifecycle lock (#9203)", async () => {
    const guard = vi
      .spyOn(portableAgentLifecycle, "assertHermesPortableCommandUnavailable")
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error("schema-5 appeared");
      });
    const harness = createRebuildFlowHarness();

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("schema-5 appeared");

    expect(guard).toHaveBeenNthCalledWith(1, "alpha", "sandbox:rebuild");
    expect(guard).toHaveBeenNthCalledWith(2, "alpha", "sandbox:rebuild");
    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
    expectNoSandboxDelete(harness.runOpenshellSpy);
  });

  it("carries the messaging recheck through backup and refuses deletion after port drift", async () => {
    const check = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Teams port ownership changed"));
    const harness = createRebuildFlowHarness({ preflightMessagingConflicts: check });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Teams port ownership changed");
    expect(check).toHaveBeenCalledTimes(2);
    expect(harness.backupSandboxStateSpy).toHaveBeenCalledOnce();
    expect(harness.prepareMcpBridgesForRebuildSpy).toHaveBeenCalledOnce();
    expectNoSandboxDelete(harness.runOpenshellSpy);
    expect(harness.onboardSpy).not.toHaveBeenCalled();
  });

  it("retains replacement recovery when Teams forwarding fails after the source is deleted", async () => {
    const check = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Teams webhook port 3978 is occupied by nc (PID 4321)"));
    const harness = createRebuildFlowHarness({
      preflightMessagingConflicts: check,
      buildMessagingRebuildPlan: () =>
        makePlan("alpha", {
          workflow: "rebuild",
          channels: [
            {
              channelId: "teams",
              displayName: "Microsoft Teams",
              authMode: "token-paste",
              active: true,
              selected: true,
              configured: true,
              disabled: false,
              inputs: [],
              hooks: [],
              hostForward: { channelId: "teams", port: 3978, label: "Microsoft Teams webhook" },
            },
          ],
        }),
    });
    harness.ensureMessagingHostForwardAfterRebuildSpy.mockResolvedValue(false);

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Teams webhook port 3978 is occupied by nc (PID 4321)");
    expect(check).toHaveBeenCalledTimes(3);
    expect(harness.onboardSpy).toHaveBeenCalledOnce();
    expect(harness.removeSandboxRegistryEntryWithReceiptSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(harness.backupPath)).toBe(true);
    expect(fs.existsSync(path.join(harness.backupPath, ".nemoclaw-rebuild-recovery.json"))).toBe(
      true,
    );
  });

  it("rejects a multi-agent sandbox before backup, onboard, or deletion", async () => {
    const harness = createRebuildFlowHarness({
      sandboxEntry: { agents: [{ name: "openclaw" }, { name: "hermes" }] },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Multi-agent sandbox rebuild is not yet supported");

    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
    expect(harness.removeSandboxRegistryEntryWithReceiptSpy).not.toHaveBeenCalled();
    expectNoSandboxDelete(harness.runOpenshellSpy);
  });

  it("blocks an unsafe removed-immutability record before rebuild effects", async () => {
    const stateDir = createHarnessTempDir("nemoclaw-rebuild-unsafe-retired-state-");
    fs.mkdirSync(path.join(stateDir, "shields-alpha.json"));
    const harness = createRebuildFlowHarness();
    harness.enforceRemovedImmutabilityMigrationBoundarySpy.mockImplementation(
      (sandboxName: string, options: { readonly allowStateRecord?: boolean } = {}) =>
        enforceRemovedImmutabilityMigrationBoundaryReal(sandboxName, {
          ...options,
          stateDir,
        }),
    );

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow(/Blocking paths to quarantine/u);

    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
    expect(harness.removeSandboxRegistryEntryWithReceiptSpy).not.toHaveBeenCalled();
    expect(harness.retireRemovedImmutabilityStateRecordSpy).not.toHaveBeenCalled();
    expectNoSandboxDelete(harness.runOpenshellSpy);
  });

  it("keeps the original sandbox when the workspace backup is incomplete (#10639)", async () => {
    const harness = createRebuildFlowHarness();
    harness.backupSandboxStateSpy.mockReturnValue({
      success: false,
      backedUpDirs: ["extensions"],
      failedDirs: ["workspace"],
      backedUpFiles: [],
      failedFiles: [],
      manifest: {
        agentType: "openclaw",
        dir: "/sandbox/.openclaw",
        backupPath: harness.backupPath,
        timestamp: "2026-06-01T00:00:00.000Z",
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Failed to back up sandbox state");

    expect(harness.backupSandboxStateSpy).toHaveBeenCalledOnce();
    expect(harness.retireRemovedImmutabilityStateRecordSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
    expect(harness.removeSandboxRegistryEntryWithReceiptSpy).not.toHaveBeenCalled();
    expectNoSandboxDelete(harness.runOpenshellSpy);
  });

  it("recreates with the provider-captured exact GPU before rebuild restore (#10758)", async () => {
    const harness = createRebuildFlowHarness({
      sandboxEntry: {
        sandboxGpuMode: "auto",
        sandboxGpuEnabled: true,
        sandboxGpuDevice: null,
      },
      backupRuntimeSnapshot: dockerGpuRuntimeSnapshot(),
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).resolves.toBeUndefined();

    expect(harness.onboardSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxGpu: "enable",
        sandboxGpuDevice: "nvidia.com/gpu=0",
      }),
    );
    const deleteCall = harness.runOpenshellSpy.mock.calls.findIndex(
      (call) => Array.isArray(call[0]) && call[0].join(" ") === "sandbox delete -g nemoclaw alpha",
    );
    expect(harness.backupSandboxStateSpy.mock.invocationCallOrder[0]).toBeLessThan(
      harness.runOpenshellSpy.mock.invocationCallOrder[deleteCall],
    );
    expect(harness.runOpenshellSpy.mock.invocationCallOrder[deleteCall]).toBeLessThan(
      harness.onboardSpy.mock.invocationCallOrder[0],
    );
    expect(harness.onboardSpy.mock.invocationCallOrder[0]).toBeLessThan(
      harness.restoreSandboxStateSpy.mock.invocationCallOrder[0],
    );
  });

  it("keeps the source sandbox when captured GPU authority conflicts with opt-out (#10758)", async () => {
    const harness = createRebuildFlowHarness({
      sandboxEntry: {
        sandboxGpuMode: "0",
        sandboxGpuEnabled: false,
        sandboxGpuDevice: null,
      },
      backupRuntimeSnapshot: dockerGpuRuntimeSnapshot(),
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow(/captured sandbox GPU authority cannot be replayed safely/iu);

    expect(harness.backupSandboxStateSpy).toHaveBeenCalledOnce();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
    expectNoSandboxDelete(harness.runOpenshellSpy);
  });

  it("observes current MCP sources, recreates with the captured policy, and restores OpenClaw", async ({
    onTestFinished,
  }) => {
    const restoreEnv = snapshotEnv(["NEMOCLAW_RECREATE_WITHOUT_BACKUP"]);
    onTestFinished(restoreEnv);
    process.env.NEMOCLAW_RECREATE_WITHOUT_BACKUP = "0";
    let innerBackupMarker: string | undefined;
    let recreatedPolicy: string | undefined;
    let rebuildPolicySourcePath: string | undefined;
    const mcpEntry = {
      server: "github",
      url: "https://mcp.example.test/mcp",
      env: ["GITHUB_TOKEN"],
      providerName: "nemoclaw-mcp-alpha-github",
      policyName: "mcp-bridge-github",
      adapter: "openclaw-config",
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
    };
    const completePolicy = [
      "version: 1",
      "network_policies:",
      "  durable_user_policy: {}",
      "  mcp_bridge_github:",
      "    endpoints:",
      "      - credential_binding:",
      "          provider: nemoclaw-mcp-alpha-github",
      "",
    ].join("\n");
    const harness = createRebuildFlowHarness({
      applyPreset: () => true,
      sandboxEntry: {},
      mcpPreparation: {
        entries: [mcpEntry],
        detachedProviderEntries: [mcpEntry],
        policyHandoff: completePolicy,
      },
      onboard: (_session, options) => {
        innerBackupMarker = process.env.NEMOCLAW_RECREATE_WITHOUT_BACKUP;
        rebuildPolicySourcePath = String(options.rebuildPolicySourcePath);
        recreatedPolicy = fs.readFileSync(rebuildPolicySourcePath, "utf8");
      },
    });
    harness.enforceRemovedImmutabilityMigrationBoundarySpy.mockReturnValue({
      stateRecord: "/tmp/shields-alpha.json",
      recoveryArtifacts: [],
    });
    await expect(
      harness.rebuildSandbox("alpha", ["--yes", "--verbose"], {
        throwOnError: true,
      }),
    ).resolves.toBeUndefined();

    expect(harness.backupSandboxStateSpy).toHaveBeenCalledOnce();
    expect(harness.backupSandboxStateSpy).toHaveBeenCalledWith("alpha", {
      deadlineMs: expect.any(Number),
    });
    expect(harness.prepareMcpBridgesForRebuildSpy).toHaveBeenCalledWith(
      "alpha",
      { gatewayName: "nemoclaw", workspace: "default" },
      [mcpEntry],
    );
    expect(harness.runOpenshellSpy).toHaveBeenCalledWith(
      ["sandbox", "delete", "-g", "nemoclaw", "alpha"],
      expect.objectContaining({ ignoreError: true }),
    );
    expect(harness.onboardSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        resume: true,
        nonInteractive: true,
        recreateSandbox: true,
        authoritativeResumeConfig: true,
        autoYes: true,
      }),
    );
    expect(innerBackupMarker).toBe("1");
    expect(harness.captureResolvedOpenshellSpy).toHaveBeenCalledWith(
      ["policy", "get", "-g", "nemoclaw", "--base", "alpha"],
      expect.objectContaining({ ignoreError: true }),
    );
    expect(recreatedPolicy).toContain("durable_user_policy");
    expect(recreatedPolicy).toContain("mcp_bridge_github");
    expect(recreatedPolicy).toContain("nemoclaw-mcp-alpha-github");
    expect(rebuildPolicySourcePath).toBeDefined();
    expect(fs.existsSync(rebuildPolicySourcePath!)).toBe(false);
    expect(fs.existsSync(path.dirname(rebuildPolicySourcePath!))).toBe(true);
    expect(process.env.NEMOCLAW_RECREATE_WITHOUT_BACKUP).toBe("0");
    expect(harness.registryUpdateSpy).toHaveBeenCalledWith(
      "alpha",
      expect.objectContaining({
        provider: "build",
        model: "nvidia/nemotron",
        webSearchEnabled: false,
        fromDockerfile: null,
        hermesAuthMethod: null,
      }),
    );
    expect(harness.registryUpdateSpy).toHaveBeenCalledWith("alpha", { stopped: false });
    const deleteCall = harness.runOpenshellSpy.mock.calls.findIndex(
      (call) => Array.isArray(call[0]) && call[0].join(" ") === "sandbox delete -g nemoclaw alpha",
    );
    expect(harness.registryUpdateSpy.mock.invocationCallOrder[0]).toBeLessThan(
      harness.runOpenshellSpy.mock.invocationCallOrder[deleteCall],
    );
    expect(harness.session.steps.gateway.status).toBe("complete");
    expect(harness.session.steps.preflight.status).toBe("complete");
    expect(harness.session.steps.sandbox.status).toBe("pending");
    expect(harness.restoreSandboxStateSpy).toHaveBeenCalledWith("alpha", harness.backupPath, {
      runtimeSelection: { gatewayName: "nemoclaw", workspace: "default" },
      targetAgentType: "openclaw",
    });
    expect(harness.restoreMcpBridgesAfterRebuildSpy).toHaveBeenCalledWith("alpha", [mcpEntry], {
      gatewayName: "nemoclaw",
      workspace: "default",
    });
    expect(harness.removeSandboxRegistryEntryWithReceiptSpy).not.toHaveBeenCalled();
    expect(harness.errorSpy.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "Preserving journaled source registry entry across sandbox recreation",
    );
    expect(harness.applyPresetSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).toHaveBeenCalledWith(
      expect.objectContaining({ rebuildPolicySourcePath: expect.any(String) }),
    );
    expect(harness.registryUpdateSpy).toHaveBeenCalledWith("alpha", {
      agentVersion: "0.2.0",
    });
    expect(openClawLifecycle.prepareUnregisteredOpenClawPostRestoreDoctor).toHaveBeenCalledWith({
      sandboxName: "alpha",
      kind: "backup",
      runtimeSelection: {
        gatewayName: "nemoclaw",
        workspace: "default",
      },
    });
    expect(harness.finishOpenClawMaintenanceWindowSpy).toHaveBeenCalledWith({
      sandboxName: "alpha",
      runtimeSelection: { gatewayName: "nemoclaw", workspace: "default" },
    });
    expect(harness.retireRemovedImmutabilityStateRecordSpy).toHaveBeenCalledWith(
      "alpha",
      "mutable-rebuild",
    );
    expect(harness.enforceRemovedImmutabilityMigrationBoundarySpy).toHaveBeenCalledWith("alpha", {
      allowStateRecord: true,
    });
    expect(
      harness.retireRemovedImmutabilityStateRecordSpy.mock.invocationCallOrder[0],
    ).toBeGreaterThan(harness.restoreSandboxStateSpy.mock.invocationCallOrder[0]);
    expect(process.env.NEMOCLAW_SANDBOX_NAME).toBe(originalSandboxName);
    expect(harness.logSpy.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "rebuild completed",
    );
  });

  it("reports failure and retains stop intent when the rebuilt sandbox cannot clear it", async () => {
    const harness = createRebuildFlowHarness({ sandboxEntry: { stopped: true } });
    const updateSandbox = harness.registryUpdateSpy.getMockImplementation();
    harness.registryUpdateSpy.mockImplementation((name, updates) =>
      updates?.stopped === false ? false : (updateSandbox?.(name, updates) ?? true),
    );

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("could not clear its intentional-stop record");

    expect(harness.registryUpdateSpy).toHaveBeenCalledWith("alpha", { stopped: false });
    expect(harness.getSandboxEntry().stopped).toBe(true);
  });

  it("retires removed Shields state after a complete Pi terminal-agent rebuild", async () => {
    const harness = createRebuildFlowHarness({ sandboxEntry: { agent: "pi" } });
    harness.enforceRemovedImmutabilityMigrationBoundarySpy.mockReturnValue({
      stateRecord: "/tmp/shields-alpha.json",
      recoveryArtifacts: [],
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).resolves.toBeUndefined();

    expect(harness.retireRemovedImmutabilityStateRecordSpy).toHaveBeenCalledWith(
      "alpha",
      "mutable-rebuild",
    );
  });

  it("retains removed Shields state when a Pi terminal-agent restore fails", async () => {
    const harness = createRebuildFlowHarness({
      sandboxEntry: { agent: "pi", stopped: true },
      restoreSandboxState: () => ({
        success: false,
        restoredDirs: [],
        restoredFiles: [],
        failedDirs: ["state"],
        failedFiles: [],
      }),
    });
    harness.enforceRemovedImmutabilityMigrationBoundarySpy.mockReturnValue({
      stateRecord: "/tmp/shields-alpha.json",
      recoveryArtifacts: [],
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow(/State restore remained incomplete/u);

    expect(harness.retireRemovedImmutabilityStateRecordSpy).not.toHaveBeenCalled();
    expect(harness.getSandboxEntry().stopped).toBe(false);
    const stopIntentUpdateIndex = harness.registryUpdateSpy.mock.calls.findIndex(
      ([, updates]) => updates?.stopped === false,
    );
    expect(harness.registryUpdateSpy.mock.invocationCallOrder[stopIntentUpdateIndex]).toBeLessThan(
      harness.restoreSandboxStateSpy.mock.invocationCallOrder[0],
    );
  });

  it("publishes the delete-edge policy recapture without a transient source file", async () => {
    let recreatedPolicy = "";
    const secureTempFile = vi.spyOn(tempFiles, "secureTempFile");
    const harness = createRebuildFlowHarness({
      sandboxEntry: {},
      onboard: (_session, options) => {
        recreatedPolicy = fs.readFileSync(String(options.rebuildPolicySourcePath), "utf8");
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).resolves.toBeUndefined();

    expect(recreatedPolicy).toContain("host_preserved");
    expect(
      secureTempFile.mock.calls.filter(([prefix]) => prefix === "nemoclaw-rebuild-policy"),
    ).toEqual([]);
  });

  it("does not report rebuild success when inner onboarding returns a failure code (#10394)", async ({
    onTestFinished,
  }) => {
    const previousExitCode = process.exitCode;
    onTestFinished(() => {
      process.exitCode = previousExitCode;
    });
    process.exitCode = undefined;
    const harness = createRebuildFlowHarness({
      onboard: () => {
        process.exitCode = 1;
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Recreate failed");

    const output = harness.logSpy.mock.calls.map((call) => String(call[0])).join("\n");
    const errors = harness.errorSpy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(output).not.toContain("rebuilt successfully");
    expect(errors).toContain("Inner onboarding completed with exit code 1");
    expect(harness.restoreSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.retireRemovedImmutabilityStateRecordSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it("keeps the original sandbox when the post-MCP OpenShell policy is unavailable", async () => {
    const policyDirectory = createHarnessTempDir("nemoclaw-rebuild-policy-cleanup-");
    vi.spyOn(tempFiles, "secureTempFile").mockReturnValue(
      path.join(policyDirectory, "policy.yaml"),
    );
    const mcpEntry = {
      server: "github",
      providerName: "nemoclaw-mcp-alpha-github",
    };
    const harness = createRebuildFlowHarness({
      mcpPreparation: {
        entries: [mcpEntry],
        detachedProviderEntries: [mcpEntry],
      },
    });
    const captureLivePolicy = harness.captureResolvedOpenshellSpy.getMockImplementation()!;
    let policyReadCount = 0;
    harness.captureResolvedOpenshellSpy.mockImplementation((args: unknown, options?: unknown) => {
      const argv = Array.isArray(args) ? args.map(String) : [];
      const failRead = argv[0] === "policy" && (policyReadCount += 1) > 2;
      return failRead
        ? {
            status: 1,
            output: "",
            stdout: "",
            stderr: "connection refused",
          }
        : captureLivePolicy(args, options);
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow(
      /Cannot read the current OpenShell policy.*Verify the gateway with `openshell status`/u,
    );

    expect(harness.prepareMcpBridgesForRebuildSpy).toHaveBeenCalledOnce();
    expect(harness.reattachMcpProvidersAfterRebuildAbortSpy).toHaveBeenCalledOnce();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
    expectNoSandboxDelete(harness.runOpenshellSpy);
    expect(fs.readdirSync(policyDirectory)).toEqual([]);
  });

  it("keeps the original sandbox when the shared route drifts at the delete edge (#7798)", async () => {
    const harness = createRebuildFlowHarness({
      revalidateRebuildRouteBeforeDelete: () => ({
        ok: false,
        message: "Shared inference route changed before sandbox deletion.",
      }),
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Shared inference route changed before sandbox deletion.");

    expect(harness.backupSandboxStateSpy).toHaveBeenCalledOnce();
    expect(harness.prepareMcpBridgesForRebuildSpy).toHaveBeenCalledOnce();
    expect(harness.reattachMcpProvidersAfterRebuildAbortSpy).toHaveBeenCalledOnce();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
    expectNoSandboxDelete(harness.runOpenshellSpy);
  });

  it("waits for post-delete sandbox absence before inner onboarding (#7194)", async () => {
    const events: string[] = [];
    let sandboxGetAttempts = 0;
    const probeSequence = [
      {
        event: "stale-live",
        result: {
          status: 0,
          output: "Sandbox: alpha\nId: sbx-0d6f4c2a91\nPhase: Ready",
        },
      },
      {
        event: "absent",
        result: {
          status: 1,
          output: "",
          stderr: "Error: sandbox alpha not found",
        },
      },
    ];
    const harness = createRebuildFlowHarness({
      captureOpenshell: () => {
        const probe = probeSequence[Math.min(sandboxGetAttempts, probeSequence.length - 1)];
        sandboxGetAttempts += 1;
        events.push(probe.event);
        return probe.result;
      },
      onboard: () => {
        events.push("onboard");
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes", "--verbose"], {
        throwOnError: true,
      }),
    ).resolves.toBeUndefined();

    // Open the journal against the live source, wait for absence, then prove
    // absence once more before the journal records the deleted phase (#7734).
    expect(events).toEqual(["stale-live", "absent", "absent", "onboard"]);
    expect(
      harness.captureOpenshellSpy.mock.calls.filter(
        ([args]) => Array.isArray(args) && args.join(" ") === "sandbox get -g nemoclaw alpha",
      ),
    ).toHaveLength(3);
  });

  it("accepts the agent version cached by the confirmation probe before lock acquisition", async () => {
    const harness = createRebuildFlowHarness({
      sandboxEntry: { agentVersion: null },
      entryUpdatesAfterVersionCheck: { agentVersion: "0.2.0" },
      versionCheck: {
        sandboxVersion: "0.2.0",
        expectedVersion: "0.2.0",
        isStale: false,
        verificationFailed: false,
        detectionMethod: "openshell-exec",
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], {
        throwOnError: true,
        recoveryManifest: makePreparedRecoveryManifest(),
      }),
    ).resolves.toBeUndefined();

    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).toHaveBeenCalledOnce();
  });

  it("rejects an agent version cache value that differs from the probe result", async () => {
    const harness = createRebuildFlowHarness({
      sandboxEntry: { agentVersion: null },
      entryUpdatesAfterVersionCheck: { agentVersion: "unexpected-version" },
      versionCheck: {
        sandboxVersion: "0.2.0",
        expectedVersion: "0.2.0",
        isStale: false,
        verificationFailed: false,
        detectionMethod: "openshell-exec",
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Sandbox configuration changed before rebuild lock acquisition");

    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
  });

  it("rejects real registry drift alongside the confirmation probe cache write", async () => {
    const harness = createRebuildFlowHarness({
      sandboxEntry: { agentVersion: null },
      entryUpdatesAfterVersionCheck: {
        agentVersion: "0.2.0",
        model: "changed-during-confirmation",
      },
      versionCheck: {
        sandboxVersion: "0.2.0",
        expectedVersion: "0.2.0",
        isStale: false,
        verificationFailed: false,
        detectionMethod: "openshell-exec",
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Sandbox configuration changed before rebuild lock acquisition");

    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
  });

  it("changes tool disclosure through the MCP-preserving rebuild transaction", async () => {
    const mcpEntry = {
      server: "github",
      providerName: "nemoclaw-mcp-alpha-github",
    };
    const harness = createRebuildFlowHarness({
      sandboxEntry: {
        toolDisclosure: "progressive",
        mcp: { bridges: { github: mcpEntry } },
      },
      mcpPreparation: {
        entries: [mcpEntry],
        detachedProviderEntries: [mcpEntry],
        scrubbedAdapterEntries: [mcpEntry],
      },
    });

    await expect(
      harness.rebuildSandbox(
        "alpha",
        { yes: true, toolDisclosure: "direct" },
        { throwOnError: true },
      ),
    ).resolves.toBeUndefined();

    expect(harness.onboardSpy).toHaveBeenCalledWith(
      expect.objectContaining({ toolDisclosure: "direct" }),
    );
    expect(harness.session.toolDisclosure).toBe("direct");
    expect(harness.restoreMcpBridgesAfterRebuildSpy).toHaveBeenCalledWith("alpha", [mcpEntry], {
      gatewayName: "nemoclaw",
      workspace: "default",
    });
    harness.registryUpdateSpy.mock.calls.forEach(([, update]) => {
      expect(update).not.toHaveProperty("toolDisclosure");
    });
  });

  it("rebuilds prepared-only MCP state without claiming runtime authority", async () => {
    const preparedMcpEntry = {
      server: "github",
      agent: "openclaw",
      adapter: "openclaw-config",
      url: "https://mcp.example.test/mcp",
      env: ["GITHUB_TOKEN"],
      policyName: "mcp-bridge-github",
      addedAt: "2026-06-01T00:00:00.000Z",
      addState: "prepared" as const,
    };
    const harness = createRebuildFlowHarness({
      sandboxEntry: {
        mcp: { bridges: { github: preparedMcpEntry } },
      },
      mcpPreparation: {
        entries: [],
        detachedProviderEntries: [],
        scrubbedAdapterEntries: [],
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes", "--force"], { throwOnError: true }),
    ).resolves.toBeUndefined();

    expect(harness.prepareMcpBridgesForRebuildSpy).toHaveBeenCalledWith("alpha", undefined, []);
    expect(harness.onboardSpy).toHaveBeenCalledOnce();
  });

  it("stops a legacy-only MCP rebuild before teardown or sandbox deletion", async () => {
    const harness = createRebuildFlowHarness({
      mcpLegacySources: [
        {
          server: "github",
          agent: "openclaw",
          adapter: "mcporter-config",
          url: "https://mcp.example.test/mcp",
          env: ["GITHUB_TOKEN"],
        },
      ],
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Legacy MCP agent configuration requires explicit migration for 'github'");

    expect(harness.prepareMcpBridgesForRebuildSpy).not.toHaveBeenCalled();
    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
    expectNoSandboxDelete(harness.runOpenshellSpy);
  });

  it("keeps the journaled row when replacement creation fails (#7734)", async () => {
    const harness = createRebuildFlowHarness({
      onboard: () => {
        throw new Error("recreate failed");
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Recreate failed");

    expect(harness.removeSandboxRegistryEntryWithReceiptSpy).not.toHaveBeenCalled();
  });

  it("disposes the base-image handoff when live-state preflight fails (#7144)", async () => {
    const disposeImageRef = vi.fn(() => true);
    const harness = createRebuildFlowHarness({
      sandboxInventory: { sandboxes: [] },
      reconciledSandboxGatewayState: {
        state: "unknown",
        output: "indeterminate",
      },
      baseImagePreflight: {
        ok: true,
        imageRef: `nemoclaw-hermes-sandbox-base-local:rebuild-123-${"a".repeat(16)}-image-${"b".repeat(64)}`,
        overrideEnvVar: "NEMOCLAW_HERMES_SANDBOX_BASE_IMAGE_REF",
        disposeImageRef,
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Could not confirm live state");

    expect(disposeImageRef).toHaveBeenCalledOnce();
    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
  });

  it("pins compatible-endpoint reasoning for an MCP-bearing rebuild", async () => {
    const restoreEnv = snapshotEnv([
      "COMPATIBLE_API_KEY",
      "NEMOCLAW_REASONING",
      "NEMOCLAW_REASONING_EFFORT",
    ]);
    process.env.COMPATIBLE_API_KEY = "compat-key";
    process.env.NEMOCLAW_REASONING = "false";
    process.env.NEMOCLAW_REASONING_EFFORT = "low";
    const mcpEntry = {
      server: "github",
      agent: "openclaw",
      adapter: "openclaw-config",
      url: "https://mcp.example.test/mcp",
      env: ["GITHUB_TOKEN"],
      providerName: "alpha-mcp-github",
      policyName: "mcp-bridge-github",
      addedAt: "2026-06-01T00:00:00.000Z",
    };
    let reasoningSeenInsideOnboard: string | undefined;
    let effortSeenInsideOnboard: string | undefined;
    try {
      const harness = createRebuildFlowHarness({
        applyPreset: () => true,
        sandboxEntry: {
          provider: "compatible-endpoint",
          model: "reasoning-model",
          endpointUrl: "https://compatible.example.test/v1",
          compatibleEndpointReasoning: "true",
          compatibleEndpointReasoningEffort: "high",
          mcp: { bridges: { github: mcpEntry } },
        },
        sessionSandboxName: "other",
        mcpPreparation: {
          entries: [mcpEntry],
          detachedProviderEntries: [mcpEntry],
        },
        onboard: (session) => {
          // The recreate reapplies the recorded configuration, never the
          // ambient one an unrelated onboard left behind (#5735, #7940).
          reasoningSeenInsideOnboard = process.env.NEMOCLAW_REASONING;
          effortSeenInsideOnboard = process.env.NEMOCLAW_REASONING_EFFORT;
          expect(session.compatibleEndpointReasoning).toBe("true");
          expect(session.compatibleEndpointReasoningEffort).toBe("high");
        },
      });
      harness.session.compatibleEndpointReasoning = "false";

      await expect(
        harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
      ).resolves.toBeUndefined();

      expect(reasoningSeenInsideOnboard).toBe("true");
      expect(effortSeenInsideOnboard).toBe("high");
      expect(harness.session.compatibleEndpointReasoning).toBe("true");
      expect(harness.session.compatibleEndpointReasoningEffort).toBe("high");
      expect(process.env.NEMOCLAW_REASONING).toBe("false");
      expect(process.env.NEMOCLAW_REASONING_EFFORT).toBe("low");
      expect(harness.restoreMcpBridgesAfterRebuildSpy).toHaveBeenCalledWith("alpha", [mcpEntry], {
        gatewayName: "nemoclaw",
        workspace: "default",
      });
    } finally {
      restoreEnv();
    }
  });

  /** The baseline plus brew (TLS skipped on GitHub) and pricing, as older releases left it. */
  const legacyConflictingPolicy = (extra: Record<string, unknown> = {}): string => {
    const document = YAML.parse(policies.resolveAgentBaselinePolicy("openclaw")!.content) as Record<
      string,
      unknown
    >;
    document.network_policies = {
      ...(document.network_policies as Record<string, unknown>),
      ...Object.fromEntries(
        Object.entries(
          parseNetworkPolicies(policies.loadPresetForAgent("brew", { agent: "openclaw" }))!,
        ).map(([key, entry]) => [
          key,
          {
            ...(entry as Record<string, unknown>),
            endpoints: (entry as { endpoints: Array<Record<string, unknown>> }).endpoints.map(
              (endpoint) =>
                ["raw.githubusercontent.com", "github.com"].includes(String(endpoint.host))
                  ? { ...endpoint, tls: "skip" }
                  : endpoint,
            ),
          },
        ]),
      ),
      ...parseNetworkPolicies(
        policies.loadPresetForAgent("openclaw-pricing", { agent: "openclaw" }),
      )!,
      ...extra,
    };
    return YAML.stringify(document);
  };

  it("hands replacement onboarding the updated policy when the captured one conflicts (#14323)", async () => {
    let recreatedPolicy: string | undefined;
    const harness = createRebuildFlowHarness({
      sandboxEntry: {},
      mcpPreparation: {
        entries: [],
        detachedProviderEntries: [],
        policyHandoff: legacyConflictingPolicy(),
      },
      onboard: (_session, options) => {
        recreatedPolicy = fs.readFileSync(String(options.rebuildPolicySourcePath), "utf8");
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).resolves.toBeUndefined();

    expect(harness.onboardSpy).toHaveBeenCalledOnce();
    expect(policies.findEndpointTlsConflicts(parseNetworkPolicies(recreatedPolicy)!)).toEqual([]);
  });

  it("keeps the source sandbox when a custom policy entry still conflicts (#14323)", async () => {
    const harness = createRebuildFlowHarness({
      sandboxEntry: {},
      mcpPreparation: {
        entries: [],
        detachedProviderEntries: [],
        policyHandoff: legacyConflictingPolicy({
          mirror: {
            endpoints: [{ host: "raw.githubusercontent.com", port: 443, tls: "terminate" }],
          },
        }),
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow(/No sandbox resources were removed/u);

    expect(harness.onboardSpy).not.toHaveBeenCalled();
    expectNoSandboxDelete(harness.runOpenshellSpy);
  });
});
