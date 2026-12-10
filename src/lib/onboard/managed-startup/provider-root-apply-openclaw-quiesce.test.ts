// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  MANAGED_STARTUP_E2E_CORPORATE_CA_PEM,
  managedStartupE2eProfile,
} from "../../../../scripts/checks/generate-managed-startup-profile-fixture.mts";
import type {
  RuntimeProviderBundle,
  RuntimeProviderPrivilegedSandboxCommandInput,
} from "../runtime-provider/contract";
import * as ownerLease from "./openclaw-owner-lease";
import { encodeManagedStartupProfile } from "./profile";
import {
  completeProviderManagedStartup,
  stageOpenClawManagedStartupBackupQuiesce,
} from "./provider-root-apply";
import { createManagedStartupRootApplyRequest } from "./root-apply";

const CONTAINER_ID = "a".repeat(64);
const IMAGE_ID = `sha256:${"b".repeat(64)}`;
const SANDBOX_ID = "sandbox-openclaw-managed";
const SANDBOX_NAME = "upgrade-repro";

describe("managed startup OpenClaw backup-quiesce staging", () => {
  it("stages OpenClaw backup quiesce after commit and before hold release when requested", () => {
    const events: string[] = [];
    const transaction = {
      agent: "openclaw" as const,
      bootstrapIdentity: "c".repeat(64),
      containerId: CONTAINER_ID,
      image: IMAGE_ID,
      protocol: "identity-bound" as const,
      providerId: "docker" as const,
    };
    const request = createManagedStartupRootApplyRequest({
      agent: "openclaw",
      corporateCaB64: Buffer.from(MANAGED_STARTUP_E2E_CORPORATE_CA_PEM, "utf8").toString("base64"),
      encodedProfile: encodeManagedStartupProfile(
        managedStartupE2eProfile("openclaw", false, true, true),
      ),
    });
    const operations = {
      applyProviderManagedStartupRootRequest: vi.fn(() => {
        events.push("apply");
        return transaction;
      }),
      finalizeProviderManagedStartupSharedState: vi.fn(() => {
        events.push("commit");
        return { supervisorReady: true, failure: null };
      }),
      stageOpenClawManagedStartupBackupQuiesce: vi.fn(() => {
        events.push("quiesce");
      }),
      releaseProviderManagedStartupHold: vi.fn(() => {
        events.push("release");
      }),
    };

    const result = completeProviderManagedStartup(
      {
        runtimeProvider: {} as RuntimeProviderBundle,
        sandboxName: SANDBOX_NAME,
        sandboxId: SANDBOX_ID,
        bootstrapIdentity: "c".repeat(64),
        request,
        holdOpenClawInBackupQuiesce: true,
      },
      {},
      operations,
    );

    expect(result).toBe(transaction);
    expect(events).toEqual(["apply", "commit", "quiesce", "release"]);
    expect(operations.stageOpenClawManagedStartupBackupQuiesce).toHaveBeenCalledWith({
      runtimeProvider: {},
      sandboxName: SANDBOX_NAME,
      sandboxId: SANDBOX_ID,
      transaction,
    });
  });

  it("keeps the startup hold closed when OpenClaw backup-quiesce staging fails", () => {
    const events: string[] = [];
    const transaction = {
      agent: "openclaw" as const,
      bootstrapIdentity: "c".repeat(64),
      containerId: CONTAINER_ID,
      image: IMAGE_ID,
      protocol: "identity-bound" as const,
      providerId: "docker" as const,
    };
    const request = createManagedStartupRootApplyRequest({
      agent: "openclaw",
      corporateCaB64: Buffer.from(MANAGED_STARTUP_E2E_CORPORATE_CA_PEM, "utf8").toString("base64"),
      encodedProfile: encodeManagedStartupProfile(
        managedStartupE2eProfile("openclaw", false, true, true),
      ),
    });
    const operations = {
      applyProviderManagedStartupRootRequest: vi.fn(() => {
        events.push("apply");
        return transaction;
      }),
      finalizeProviderManagedStartupSharedState: vi.fn(() => {
        events.push("commit");
        return { supervisorReady: true, failure: null };
      }),
      stageOpenClawManagedStartupBackupQuiesce: vi.fn(() => {
        events.push("quiesce");
        throw new Error("backup quiesce staging failed");
      }),
      releaseProviderManagedStartupHold: vi.fn(() => {
        events.push("release");
      }),
    };

    expect(() =>
      completeProviderManagedStartup(
        {
          runtimeProvider: {} as RuntimeProviderBundle,
          sandboxName: SANDBOX_NAME,
          sandboxId: SANDBOX_ID,
          bootstrapIdentity: "c".repeat(64),
          request,
          holdOpenClawInBackupQuiesce: true,
        },
        {},
        operations,
      ),
    ).toThrow(/backup quiesce staging failed/u);
    expect(events).toEqual(["apply", "commit", "quiesce"]);
    expect(operations.releaseProviderManagedStartupHold).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "fresh OpenClaw onboarding",
      hold: false,
      agent: "openclaw" as const,
      protocol: "identity-bound" as const,
    },
    {
      label: "non-OpenClaw managed agent",
      hold: true,
      agent: "hermes" as const,
      protocol: "identity-bound" as const,
    },
    {
      label: "legacy-unbound OpenClaw protocol",
      hold: true,
      agent: "openclaw" as const,
      protocol: "legacy-unbound" as const,
    },
  ])("skips backup-quiesce staging for $label", ({ hold, agent, protocol }) => {
    const transaction = {
      agent,
      bootstrapIdentity: "c".repeat(64),
      containerId: CONTAINER_ID,
      image: IMAGE_ID,
      protocol,
      providerId: "docker" as const,
    };
    const request = createManagedStartupRootApplyRequest({
      agent,
      corporateCaB64: Buffer.from(MANAGED_STARTUP_E2E_CORPORATE_CA_PEM, "utf8").toString("base64"),
      encodedProfile: encodeManagedStartupProfile(
        managedStartupE2eProfile(agent, false, true, true),
      ),
    });
    const stage = vi.fn();
    const release = vi.fn();

    completeProviderManagedStartup(
      {
        runtimeProvider: {} as RuntimeProviderBundle,
        sandboxName: SANDBOX_NAME,
        sandboxId: SANDBOX_ID,
        bootstrapIdentity: "c".repeat(64),
        request,
        ...(hold ? { holdOpenClawInBackupQuiesce: true } : {}),
      },
      {},
      {
        applyProviderManagedStartupRootRequest: vi.fn(() => transaction),
        finalizeProviderManagedStartupSharedState: vi.fn(() => ({
          supervisorReady: true,
          failure: null,
        })),
        stageOpenClawManagedStartupBackupQuiesce: stage,
        releaseProviderManagedStartupHold: release,
      },
    );

    expect(stage).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    { label: "root execution", delegated: false },
    { label: "delegated sandbox-user execution", delegated: true },
  ])("stages backup quiesce in the exact container through $label", ({ delegated }) => {
    const labels = {
      "openshell.ai/managed-by": "openshell",
      "openshell.ai/sandbox-name": SANDBOX_NAME,
      "openshell.ai/sandbox-id": SANDBOX_ID,
      "openshell.ai/sandbox-workspace": "default",
    };
    const capture = vi.fn(() => ({
      status: 0,
      stdout: JSON.stringify([
        {
          Id: CONTAINER_ID,
          Image: IMAGE_ID,
          Config: { Labels: labels },
          State: { Dead: false, Paused: false, Restarting: false, Running: true },
        },
      ]),
      stderr: "",
    }));
    const execute = vi.fn((_input: RuntimeProviderPrivilegedSandboxCommandInput) => ({
      status: 0,
      stdout: "",
      stderr: "",
    }));
    const executeAsSandboxUser = vi.fn((_input: RuntimeProviderPrivilegedSandboxCommandInput) => ({
      status: 0,
      stdout: "",
      stderr: "",
    }));
    const runtimeProvider = {
      identity: { id: "docker" },
      lifecycle: {
        supported: true,
        privilegedSandboxControl: {
          resolveTarget: () => ({ resourceHandle: CONTAINER_ID }),
          execute,
          executeAsSandboxUser,
        },
      },
      containerEngine: {
        supported: true,
        identities: [{ operation: "sandbox-lifecycle" }],
        capture,
      },
    } as unknown as RuntimeProviderBundle;

    stageOpenClawManagedStartupBackupQuiesce({
      runtimeProvider,
      sandboxName: SANDBOX_NAME,
      sandboxId: SANDBOX_ID,
      transaction: {
        agent: "openclaw",
        bootstrapIdentity: "c".repeat(64),
        containerId: CONTAINER_ID,
        image: IMAGE_ID,
        protocol: "identity-bound",
        providerId: "docker",
        ...(delegated ? { delegatedProfile: "encoded-profile" } : {}),
      },
    });

    const selected = delegated ? executeAsSandboxUser : execute;
    const other = delegated ? execute : executeAsSandboxUser;
    expect(selected).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    const call = selected.mock.calls[0]?.[0];
    expect(call?.expectedResourceHandle).toBe(CONTAINER_ID);
    expect(call?.command.slice(-3)).toEqual(["python3", "-I", "-"]);
    expect(call?.input?.toString("utf8")).toBe(ownerLease.buildOpenClawBackupQuiesceMarkerStager());

    selected.mockReturnValueOnce({ status: 1, stdout: "", stderr: "permission denied" });
    expect(() =>
      stageOpenClawManagedStartupBackupQuiesce({
        runtimeProvider,
        sandboxName: SANDBOX_NAME,
        sandboxId: SANDBOX_ID,
        transaction: {
          agent: "openclaw",
          bootstrapIdentity: "c".repeat(64),
          containerId: CONTAINER_ID,
          image: IMAGE_ID,
          protocol: "identity-bound",
          providerId: "docker",
          ...(delegated ? { delegatedProfile: "encoded-profile" } : {}),
        },
      }),
    ).toThrow(/OpenClaw backup-quiesce staging failed.*permission denied/u);
  });

  it("writes the backup-quiesce marker atomically with owner-only mode and refuses symlinks", () => {
    const withFixture = (
      run: (paths: {
        readonly tmpRoot: string;
        readonly stateRoot: string;
        readonly readyPath: string;
      }) => void,
    ) => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-quiesce-stager-"));
      try {
        const stateRoot = path.join(tmpRoot, ".openclaw");
        const readyPath = path.join(tmpRoot, "nemoclaw-post-upgrade-doctor-ready");
        fs.mkdirSync(stateRoot, { mode: 0o700 });
        run({ tmpRoot, stateRoot, readyPath });
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    };

    const readRegularMarker = (markerPath: string) => {
      const fd = fs.openSync(markerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        return {
          mode: fs.fstatSync(fd).mode & 0o777,
          content: fs.readFileSync(fd, "utf8"),
        };
      } finally {
        fs.closeSync(fd);
      }
    };

    withFixture(({ stateRoot, readyPath }) => {
      fs.writeFileSync(readyPath, "stale\n", { mode: 0o600 });
      const script = ownerLease.buildOpenClawBackupQuiesceMarkerStager({ stateRoot, readyPath });
      const first = spawnSync("python3", ["-I", "-"], { input: script, encoding: "utf8" });
      expect(first.status, first.stderr).toBe(0);
      const markerPath = path.join(stateRoot, ".nemoclaw-post-upgrade-doctor");
      expect(readRegularMarker(markerPath)).toEqual({
        mode: 0o600,
        content: "nemoclaw-openclaw-backup-quiesce-v1\n",
      });
      expect(fs.existsSync(readyPath)).toBe(false);
      expect(fs.readdirSync(stateRoot)).toEqual([".nemoclaw-post-upgrade-doctor"]);

      // Retrying over an existing regular marker succeeds cleanly.
      const retry = spawnSync("python3", ["-I", "-"], { input: script, encoding: "utf8" });
      expect(retry.status, retry.stderr).toBe(0);
      expect(readRegularMarker(markerPath)).toEqual({
        mode: 0o600,
        content: "nemoclaw-openclaw-backup-quiesce-v1\n",
      });
    });

    // Symlinked marker is refused without writing a replacement.
    withFixture(({ stateRoot, readyPath }) => {
      const markerPath = path.join(stateRoot, ".nemoclaw-post-upgrade-doctor");
      fs.symlinkSync("/etc/hosts", markerPath);
      const script = ownerLease.buildOpenClawBackupQuiesceMarkerStager({ stateRoot, readyPath });
      const symlinkMarker = spawnSync("python3", ["-I", "-"], { input: script, encoding: "utf8" });
      expect(symlinkMarker.status).not.toBe(0);
      expect(fs.lstatSync(markerPath).isSymbolicLink()).toBe(true);
    });

    // Symlinked state root is refused.
    withFixture(({ tmpRoot, stateRoot, readyPath }) => {
      const symlinkRoot = path.join(tmpRoot, "link-openclaw");
      fs.symlinkSync(stateRoot, symlinkRoot);
      const symlinkState = spawnSync("python3", ["-I", "-"], {
        input: ownerLease.buildOpenClawBackupQuiesceMarkerStager({
          stateRoot: symlinkRoot,
          readyPath,
        }),
        encoding: "utf8",
      });
      expect(symlinkState.status).not.toBe(0);
    });

    // Symlinked stale ready receipt is refused.
    withFixture(({ stateRoot, readyPath }) => {
      fs.symlinkSync("/etc/hosts", readyPath);
      const script = ownerLease.buildOpenClawBackupQuiesceMarkerStager({ stateRoot, readyPath });
      const symlinkReady = spawnSync("python3", ["-I", "-"], { input: script, encoding: "utf8" });
      expect(symlinkReady.status).not.toBe(0);
      expect(fs.existsSync(path.join(stateRoot, ".nemoclaw-post-upgrade-doctor"))).toBe(false);
    });
  });
});
