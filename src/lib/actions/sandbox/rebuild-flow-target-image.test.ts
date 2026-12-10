// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import { expectNoSandboxDelete } from "../../../../test/helpers/rebuild-delete-assertions";
import {
  createRebuildFlowHarness,
  installRebuildFlowTestHooks,
  originalSandboxName,
  snapshotEnv,
} from "../../../../test/helpers/rebuild-flow-generic-harness";
import { cliOpenShellInstalledVersionObserver } from "../../../../test/helpers/rebuild-flow-harness";
import { fingerprintBuildContext } from "../../adapters/fs/build-context-fingerprint";
import { createBuildContextVerifier } from "./rebuild-prepared-image-context";

type RetainedContextMutationPaths = {
  preparedDir: string;
  preparedDockerfile: string;
  replacementDir: string;
  movedPreparedDir: string;
};

type RetainedContextMutation = {
  label: string;
  arrange(paths: RetainedContextMutationPaths): void;
  mutate(paths: RetainedContextMutationPaths): void;
};

const FIXED_CONTEXT_TIME = new Date("2026-01-01T00:00:00.000Z");
const NVIDIA_PROVIDER_OUTPUT = [
  "Name: nvidia-nim",
  "Type: openai",
  "Credential keys: NVIDIA_INFERENCE_API_KEY",
  "Config keys: OPENAI_BASE_URL",
].join("\n");
const retainedContextMetadataMutations: RetainedContextMutation[] = [
  {
    label: "file special bits change",
    arrange: ({ preparedDockerfile }) => fs.chmodSync(preparedDockerfile, 0o755),
    mutate: ({ preparedDockerfile }) => fs.chmodSync(preparedDockerfile, 0o4755),
  },
  {
    label: "independent files become hardlinks",
    arrange: ({ preparedDir }) => {
      const first = path.join(preparedDir, "first.txt");
      const second = path.join(preparedDir, "second.txt");
      fs.writeFileSync(first, "identical\n");
      fs.writeFileSync(second, "identical\n");
      fs.utimesSync(first, FIXED_CONTEXT_TIME, FIXED_CONTEXT_TIME);
      fs.utimesSync(second, FIXED_CONTEXT_TIME, FIXED_CONTEXT_TIME);
      fs.utimesSync(preparedDir, FIXED_CONTEXT_TIME, FIXED_CONTEXT_TIME);
    },
    mutate: ({ preparedDir }) => {
      const first = path.join(preparedDir, "first.txt");
      const second = path.join(preparedDir, "second.txt");
      fs.unlinkSync(second);
      fs.linkSync(first, second);
      fs.utimesSync(preparedDir, FIXED_CONTEXT_TIME, FIXED_CONTEXT_TIME);
    },
  },
  {
    label: "a file mtime alone changes",
    arrange: ({ preparedDockerfile }) =>
      fs.utimesSync(preparedDockerfile, FIXED_CONTEXT_TIME, FIXED_CONTEXT_TIME),
    mutate: ({ preparedDockerfile }) =>
      fs.utimesSync(
        preparedDockerfile,
        FIXED_CONTEXT_TIME,
        new Date(FIXED_CONTEXT_TIME.getTime() + 1_000),
      ),
  },
  {
    label: "the context root is retargeted through a symlink",
    arrange: ({ preparedDockerfile, replacementDir }) => {
      fs.mkdirSync(replacementDir);
      fs.copyFileSync(preparedDockerfile, path.join(replacementDir, "Dockerfile"));
    },
    mutate: ({ preparedDir, replacementDir, movedPreparedDir }) => {
      fs.renameSync(preparedDir, movedPreparedDir);
      fs.symlinkSync(replacementDir, preparedDir, "dir");
      fs.writeFileSync(path.join(replacementDir, "Dockerfile"), "FROM changed-target\n");
    },
  },
];

describe("rebuildSandbox flow: target image", () => {
  installRebuildFlowTestHooks();
  it.runIf(process.platform !== "win32" && process.getuid?.() !== 0)(
    "aborts before backup/delete when the durable custom Dockerfile is unreadable",
    async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-rebuild-from-"));
      const dockerfile = path.join(tempDir, "Dockerfile.unreadable");
      fs.writeFileSync(dockerfile, "FROM scratch\n", { mode: 0o000 });
      const harness = createRebuildFlowHarness({ sandboxEntry: { fromDockerfile: dockerfile } });
      try {
        await expect(
          harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
        ).rejects.toThrow("Recorded custom Dockerfile is unavailable");
        expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
        expect(harness.onboardSpy).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it("fails closed on a corrupt durable custom Dockerfile value", async () => {
    const harness = createRebuildFlowHarness({ sandboxEntry: { fromDockerfile: 42 } });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Recorded custom Dockerfile is invalid");

    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
  });

  it("preserves replacement preflight failure when base-image disposal throws (#7144)", async () => {
    const disposeImageRef = vi.fn(() => {
      throw new Error("base-image cleanup failed");
    });
    const harness = createRebuildFlowHarness({
      baseImagePreflight: {
        ok: true,
        imageRef: `nemoclaw-hermes-sandbox-base-local:rebuild-123-${"a".repeat(16)}-image-${"b".repeat(64)}`,
        overrideEnvVar: "NEMOCLAW_HERMES_SANDBOX_BASE_IMAGE_REF",
        disposeImageRef,
      },
      customImagePreflight: {
        ok: false,
        detail: "replacement build failed",
      },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Replacement sandbox image preflight failed");

    expect(disposeImageRef).toHaveBeenCalledOnce();
    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expect(harness.onboardSpy).not.toHaveBeenCalled();
  });

  it("stops before sandbox mutation when Hermes base-image preflight fails (#11072)", async () => {
    const harness = createRebuildFlowHarness({
      sandboxEntry: { agent: "hermes", provider: "build" },
      baseImagePreflight: { ok: false, imageRef: null, overrideEnvVar: null },
    });

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).resolves.toBeUndefined();

    expect(harness.backupSandboxStateSpy).not.toHaveBeenCalled();
    expectNoSandboxDelete(harness.runOpenshellSpy);
    expect(harness.onboardSpy).not.toHaveBeenCalled();
  });

  it("recreates from the retained context after the source Dockerfile symlink changes", async () => {
    const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-rebuild-source-link-"));
    const preparedDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-rebuild-prepared-"));
    const sourceDockerfile = path.join(sourceDir, "Dockerfile");
    const preparedDockerfile = path.join(preparedDir, "Dockerfile");
    fs.writeFileSync(path.join(sourceDir, "Dockerfile.safe"), "FROM scratch\n# safe\n");
    fs.writeFileSync(path.join(sourceDir, "Dockerfile.changed"), "FROM scratch\n# changed\n");
    fs.symlinkSync("Dockerfile.safe", sourceDockerfile);
    fs.writeFileSync(preparedDockerfile, "FROM scratch\n# safe\n");
    const cleanupBuildCtx = vi.fn(() => {
      fs.rmSync(preparedDir, { recursive: true, force: true });
      return true;
    });
    const prepared = {
      buildCtx: preparedDir,
      stagedDockerfile: preparedDockerfile,
      cleanupBuildCtx,
      buildId: "source-link-prepared",
      origin: "custom" as const,
      contextFingerprint: fingerprintBuildContext(preparedDir),
      verifyBuildCtx: createBuildContextVerifier(preparedDir, fingerprintBuildContext(preparedDir)),
      rebuildTarget: { agentName: null, fromDockerfile: sourceDockerfile },
    };
    const harness = createRebuildFlowHarness({
      sandboxEntry: { fromDockerfile: sourceDockerfile },
      customImagePreflight: {
        ok: true,
        imageTag: "nemoclaw-rebuild-preflight:source-link",
        prepared,
      },
      beforeBackup: () => {
        fs.unlinkSync(sourceDockerfile);
        fs.symlinkSync("Dockerfile.changed", sourceDockerfile);
      },
      onboard: (_session, options) => {
        expect(options.fromDockerfile).toBe(sourceDockerfile);
        expect(options.preparedImageRebuild?.buildContext).toBe(prepared);
        expect(fs.readFileSync(sourceDockerfile, "utf8")).toContain("# changed");
        expect(fs.readFileSync(preparedDockerfile, "utf8")).toContain("# safe");
      },
    });

    try {
      await expect(
        harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
      ).resolves.toBeUndefined();

      expect(harness.onboardSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          fromDockerfile: sourceDockerfile,
          preparedImageRebuild: expect.objectContaining({ buildContext: prepared }),
        }),
      );
      expect(cleanupBuildCtx).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(sourceDir, { recursive: true, force: true });
      fs.rmSync(preparedDir, { recursive: true, force: true });
    }
  });

  it("aborts before delete when the retained context changes after preflight", async () => {
    const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-rebuild-source-"));
    const preparedDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-rebuild-prepared-"));
    const sourceDockerfile = path.join(sourceDir, "Dockerfile");
    const preparedDockerfile = path.join(preparedDir, "Dockerfile");
    fs.writeFileSync(sourceDockerfile, "FROM scratch\n# source\n");
    fs.writeFileSync(preparedDockerfile, "FROM scratch\n# prepared\n");
    const cleanupBuildCtx = vi.fn(() => {
      fs.rmSync(preparedDir, { recursive: true, force: true });
      return true;
    });
    const prepared = {
      buildCtx: preparedDir,
      stagedDockerfile: preparedDockerfile,
      cleanupBuildCtx,
      buildId: "mutated-prepared",
      origin: "custom" as const,
      contextFingerprint: fingerprintBuildContext(preparedDir),
      verifyBuildCtx: createBuildContextVerifier(preparedDir, fingerprintBuildContext(preparedDir)),
      rebuildTarget: { agentName: null, fromDockerfile: sourceDockerfile },
    };
    const harness = createRebuildFlowHarness({
      sandboxEntry: { fromDockerfile: sourceDockerfile },
      customImagePreflight: {
        ok: true,
        imageTag: "nemoclaw-rebuild-preflight:mutated",
        prepared,
      },
      beforeBackup: () => fs.writeFileSync(preparedDockerfile, "FROM scratch\n# changed\n"),
    });

    try {
      await expect(
        harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
      ).rejects.toThrow("Replacement sandbox image context changed before delete");

      expectNoSandboxDelete(harness.runOpenshellSpy);
      expect(harness.onboardSpy).not.toHaveBeenCalled();
      expect(cleanupBuildCtx).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(sourceDir, { recursive: true, force: true });
      fs.rmSync(preparedDir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== "win32").each(retainedContextMetadataMutations)(
    "aborts before delete when $label after preflight",
    async ({ arrange, mutate, label }) => {
      const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-rebuild-seal-"));
      const sourceDir = path.join(testRoot, "source");
      const preparedDir = path.join(testRoot, "prepared");
      const replacementDir = path.join(testRoot, "replacement");
      const movedPreparedDir = path.join(testRoot, "prepared-moved");
      fs.mkdirSync(sourceDir);
      fs.mkdirSync(preparedDir);
      const sourceDockerfile = path.join(sourceDir, "Dockerfile");
      const preparedDockerfile = path.join(preparedDir, "Dockerfile");
      fs.writeFileSync(sourceDockerfile, "FROM scratch\n# source\n");
      fs.writeFileSync(preparedDockerfile, "FROM scratch\n# prepared\n");
      const mutationPaths = {
        preparedDir,
        preparedDockerfile,
        replacementDir,
        movedPreparedDir,
      };
      arrange(mutationPaths);
      const cleanupBuildCtx = vi.fn(() => {
        fs.rmSync(preparedDir, { recursive: true, force: true });
        return true;
      });
      const contextFingerprint = fingerprintBuildContext(preparedDir);
      const prepared = {
        buildCtx: preparedDir,
        stagedDockerfile: preparedDockerfile,
        cleanupBuildCtx,
        buildId: `metadata-mutated-${label}`,
        origin: "custom" as const,
        contextFingerprint,
        verifyBuildCtx: createBuildContextVerifier(preparedDir, contextFingerprint),
        rebuildTarget: { agentName: null, fromDockerfile: sourceDockerfile },
      };
      const harness = createRebuildFlowHarness({
        sandboxEntry: { fromDockerfile: sourceDockerfile },
        customImagePreflight: {
          ok: true,
          imageTag: "nemoclaw-rebuild-preflight:metadata-mutated",
          prepared,
        },
        beforeBackup: () => mutate(mutationPaths),
      });

      try {
        await expect(
          harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
        ).rejects.toThrow("Replacement sandbox image context changed before delete");
        expectNoSandboxDelete(harness.runOpenshellSpy);
        expect(harness.onboardSpy).not.toHaveBeenCalled();
        expect(cleanupBuildCtx).toHaveBeenCalledOnce();
      } finally {
        fs.rmSync(testRoot, { recursive: true, force: true });
      }
    },
  );

  it("rebuilds a legacy remote target on OpenShell 0.0.116 despite another sandbox session (#5735)", async () => {
    vi.spyOn(cliOpenShellInstalledVersionObserver, "observeInstalledVersion").mockReturnValue({
      ok: true,
      version: "0.0.116",
    });
    const restoreEnv = snapshotEnv(["NVIDIA_INFERENCE_API_KEY"]);
    process.env.NVIDIA_INFERENCE_API_KEY = "nvapi-key"; // pass credential preflight
    try {
      const harness = createRebuildFlowHarness({
        applyPreset: () => true,
        sandboxEntry: {
          provider: "nvidia-nim",
          model: "nvidia/nemotron",
          credentialEnv: "NVIDIA_INFERENCE_API_KEY",
        },
        sessionSandboxName: "some-other-sandbox",
        runOpenshell: (args) =>
          args[0] === "provider" && args[1] === "get"
            ? {
                status: 0,
                output: NVIDIA_PROVIDER_OUTPUT,
                stdout: NVIDIA_PROVIDER_OUTPUT,
                stderr: "",
              }
            : undefined,
      });
      const staleEndpoint = "https://stale.example.test/v1";
      harness.session.endpointUrl = staleEndpoint;
      harness.session.metadata = {
        gatewayName: "nemoclaw",
        fromDockerfile: "/tmp/unrelated.Dockerfile",
      };
      harness.session.webSearchConfig = { fetchEnabled: true };
      harness.session.gpuPassthrough = true;

      await expect(
        harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
      ).resolves.toBeUndefined();

      expect(harness.onboardSpy).toHaveBeenCalled();
      const providerPreflightCall = harness.runOpenshellSpy.mock.calls.findIndex(
        ([args]) => Array.isArray(args) && args[0] === "provider",
      );
      expect(providerPreflightCall).toBeGreaterThanOrEqual(0);
      expect(harness.ensureTargetGatewaySpy.mock.invocationCallOrder[0]).toBeLessThan(
        harness.runOpenshellSpy.mock.invocationCallOrder[providerPreflightCall],
      );
      expect(harness.session.endpointUrl).not.toBe(staleEndpoint);
      expect(harness.session.metadata).toMatchObject({ fromDockerfile: null });
      expect(harness.session.webSearchConfig).toBeNull();
      expect(harness.session).not.toHaveProperty("policyPresets");
      expect(harness.session.gpuPassthrough).toBe(false);
      expect(harness.runOpenshellSpy).toHaveBeenCalledWith(
        ["sandbox", "delete", "-g", "nemoclaw", "alpha"],
        expect.objectContaining({ ignoreError: true }),
      );
    } finally {
      restoreEnv();
    }
  });

  it("rejects a retired Hermes router with a non-matching session (#5735)", async () => {
    const harness = createRebuildFlowHarness({
      applyPreset: () => true,
      sandboxEntry: { provider: "nvidia-router", model: "router-model" },
      sessionSandboxName: "some-other-sandbox",
    });
    harness.session.routerPid = 4242;
    harness.session.routerCredentialHash = "router-credential-hash";

    await expect(
      harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
    ).rejects.toThrow("Model Router has been removed");

    expectNoSandboxDelete(harness.runOpenshellSpy);
    expect(harness.onboardSpy).not.toHaveBeenCalled();
    expect(harness.session.routerPid).toBe(4242);
    expect(harness.session.routerCredentialHash).toBe("router-credential-hash");
  });

  it("marks recreate onboarding failures as terminal and preserves retry cleanup", async () => {
    const overrideEnvVar = "NEMOCLAW_HERMES_SANDBOX_BASE_IMAGE_REF";
    const restoreEnv = snapshotEnv([overrideEnvVar]);
    const disposeImageRef = vi.fn(() => true);
    process.env[overrideEnvVar] = "nemoclaw-hermes-sandbox-base-local:image-caller";
    try {
      const harness = createRebuildFlowHarness({
        baseImagePreflight: {
          ok: true,
          imageRef: "nemoclaw-hermes-sandbox-base-local:image-preflighted",
          overrideEnvVar,
          disposeImageRef,
        },
        onboard: (session) => {
          expect(process.env[overrideEnvVar]).toBe(
            "nemoclaw-hermes-sandbox-base-local:image-preflighted",
          );
          session.lastStepStarted = "sandbox";
          throw new Error("inner recreate boom");
        },
      });

      await expect(
        harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
      ).rejects.toThrow("Recreate failed");

      expect(process.env[overrideEnvVar]).toBe("nemoclaw-hermes-sandbox-base-local:image-caller");
      expect(harness.releaseOnboardLockSpy).toHaveBeenCalled();
      expect(harness.finalizeIncompleteOnboardStepSpy).toHaveBeenCalledWith(
        "sandbox",
        "Rebuild recreate failed",
        false,
      );
      expect(disposeImageRef).toHaveBeenCalledOnce();
      expect(harness.session).toMatchObject({
        status: "failed",
        failure: { step: "sandbox", message: "Rebuild recreate failed" },
        machine: { state: "failed" },
        steps: { sandbox: { status: "failed", error: "Rebuild recreate failed" } },
      });
      expect(process.env.NEMOCLAW_SANDBOX_NAME).toBe(originalSandboxName);

      const errors = harness.errorSpy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(errors).toContain("Recreate failed after sandbox was destroyed");
      expect(errors).toContain(`Backup is preserved at: ${harness.backupPath}`);
      expect(errors).toContain("nemoclaw alpha rebuild --yes");
    } finally {
      restoreEnv();
    }
  });

  it("runs every final cleanup when the base-image disposer throws", async () => {
    const cleanupBuildCtx = vi.fn(() => true);
    const preparedDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-rebuild-cleanup-"));
    const preparedDockerfile = path.join(preparedDir, "Dockerfile");
    fs.writeFileSync(preparedDockerfile, "FROM scratch\n");
    const harness = createRebuildFlowHarness({
      baseImagePreflight: {
        ok: true,
        imageRef: "nemoclaw-hermes-sandbox-base-local:image-preflighted",
        overrideEnvVar: "NEMOCLAW_HERMES_SANDBOX_BASE_IMAGE_REF",
        disposeImageRef: () => {
          throw new Error("base cleanup boom");
        },
      },
      customImagePreflight: {
        ok: true,
        imageTag: "nemoclaw-rebuild-preflight:test",
        prepared: {
          buildCtx: preparedDir,
          stagedDockerfile: preparedDockerfile,
          cleanupBuildCtx,
          origin: "generated",
          buildId: "rebuild-cleanup",
          contextFingerprint: fingerprintBuildContext(preparedDir),
          verifyBuildCtx: createBuildContextVerifier(
            preparedDir,
            fingerprintBuildContext(preparedDir),
          ),
          rebuildTarget: { agentName: "hermes", fromDockerfile: null },
        },
      },
    });

    try {
      await expect(
        harness.rebuildSandbox("alpha", ["--yes"], { throwOnError: true }),
      ).resolves.toBeUndefined();

      expect(cleanupBuildCtx).toHaveBeenCalledOnce();
      expect(harness.releaseOnboardLockSpy).toHaveBeenCalledOnce();
    } finally {
      fs.rmSync(preparedDir, { recursive: true, force: true });
    }
  });
});
