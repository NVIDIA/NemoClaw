// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { performance } from "node:perf_hooks";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  streamSandboxCreate: vi.fn(),
  waitForCreatedSandboxReadyWithTrace: vi.fn(),
  printReadinessFailure: vi.fn(),
  enforceDockerGpuPatchPreserveNetwork: vi.fn(),
  verifyGpuSandboxAccessAfterReady: vi.fn(),
  createDockerGpuSandboxCreatePatch: vi.fn(),
  printSandboxCreateFailureDiagnostics: vi.fn(),
  collectDockerGpuPatchDiagnostics: vi.fn(),
  queryOpenShellDockerSandboxContainers: vi.fn(),
  queryOpenShellDockerSandboxRuntimeSnapshot: vi.fn(),
}));

vi.mock("../sandbox/create-stream", () => ({
  streamSandboxCreate: mocks.streamSandboxCreate,
}));

vi.mock("./sandbox-readiness-tracing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sandbox-readiness-tracing")>()),
  waitForCreatedSandboxReadyWithTrace: mocks.waitForCreatedSandboxReadyWithTrace,
  printReadinessFailure: mocks.printReadinessFailure,
}));

vi.mock("./docker-gpu-local-inference", () => ({
  enforceDockerGpuPatchPreserveNetwork: mocks.enforceDockerGpuPatchPreserveNetwork,
  verifyGpuSandboxAccessAfterReady: mocks.verifyGpuSandboxAccessAfterReady,
}));

vi.mock("./docker-gpu-sandbox-create", () => ({
  createDockerGpuSandboxCreatePatch: mocks.createDockerGpuSandboxCreatePatch,
}));

vi.mock("./sandbox-create-failure", () => ({
  printSandboxCreateFailureDiagnostics: mocks.printSandboxCreateFailureDiagnostics,
}));

vi.mock("./docker-gpu-patch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./docker-gpu-patch")>()),
  collectDockerGpuPatchDiagnostics: mocks.collectDockerGpuPatchDiagnostics,
}));

vi.mock("./openshell-docker-sandbox-containers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openshell-docker-sandbox-containers")>()),
  queryOpenShellDockerSandboxContainers: mocks.queryOpenShellDockerSandboxContainers,
  queryOpenShellDockerSandboxRuntimeSnapshot: mocks.queryOpenShellDockerSandboxRuntimeSnapshot,
}));

import {
  NEMOCLAW_CREATE_ATTEMPT_LABEL,
  NEMOCLAW_CREATE_ATTEMPT_NONCE_HEX_LENGTH,
} from "../adapters/openshell/sandbox-identity";
import {
  createGpuFlowDeps,
  createGpuFlowInput,
  createGpuPatchFixture,
  resetGpuFlowMocks,
  setupGpuFlowMocks,
} from "./__test-helpers__/sandbox-gpu-create-flow";
import { runSandboxGpuCreateFlow } from "./sandbox-gpu-create-flow";

function sandboxListJson(
  sandboxId: string,
  labels: Readonly<Record<string, string>>,
  overrides: Readonly<Record<string, unknown>> = {},
): string {
  return JSON.stringify([
    {
      id: sandboxId,
      name: "alpha",
      labels,
      resource_version: 1,
      created_at: "2026-08-25T00:00:00Z",
      phase: "Ready",
      current_policy_version: 1,
      ...overrides,
    },
  ]);
}

function createAttemptNonce(args: readonly string[]): string {
  const labelIndex = args.indexOf("--label");
  return (args[labelIndex + 1] ?? "").slice(NEMOCLAW_CREATE_ATTEMPT_LABEL.length + 1);
}

function noGpuInput() {
  const input = createGpuFlowInput();
  input.sandboxGpuConfig = {
    mode: "0",
    hostGpuDetected: false,
    hostGpuPlatform: null,
    sandboxGpuEnabled: false,
    sandboxGpuDevice: null,
    errors: [],
  };
  input.gpuRoutePlan = "none";
  input.initialGpuRoute = "none";
  input.persistRetainedSandboxRecovery = vi.fn(() => true);
  return input;
}

beforeEach(() => setupGpuFlowMocks(mocks));
afterEach(resetGpuFlowMocks);

describe("sandbox create Ready and failure reporting (#14813)", () => {
  it.each([
    [
      "rejects an invalid selector identity",
      () => [
        "alpha Ready",
        sandboxListJson("foreign-id", {
          [NEMOCLAW_CREATE_ATTEMPT_LABEL]: "0".repeat(NEMOCLAW_CREATE_ATTEMPT_NONCE_HEX_LENGTH),
        }),
      ],
      1,
      "selector-identity-mismatch",
    ],
    [
      "loses a previously observed sandbox ID",
      (nonce: string) => [
        "alpha Ready",
        sandboxListJson(
          "alpha-sandbox-id",
          { [NEMOCLAW_CREATE_ATTEMPT_LABEL]: nonce },
          { resource_version: null },
        ),
        "alpha Ready",
        "[]",
      ],
      2,
      "selector-identity-disappeared",
    ],
    [
      "observes a changed sandbox ID across polls",
      (nonce: string) => [
        "alpha Ready",
        sandboxListJson(
          "alpha-sandbox-id",
          { [NEMOCLAW_CREATE_ATTEMPT_LABEL]: nonce },
          { resource_version: null },
        ),
        "alpha Ready",
        sandboxListJson("replacement-sandbox-id", { [NEMOCLAW_CREATE_ATTEMPT_LABEL]: nonce }),
      ],
      2,
      "selector-identity-changed",
    ],
  ])(
    "signals failureCheck instead of returning Ready when readyCheck %s",
    async (_label, responsesForNonce, pollCount, expectedDiagnostic) => {
      let nonce = "";
      let captureIndex = 0;
      let lastReadyResult = true;
      let failureMessage: string | null | undefined = null;
      const input = noGpuInput();
      input.verifyCreatedSandboxBeforeEffects = vi.fn();
      input.revalidateVerifiedSandboxBeforeEffect = vi.fn();
      const patch = createGpuPatchFixture();
      mocks.createDockerGpuSandboxCreatePatch.mockReturnValue(patch);
      mocks.streamSandboxCreate.mockImplementation(async (_command, args, _env, options) => {
        nonce = createAttemptNonce(args);
        const results = Array.from({ length: pollCount }, () => options.readyCheck?.());
        lastReadyResult = Boolean(results.at(-1));
        failureMessage = options.failureCheck?.();
        return {
          status: 1,
          output: String(failureMessage ?? ""),
          sawProgress: true,
        };
      });
      const deps = createGpuFlowDeps();
      vi.mocked(deps.runCaptureOpenshell).mockImplementation(
        () => responsesForNonce(nonce)[captureIndex++] ?? "[]",
      );

      const error = await runSandboxGpuCreateFlow(input, deps).catch((caught: unknown) => caught);

      expect(lastReadyResult).toBe(false);
      expect(failureMessage).toContain(expectedDiagnostic);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain(expectedDiagnostic);
      expect(String(error)).not.toContain("failed (exit 1)");
      expect(input.persistRetainedSandboxRecovery).toHaveBeenCalledExactlyOnceWith(
        expect.not.stringMatching(/reached Ready|exited with code 1/u),
        undefined,
        nonce,
      );
      expect(input.verifyCreatedSandboxBeforeEffects).not.toHaveBeenCalled();
      expect(patch.ensureApplied).not.toHaveBeenCalled();
    },
  );

  it("reports non-zero create failure without claiming Ready when OpenShell rolls back create", async () => {
    let nonce = "";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const input = noGpuInput();
    input.verifyCreatedSandboxBeforeEffects = vi.fn();
    input.revalidateVerifiedSandboxBeforeEffect = vi.fn();
    const patch = createGpuPatchFixture();
    mocks.createDockerGpuSandboxCreatePatch.mockReturnValue(patch);
    mocks.streamSandboxCreate.mockImplementation(async (_command, args) => {
      nonce = createAttemptNonce(args);
      return {
        status: 1,
        output:
          "Error: CreateSandbox failed with rpc.grpc.status_code=13 (container start timeout)",
        sawProgress: true,
      };
    });
    const deps = createGpuFlowDeps();
    vi.mocked(deps.runCaptureOpenshell).mockReturnValue("[]");
    vi.spyOn(performance, "now")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(30_000);

    const error = await runSandboxGpuCreateFlow(input, deps).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("OpenShell sandbox create failed (exit 1)");
    expect(String(error)).toContain("cannot confirm the sandbox was created");
    expect(String(error)).not.toContain("reached Ready");
    expect(input.persistRetainedSandboxRecovery).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("OpenShell sandbox create exited with code 1."),
      undefined,
      nonce,
    );
    const printed = errorSpy.mock.calls.flat().join("\n");
    expect(printed).not.toContain("reached Ready");
    expect(printed).toContain("OpenShell sandbox create exited with code 1.");
    expect(printed).toContain("Last OpenShell create output:");
    expect(printed).toContain("rpc.grpc.status_code=13");
    expect(input.verifyCreatedSandboxBeforeEffects).not.toHaveBeenCalled();
    expect(patch.ensureApplied).not.toHaveBeenCalled();
    expect(mocks.waitForCreatedSandboxReadyWithTrace).not.toHaveBeenCalled();
  });

  it("does not claim reached Ready when durable sandbox ID is missing before runtime recreation", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit:${String(code)}`);
    });
    const input = noGpuInput();
    input.persistStartupCommand = true;
    input.terminalAgent = false;
    input.managedImage = false;
    const patch = createGpuPatchFixture();
    mocks.createDockerGpuSandboxCreatePatch.mockReturnValue(patch);
    mocks.streamSandboxCreate.mockResolvedValue({
      status: 0,
      output: "Created sandbox: alpha",
      sawProgress: true,
    });
    const deps = createGpuFlowDeps();
    vi.mocked(deps.runOpenshell).mockReturnValue({
      status: 1,
      stdout: "",
      stderr: "Error: sandbox not found",
    });

    await expect(runSandboxGpuCreateFlow(input, deps)).rejects.toThrow("process.exit:1");

    const printed = errorSpy.mock.calls.flat().join("\n");
    expect(printed).toContain(
      "OpenShell did not return one exact durable sandbox ID for 'alpha' before runtime recreation.",
    );
    expect(printed).not.toContain("reached Ready");
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(patch.ensureApplied).not.toHaveBeenCalled();
  });

  it("persists attempt-bound recovery when createSandbox returns non-ambiguous failure after readyCheck identity error", async () => {
    let nonce = "";
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit:${String(code)}`);
    });
    const input = noGpuInput();
    input.verifyCreatedSandboxBeforeEffects = vi.fn();
    input.revalidateVerifiedSandboxBeforeEffect = vi.fn();
    const patch = createGpuPatchFixture();
    mocks.createDockerGpuSandboxCreatePatch.mockReturnValue(patch);
    const deps = createGpuFlowDeps();
    deps.createSandbox = vi.fn(async (request, options) => {
      nonce = request.labels?.[NEMOCLAW_CREATE_ATTEMPT_LABEL] ?? "";
      expect(options?.readyCheck?.()).toBe(false);
      return {
        status: 1,
        output: String(options?.failureCheck?.() ?? ""),
        sawProgress: true,
        ambiguous: false,
        diagnostic: "identity failure",
      };
    });
    vi.mocked(deps.runCaptureOpenshell)
      .mockReturnValueOnce("alpha Ready")
      .mockReturnValueOnce(
        sandboxListJson("foreign-id", {
          [NEMOCLAW_CREATE_ATTEMPT_LABEL]: "0".repeat(NEMOCLAW_CREATE_ATTEMPT_NONCE_HEX_LENGTH),
        }),
      );

    await expect(runSandboxGpuCreateFlow(input, deps)).rejects.toThrow(
      "selector-identity-mismatch",
    );

    expect(exitSpy).not.toHaveBeenCalled();
    expect(input.persistRetainedSandboxRecovery).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`${NEMOCLAW_CREATE_ATTEMPT_LABEL}=${nonce}`),
      undefined,
      nonce,
    );
    expect(input.verifyCreatedSandboxBeforeEffects).not.toHaveBeenCalled();
    expect(patch.ensureApplied).not.toHaveBeenCalled();
  });

  it("preserves a real nonzero exit code when close-time readyCheck records an identity failure", async () => {
    let nonce = "";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const input = noGpuInput();
    input.verifyCreatedSandboxBeforeEffects = vi.fn();
    input.revalidateVerifiedSandboxBeforeEffect = vi.fn();
    const patch = createGpuPatchFixture();
    mocks.createDockerGpuSandboxCreatePatch.mockReturnValue(patch);
    mocks.streamSandboxCreate.mockImplementation(async (_command, args, _env, options) => {
      nonce = createAttemptNonce(args);
      // Mirrors streamSandboxCreate's close handler: final readyCheck runs on nonzero exit without calling failureCheck.
      expect(options.readyCheck?.()).toBe(false);
      return {
        status: 23,
        output: "Error: OpenShell create exited with status 23",
        sawProgress: true,
      };
    });
    const deps = createGpuFlowDeps();
    vi.mocked(deps.runCaptureOpenshell)
      .mockReturnValueOnce("alpha Ready")
      .mockReturnValueOnce(
        sandboxListJson("foreign-id", {
          [NEMOCLAW_CREATE_ATTEMPT_LABEL]: "0".repeat(NEMOCLAW_CREATE_ATTEMPT_NONCE_HEX_LENGTH),
        }),
      );

    const error = await runSandboxGpuCreateFlow(input, deps).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("OpenShell sandbox create failed (exit 23)");
    expect(String(error)).toContain("selector-identity-mismatch");
    expect(input.persistRetainedSandboxRecovery).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("OpenShell sandbox create exited with code 23."),
      undefined,
      nonce,
    );
    expect(errorSpy.mock.calls.flat().join("\n")).toContain(
      "OpenShell sandbox create exited with code 23.",
    );
    expect(input.verifyCreatedSandboxBeforeEffects).not.toHaveBeenCalled();
    expect(patch.ensureApplied).not.toHaveBeenCalled();
  });
});
