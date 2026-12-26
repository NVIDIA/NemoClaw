// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createInMemoryRuntimeProviderBundle } from "../../../../test/helpers/runtime-provider-bundle";
import { destroyCleanupTransportDependencies } from "../../../../test/helpers/destroy-flow-test-harness";
import type { PendingSandboxCreateIdentity } from "../../state/registry/types";

vi.mock("./mcp-bridge", async (original) => ({
  ...(await original<typeof import("./mcp-bridge")>()),
  prepareMcpBridgesForDestroy: async () => ({ entries: [] }),
}));
let home: string;
let registry: typeof import("../../state/registry");
let execution: typeof import("./destroy-execution");
beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "destroy-pending-create-"));
  vi.stubEnv("HOME", home);
  vi.resetModules();
  registry = await import("../../state/registry");
  execution = await import("./destroy-execution");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  fs.rmSync(home, { recursive: true, force: true });
});

it.each(["podman", "docker"])(
  "cleans an interrupted %s DCode create with retained mount and runtime authority",
  async (providerId) => {
    const { executeSandboxDestroy, stopSandboxInferenceResources } = execution;
    const { nim, dockerRun: docker } = destroyCleanupTransportDependencies();
    const stopNim = vi.spyOn(nim, "stopNimContainer").mockImplementation(() => true);
    const stopNamedNim = vi.spyOn(nim, "stopNimContainerByName").mockImplementation(() => true);
    const dockerRun = vi.spyOn(docker, "dockerRun").mockImplementation(() => {
      throw new Error("Unexpected Docker process");
    });
    const dockerCapture = vi.spyOn(docker, "dockerCapture").mockImplementation(() => {
      throw new Error("Unexpected Docker inspection");
    });
    const selection = {
      provider: "openrouter",
      model: "nvidia/nemotron-3-ultra-550b-a55b",
      endpointUrl: null,
      endpointSource: null,
      credentialEnv: null,
      preferredInferenceApi: null,
      compatibleEndpointReasoning: null,
      compatibleEndpointReasoningEffort: null,
      nimContainer: null,
    };
    const authority = {
      sandboxName: "alpha",
      gatewayName: "nemoclaw",
      sessionId: "session",
      selection,
    };
    registry.reserveSandboxInferenceRoute("alpha", {
      ...selection,
      gatewayName: "nemoclaw",
      reservationSessionId: "session",
    });
    const admitted = registry.qualifyPendingSandboxCreateReservation(
      authority,
      registry.getSandbox("alpha"),
    );
    const checkpoint: PendingSandboxCreateIdentity = {
      schemaVersion: 1,
      state: "verified-create",
      sandboxName: "alpha",
      gatewayName: "nemoclaw",
      gatewayPort: 8080,
      lifecycleGeneration: "generation",
      sandboxIdentityFingerprint: "a".repeat(64),
      route: "none",
      cleanupAuthority: {
        openshellDriver: providerId,
        agent: "langchain-deepagents-code",
        hostMounts: [
          {
            source: "/host/project",
            target: "/sandbox/project",
            readOnly: true,
            sourceIdentity: { device: "1", inode: "2" },
          },
        ],
      },
    };
    registry.recordPendingSandboxCreateIdentity(admitted, checkpoint);
    const sandbox = registry.getSandbox("alpha")!;
    expect(registry.getDefault()).toBeNull();
    expect(sandbox.createdAt).toBeUndefined();
    const base = createInMemoryRuntimeProviderBundle({
      providerId,
      workloadProfile: {
        support: null,
        hostArchitectures: ["x64"],
        managedImageSelectionPolicy: "prefer-managed",
        legacyDockerfileBuilds: false,
      },
    });
    const identity = {
      schemaVersion: 1 as const,
      providerId,
      resourceHandle: "a".repeat(64),
      ownershipSha256: "b".repeat(64),
    };
    const failure = {
      status: 1,
      signal: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from("container is not running"),
    };
    const execute = vi.fn(() => failure);
    const clearStoppedNativeHome = vi.fn(() => ({ cleared: true as const }));
    const bundle = {
      ...base,
      cleanup: { ...base.cleanup, captureDestroyIdentity: () => identity },
      lifecycle: {
        ...base.lifecycle,
        privilegedSandboxControl: {
          ...base.lifecycle.privilegedSandboxControl,
          execute,
          clearStoppedNativeHome,
        },
      },
    };
    let live = true;
    const success = { status: 0, stdout: "", stderr: "" };
    const commands: Record<string, () => { status: number; stdout: string; stderr: string }> = {
      "sandbox exec": () => ({ status: 255, stdout: "", stderr: "container is not running" }),
      "sandbox delete": () => {
        live = false;
        return success;
      },
      "sandbox get": () =>
        live
          ? { status: 0, stdout: "Name: alpha\nPhase: Error", stderr: "" }
          : { status: 1, stdout: "", stderr: "Error: sandbox alpha not found" },
    };
    const runOpenshell = vi.fn(
      (args: string[]) => commands[args.slice(0, 2).join(" ")]?.() ?? success,
    );
    const result = await executeSandboxDestroy({
      force: false,
      getSandbox: registry.getSandbox,
      listSandboxes: registry.listSandboxes,
      deleteGatewayName: "nemoclaw",
      runOpenshell,
      sandbox,
      sandboxConfirmedAbsent: false,
      sandboxName: "alpha",
      expectedRuntimeProviderIdentity: identity,
      runtimeProviders: { [providerId]: bundle },
      stopInferenceResources: () =>
        stopSandboxInferenceResources("alpha", registry.getSandbox("alpha")),
      deps: {
        inspectOpenShellSandboxIdentityFingerprint: () => checkpoint.sandboxIdentityFingerprint,
        deleteConvergence: { now: () => 0, sleep: () => undefined },
      },
    });
    expect(result).toMatchObject({ ok: true, forcedLocalCleanup: false });
    expect(execute).toHaveBeenCalledOnce();
    expect(clearStoppedNativeHome).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sandbox,
        expectedResourceHandle: identity.resourceHandle,
        root: "/sandbox",
        protectedPaths: [
          "/sandbox/.deepagents/.env",
          "/sandbox/.deepagents/.mcp.json",
          "/sandbox/project",
        ],
      }),
    );
    expect(
      runOpenshell.mock.calls.some(([args]) => args[0] === "sandbox" && args[1] === "delete"),
    ).toBe(true);
    expect(stopNim).toHaveBeenCalledTimes(providerId === "docker" ? 1 : 0);
    expect(stopNamedNim).not.toHaveBeenCalled();
    expect(dockerRun).not.toHaveBeenCalled();
    expect(dockerCapture).not.toHaveBeenCalled();
  },
);
