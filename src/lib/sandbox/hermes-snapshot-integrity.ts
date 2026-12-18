// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { CURRENT_RUNTIME_PROVIDER_BUNDLES } from "../onboard/runtime-provider/current";
import { requireRuntimeProviderBundleForSandbox } from "../onboard/runtime-provider/registry";
import type { SandboxEntry } from "../state/registry/types";
import type { HermesSnapshotIntegrityInputs } from "../state/sandbox";
import { registeredSandboxNames } from "./privileged-exec";

export type SnapshotTargetResolver = () => SandboxEntry | null | Promise<SandboxEntry | null>;

/** Bind snapshot trust publication to the replacement resource, including before registration. */
export async function prepareHermesSnapshotIntegrity(
  sandboxName: string,
  resolveTarget: SnapshotTargetResolver,
) {
  const currentTarget = async () => {
    const sandbox = await resolveTarget();
    if (!sandbox || sandbox.agent !== "hermes" || sandbox.name !== sandboxName) {
      throw new Error("Hermes snapshot target authority is unavailable");
    }
    const provider = requireRuntimeProviderBundleForSandbox(
      sandbox,
      CURRENT_RUNTIME_PROVIDER_BUNDLES,
    );
    if (!provider.lifecycle.supported) {
      throw new Error("Hermes snapshot target has no privileged runtime control");
    }
    const control = provider.lifecycle.privilegedSandboxControl;
    const input = {
      sandbox,
      sandboxName,
      registeredSandboxNames: registeredSandboxNames(sandboxName),
    };
    const identity = control.resolveTarget(input);
    if (identity.providerId !== provider.identity.id) {
      throw new Error("Hermes snapshot target provider identity disagrees with runtime control");
    }
    return { control, input, identity };
  };
  const initial = await currentTarget();
  const pinned = initial.identity;
  // Custom or retained images can predate archive-bound adoption. Discover
  // support before restore changes any files; never fall back to hash refresh.
  const capability = initial.control.execute({
    ...initial.input,
    expectedResourceHandle: pinned.resourceHandle,
    sanitizeEnvironment: true,
    timeoutMs: 15_000,
    maxOutputBytes: 64 * 1024,
    command: [
      "/opt/hermes/.venv/bin/python",
      "-I",
      "/usr/local/lib/nemoclaw/hermes-runtime-config-guard.py",
      "--help",
    ],
  });
  if (
    capability.status !== 0 ||
    capability.signal ||
    capability.error ||
    !capability.stdout.toString("utf8").includes("--restore-snapshot-env-sha256")
  ) {
    throw new Error(
      "Hermes target image does not support verified snapshot integrity; rebuild with an updated image before restoring",
    );
  }
  const assertCurrent = async () => {
    const current = await currentTarget();
    if (
      current.identity.providerId !== pinned.providerId ||
      current.identity.resourceHandle !== pinned.resourceHandle
    ) {
      throw new Error("Hermes snapshot target runtime identity changed");
    }
    return current;
  };
  return {
    assertCurrent: async () => {
      await assertCurrent();
    },
    publish: async (inputs: HermesSnapshotIntegrityInputs) => {
      const { control, input } = await assertCurrent();
      const result = control.execute({
        ...input,
        expectedResourceHandle: pinned.resourceHandle,
        sanitizeEnvironment: true,
        timeoutMs: 150_000,
        maxOutputBytes: 1024 * 1024,
        input: inputs.config,
        command: [
          "/opt/hermes/.venv/bin/python",
          "-I",
          "/usr/local/lib/nemoclaw/hermes-runtime-config-guard.py",
          "write-config",
          "--hermes-dir",
          "/sandbox/.hermes",
          "--hash-file",
          "/etc/nemoclaw/hermes.config-hash",
          "--state-file",
          "/run/nemoclaw/hermes-restart-seal.json",
          "--expected-config-sha256",
          inputs.configSha256,
          "--restore-snapshot-env-sha256",
          inputs.envSha256,
        ],
      });
      if (result.status !== 0 || result.signal || result.error) {
        // Guard input can contain configuration secrets; keep transport output private.
        throw new Error(
          "Hermes snapshot integrity publication failed; retain the snapshot and retry after checking runtime diagnostics",
        );
      }
      await assertCurrent();
    },
  };
}
