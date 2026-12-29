// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { managedStartupE2eProfile } from "../../../../../scripts/checks/generate-managed-startup-profile-fixture.mts";
import {
  MANAGED_IMAGE_REPOSITORIES,
  type ShippedManagedImageAgent,
} from "../../../onboard/managed-image/contract";
import { encodeManagedStartupProfile } from "../../../onboard/managed-startup/profile";
import type {
  RuntimeProviderBundle,
  RuntimeProviderManagedProfileRestoreAuthority,
} from "../../../onboard/runtime-provider/contract";
import { createDockerRuntimeProviderBundle } from "../../../onboard/runtime-provider/docker";
import { createRuntimeProviderSnapshotSurface } from "../../../onboard/runtime-provider/snapshot";
import type { SandboxEntry, SandboxWorkloadReceipt } from "../../../state/registry/types";
import type {
  RebuildManifest,
  RecreatedSandboxRestoreOptions,
  RestoreResult,
} from "../../../state/sandbox";
import { captureSandboxRuntimeSnapshot } from "./provider-lifecycle";
import { restoreRecreatedSandboxStateWithManagedAuthority } from "./restore-authority";

function workload(
  agent: ShippedManagedImageAgent,
): Extract<SandboxWorkloadReceipt, { kind: "managed-image" }> {
  const encodedProfile = encodeManagedStartupProfile(managedStartupE2eProfile(agent));
  return {
    schemaVersion: 1,
    kind: "managed-image",
    reference: `${MANAGED_IMAGE_REPOSITORIES[agent]}@sha256:${"a".repeat(64)}`,
    platform: "linux/amd64",
    release: "v0.0.88",
    sourceRevision: "b".repeat(40),
    sourceCohort: "ghrun-123-1",
    capabilityContractVersion: 1,
    startupProfileContractVersion: 1,
    encodedProfile,
    startupProfileSha256: createHash("sha256").update(encodedProfile, "utf8").digest("hex"),
    credentialProxyReplayRequired: false,
    shared: true,
  };
}

function runtimeSnapshot() {
  return {
    schemaVersion: 1,
    providerId: "mxc",
    providerHandle: "opaque-preflight",
    lifecycleState: "running",
    lifecycleGeneration: "generation-1",
    runtime: {
      schemaVersion: 1,
      providerId: "mxc",
      runtime: { kind: "session", handle: "session-1" },
      acceleration: { kind: "none" },
    },
  } as const;
}

function manifest(agent: ShippedManagedImageAgent): RebuildManifest {
  return {
    version: 1,
    sandboxName: "alpha",
    timestamp: "2026-07-31T00-00-00-000Z",
    agentType: agent,
    agentVersion: null,
    expectedVersion: null,
    backupPath: "/tmp/alpha",
    blueprintDigest: null,
    workload: workload(agent),
    runtimeSnapshot: runtimeSnapshot(),
  };
}

function sandbox(agent: ShippedManagedImageAgent): SandboxEntry {
  const receipt = workload(agent);
  return {
    name: "alpha",
    agent,
    openshellDriver: "mxc",
    imageTag: receipt.reference,
    fromDockerfile: null,
    workload: receipt,
  };
}

async function restoreWorkspace(
  _name: string,
  _path: string,
  options: RecreatedSandboxRestoreOptions,
): Promise<RestoreResult> {
  await options.validateBeforeMutation?.();
  return {
    success: true,
    restoredDirs: ["workspace"],
    failedDirs: [],
    restoredFiles: [],
    failedFiles: [],
  };
}

function managedDockerRestoreFixture(sourceDevices: string[], initialTarget: string) {
  const target = { ...sandbox("openclaw"), openshellDriver: "docker" };
  let device = initialTarget;
  const captureHostCommand = vi.fn((_command: string, args: string[]) => ({
    status: 0,
    stderr: "",
    stdout:
      args[0] === "exec"
        ? "[managed-startup] verified profile completion\n"
        : JSON.stringify([
            "c".repeat(64),
            "running",
            false,
            "2026-07-30T12:00:00Z",
            "0001-01-01T00:00:00Z",
            0,
          ]),
  }));
  const runtimeProvider = createDockerRuntimeProviderBundle({
    captureHostCommand,
    queryRuntimeSnapshot: () => ({
      ok: true,
      imageId: `sha256:${"b".repeat(64)}`,
      bookkeepingImageRef: "managed@example",
      stateError: "",
      deviceRequests: [
        {
          Driver: "",
          Count: device === "all" ? -1 : 0,
          DeviceIDs: device === "all" ? null : [device],
          Capabilities: [["gpu"]],
          Options: null,
        },
      ],
      devices: null,
      runtime: "runc",
      nvidiaVisibleDevices: null,
      nativeGpuAttachmentState: "present",
      containerId: "c".repeat(64),
    }),
  });
  const restore = vi.fn(restoreWorkspace);
  const retainedSurface = createRuntimeProviderSnapshotSurface("docker", {
    observe: () => ({
      lifecycleState: "running",
      lifecycleGeneration: "retained-generation",
      runtime: {
        schemaVersion: 1,
        providerId: "docker",
        runtime: { kind: "docker-container", handle: "c".repeat(64) },
        acceleration: { kind: "gpu", vendor: "nvidia", devices: sourceDevices },
      },
    }),
    restoreManagedProfile: () => "unused-source-proof",
  });
  const retainedManifest = {
    ...manifest("openclaw"),
    runtimeSnapshot: captureSandboxRuntimeSnapshot(
      { ...runtimeProvider, snapshot: retainedSurface },
      target,
    ),
  };
  return {
    captureHostCommand,
    restore,
    selectTarget: (selection: string) => {
      device = selection;
    },
    run: () =>
      restoreRecreatedSandboxStateWithManagedAuthority(
        "alpha",
        retainedManifest,
        { targetAgentType: "openclaw" },
        {
          getSandbox: () => target,
          requireProvider: () => runtimeProvider,
          captureContentAuthority: () => ({
            schemaVersion: 1,
            backupPath: retainedManifest.backupPath,
            contentSha256: "c".repeat(64),
          }),
          restore,
        },
      ),
  };
}

function provider(agent: ShippedManagedImageAgent) {
  const preflight = vi.fn((operation: "backup" | "restore", entry: SandboxEntry) => ({
    schemaVersion: 1 as const,
    providerId: "mxc",
    operation,
    sandboxName: entry.name,
    providerHandle: "opaque-preflight",
    lifecycleState: "running" as const,
    lifecycleGeneration: "generation-1",
  }));
  const validateRestore = vi.fn();
  const restore = vi.fn(
    (
      entry: SandboxEntry,
      _preflight: unknown,
      _source: unknown,
      authority: RuntimeProviderManagedProfileRestoreAuthority,
    ) => ({
      schemaVersion: 1 as const,
      providerId: "mxc",
      sandboxName: entry.name,
      providerHandle: "opaque-restore",
      lifecycleState: "running" as const,
      lifecycleGeneration: "generation-1",
      runtime: runtimeSnapshot().runtime,
      managedProfile: authority,
    }),
  );
  const bundle = {
    identity: { contractVersion: 1, id: "mxc", displayName: "MXC" },
    workload: {
      providerId: "mxc",
      supported: true,
      profile: {
        support: null,
        hostArchitectures: [],
        managedImageSelectionPolicy: "prefer-managed",
        legacyDockerfileBuilds: false,
      },
      acceptsReceipt: (receipt: SandboxWorkloadReceipt | undefined) =>
        receipt?.kind === "managed-image" && receipt.reference === workload(agent).reference,
    },
    snapshot: {
      providerId: "mxc",
      supported: true,
      contractVersion: 1,
      capabilities: {
        backup: true,
        restore: true,
        managedProfileRestore: true,
      },
      preflight,
      capture: () => runtimeSnapshot().runtime,
      validateRestore,
      restore,
    },
  } as unknown as RuntimeProviderBundle;
  return { bundle, preflight, validateRestore, restore };
}

describe("managed rebuild restore authority", () => {
  it.each(["openclaw", "hermes", "langchain-deepagents-code"] as const)(
    "revalidates %s content and provider authority at the mutation edge",
    async (agent) => {
      const target = sandbox(agent);
      const runtimeProvider = provider(agent);
      const restore = vi.fn(restoreWorkspace);

      const result = await restoreRecreatedSandboxStateWithManagedAuthority(
        "alpha",
        manifest(agent),
        { targetAgentType: agent },
        {
          getSandbox: () => target,
          requireProvider: () => runtimeProvider.bundle,
          captureContentAuthority: () => ({
            schemaVersion: 1,
            backupPath: "/tmp/alpha",
            contentSha256: "c".repeat(64),
          }),
          restore,
        },
      );

      expect(result.success).toBe(true);
      expect(restore).toHaveBeenCalledWith(
        "alpha",
        "/tmp/alpha",
        expect.objectContaining({
          authority: expect.objectContaining({ contentSha256: "c".repeat(64) }),
          validateBeforeMutation: expect.any(Function),
        }),
      );
      expect(restore.mock.calls[0]![2].prepareHermesIntegrity).toEqual(
        agent === "hermes" ? expect.any(Function) : undefined,
      );
      expect(runtimeProvider.preflight).toHaveBeenCalledTimes(2);
      expect(runtimeProvider.validateRestore).toHaveBeenCalledTimes(2);
      expect(runtimeProvider.restore).toHaveBeenCalledOnce();
    },
  );

  it("carries prepared Hermes registration authority through a custom-image restore", async () => {
    let current = sandbox("hermes");
    const restore = vi.fn(restoreWorkspace);
    const requireProvider = vi.fn();
    const prepareHermesIntegrity = vi.fn(
      async (
        _name: string,
        _resolve: () => SandboxEntry | null | Promise<SandboxEntry | null>,
      ) => ({
        begin: async () => undefined,
        wrapRestoreCommand: (command: string) => ["bash", "-c", command],
        release: async () => undefined,
        assertReleased: async () => undefined,
        assertCurrent: async () => undefined,
        publish: async () => undefined,
      }),
    );
    const result = await restoreRecreatedSandboxStateWithManagedAuthority(
      "alpha",
      { ...manifest("hermes"), workload: undefined, runtimeSnapshot: undefined },
      { targetAgentType: "hermes" },
      { getSandbox: () => current, requireProvider, restore, prepareHermesIntegrity },
    );
    expect(result.success).toBe(true);
    const healthProbe = { url: "http://localhost:8642/health", port: 8642, timeout_seconds: 90 };
    await restore.mock.calls[0]![2].prepareHermesIntegrity?.(healthProbe);
    expect(prepareHermesIntegrity).toHaveBeenCalledExactlyOnceWith(
      "alpha",
      expect.any(Function),
      healthProbe,
      undefined,
    );
    const resolveTarget = prepareHermesIntegrity.mock.calls[0]![1];
    expect(resolveTarget).toBeTypeOf("function");
    expect(await resolveTarget?.()).toBe(current);
    current = { ...current, lifecycleGeneration: "replacement-generation" };
    expect(await resolveTarget?.()).toBe(current);
    expect(requireProvider).not.toHaveBeenCalled();
  });

  it("keeps legacy rebuild manifests on the state-only restore path", async () => {
    const legacy = {
      ...manifest("openclaw"),
      workload: undefined,
      runtimeSnapshot: undefined,
    };
    const restore = vi.fn(async () => ({
      success: true,
      restoredDirs: [],
      failedDirs: [],
      restoredFiles: [],
      failedFiles: [],
    }));

    expect(
      (
        await restoreRecreatedSandboxStateWithManagedAuthority(
          "alpha",
          legacy,
          { targetAgentType: "openclaw" },
          {
            getSandbox: vi.fn(),
            requireProvider: vi.fn() as never,
            captureContentAuthority: vi.fn(),
            restore,
          },
        )
      ).success,
    ).toBe(true);
    expect(restore).toHaveBeenCalledWith("alpha", "/tmp/alpha", {
      targetAgentType: "openclaw",
    });
  });

  it("rejects a managed manifest without provider runtime authority", async () => {
    const restore = vi.fn();
    const result = await restoreRecreatedSandboxStateWithManagedAuthority(
      "alpha",
      { ...manifest("hermes"), runtimeSnapshot: undefined },
      { targetAgentType: "hermes" },
      {
        getSandbox: vi.fn(),
        requireProvider: vi.fn() as never,
        captureContentAuthority: vi.fn(),
        restore,
      },
    );

    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("missing provider runtime authority"),
    });
    expect(restore).not.toHaveBeenCalled();
  });

  it.each([
    "docker-device-id:nvidia.com/gpu=all",
    "docker-device-request:nvidia:count=-1",
    "docker-nvidia-visible-devices:all",
  ])("restores retained NVIDIA authority %s through managed rebuild (#10758)", async (selector) => {
    const fixture = managedDockerRestoreFixture([selector], "all");

    expect(await fixture.run()).toMatchObject({
      success: true,
      restoredDirs: ["workspace"],
    });
    expect(fixture.restore).toHaveBeenCalledOnce();
    expect(
      fixture.captureHostCommand.mock.calls.filter(([, args]) => args[0] === "exec"),
    ).toHaveLength(1);
  });

  it.each([
    ["docker-device-request:amd:count=-1", "all"],
    ["docker-device-request:default:count=-1", "all"],
    ["docker-device-id:all", "all"],
    ["docker-device-id:0", "0"],
  ] as const)(
    "rejects retained selector %s before managed restore (#10758)",
    async (selector, target) => {
      const fixture = managedDockerRestoreFixture([selector], target);

      expect(await fixture.run()).toMatchObject({
        success: false,
        error: expect.stringContaining("cannot represent the snapshot acceleration state"),
      });
      expect(fixture.restore).not.toHaveBeenCalled();
      expect(fixture.captureHostCommand.mock.calls.some(([, args]) => args[0] === "exec")).toBe(
        false,
      );
    },
  );

  it("retains exact-device authority before mutation and succeeds on retry (#10758)", async () => {
    const fixture = managedDockerRestoreFixture(["docker-device-id:nvidia.com/gpu=0"], "all");

    expect(await fixture.run()).toMatchObject({
      success: false,
      error: expect.stringContaining("cannot represent the snapshot acceleration state"),
    });
    expect(fixture.restore).not.toHaveBeenCalled();
    expect(fixture.captureHostCommand.mock.calls.some(([, args]) => args[0] === "exec")).toBe(
      false,
    );

    fixture.selectTarget("0");
    expect(await fixture.run()).toMatchObject({
      success: true,
      restoredDirs: ["workspace"],
    });
    expect(fixture.restore).toHaveBeenCalledOnce();
    expect(
      fixture.captureHostCommand.mock.calls.filter(([, args]) => args[0] === "exec"),
    ).toHaveLength(1);
  });
});
