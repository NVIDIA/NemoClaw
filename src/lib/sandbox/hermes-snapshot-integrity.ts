// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { randomBytes } from "node:crypto";
import { buildValidatedCurlCommandArgs } from "../adapters/http/curl-args";
import type { OpenShellRuntimeSelection } from "../adapters/openshell/runtime-selection";
import { createSdkOpenShellSandboxStateLifecycle } from "../adapters/openshell/sandbox-lifecycle-sdk";
import { executeOrdinarySandboxArgvCommand } from "../adapters/sandbox/ordinary-command";
import type { AgentHealthProbe } from "../agent/definition-types";
import { managedImageRuntimeIdentity } from "../onboard/managed-image/agents";
import { waitUntilAsync } from "../onboard/readiness-wait";
import {
  resolveSandboxHermesApiPort,
  retargetHermesApiPortInUrl,
} from "../onboard/hermes-api-port";
import { CURRENT_RUNTIME_PROVIDER_BUNDLES } from "../onboard/runtime-provider/current";
import { requireRuntimeProviderBundleForSandbox } from "../onboard/runtime-provider/registry";
import type { SandboxEntry } from "../state/registry/types";
import type { HermesSnapshotIntegrityInputs } from "../state/sandbox";
import { registeredSandboxNames } from "./privileged-exec";

export type SnapshotTargetResolver = () => SandboxEntry | null | Promise<SandboxEntry | null>;

const STARTUP_COMPLETION_COMMAND = [
  "/usr/bin/python3",
  "-I",
  "-c",
  "import runpy, sys; " +
    's = runpy.run_path("/usr/local/lib/nemoclaw/hermes-startup-completion.py"); ' +
    'sys.exit(1 if s["requires_completion"]() and s["read_completion"]() is None else 0)',
];

/** Bind snapshot trust publication to the replacement resource, including before registration. */
export async function prepareHermesSnapshotIntegrity(
  sandboxName: string,
  resolveTarget: SnapshotTargetResolver,
  healthProbe: AgentHealthProbe | null | undefined,
  runtimeSelection?: OpenShellRuntimeSelection,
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
    return { control, input, identity, sandbox };
  };
  const initial = await currentTarget();
  const pinned = initial.identity;
  const fingerprint = initial.sandbox.lifecycleLiveIdentityFingerprint;
  const gatewayName = initial.sandbox.gatewayName ?? "nemoclaw";
  const apiPort = resolveSandboxHermesApiPort(initial.sandbox);
  if (
    !healthProbe?.url ||
    !Number.isFinite(healthProbe.timeout_seconds) ||
    healthProbe.timeout_seconds <= 0
  ) {
    throw new Error("Hermes snapshot restore requires its native startup readiness contract");
  }
  const probeCommand = [
    "curl",
    ...buildValidatedCurlCommandArgs([
      "-sf",
      "--max-time",
      "3",
      retargetHermesApiPortInUrl(healthProbe.url, apiPort),
    ]),
  ];
  if (
    !fingerprint ||
    !/^[a-f0-9]{64}$/u.test(fingerprint) ||
    (runtimeSelection &&
      (runtimeSelection.gatewayName !== gatewayName || runtimeSelection.workspace !== "default"))
  ) {
    throw new Error("Hermes snapshot restore requires immutable OpenShell target authority");
  }
  const maintenanceCommand = [
    "/usr/bin/python3",
    "-I",
    "/usr/local/lib/nemoclaw/hermes-snapshot-maintenance.py",
  ];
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
  const maintenance = initial.control.execute({
    ...initial.input,
    expectedResourceHandle: pinned.resourceHandle,
    sanitizeEnvironment: true,
    timeoutMs: 15_000,
    maxOutputBytes: 64 * 1024,
    command: [...maintenanceCommand, "capability"],
  });
  if (
    maintenance.status !== 0 ||
    maintenance.signal ||
    maintenance.error ||
    maintenance.stdout.toString("utf8").trim() !== "hermes-snapshot-maintenance-v2"
  ) {
    throw new Error(
      "Hermes target image does not support offline snapshot restore; rebuild with an updated image before restoring",
    );
  }
  const assertCurrent = async () => {
    const current = await currentTarget();
    if (
      current.identity.providerId !== pinned.providerId ||
      current.identity.resourceHandle !== pinned.resourceHandle ||
      current.sandbox.lifecycleLiveIdentityFingerprint !== fingerprint ||
      resolveSandboxHermesApiPort(current.sandbox) !== apiPort ||
      (current.sandbox.gatewayName ?? "nemoclaw") !== gatewayName
    ) {
      throw new Error("Hermes snapshot target runtime identity changed");
    }
    return current;
  };
  const token = randomBytes(32).toString("hex");
  let archive: string | undefined;
  let held = false;
  let startupDeadline: number | undefined;
  let startupReady = false;
  let restoreEnvironment: NodeJS.ProcessEnv | undefined;
  const command = async (
    action: "arm" | "wait" | "check" | "publish" | "release" | "verify-release",
    deadline?: number,
  ) => {
    const { control, input } = await assertCurrent();
    const timeoutMs = Math.min(
      action === "wait" ? 20_000 : 15_000,
      deadline === undefined ? Infinity : deadline - Date.now(),
    );
    if (timeoutMs <= 0) {
      throw new Error(
        "Hermes restored startup readiness deadline expired; retain the backup and target for recovery",
      );
    }
    const result = control.execute({
      ...input,
      expectedResourceHandle: pinned.resourceHandle,
      sanitizeEnvironment: true,
      timeoutMs,
      maxOutputBytes: 64 * 1024,
      command: [...maintenanceCommand, action, token, archive!],
    });
    if (result.status !== 0 || result.signal || result.error) {
      throw new Error(
        `Hermes snapshot maintenance ${action} failed; retain the backup and target for recovery`,
      );
    }
  };
  const assertHeld = async () => {
    if (!held) throw new Error("Hermes snapshot startup hold is not established");
    await command("check");
  };
  const assertReleased = async () => {
    if (held || !archive || startupDeadline === undefined) {
      throw new Error("Hermes snapshot startup has not been released");
    }
    if (startupReady) return command("verify-release");
    const deadline = startupDeadline;
    const remaining = () => Math.max(0, deadline - Date.now());
    const verifyGeneration = () => command("verify-release", deadline);
    // Release only wakes startup. Its config/env preparation must finish before
    // migration or a host credential writer can freeze those same files. The
    // declared API is the same readiness boundary used before initial inference
    // activation, and works before the replacement is registered as well.
    const healthy = await waitUntilAsync(
      async () => {
        await verifyGeneration();
        if (remaining() === 0) return false;
        const observe = (probe: readonly string[]) =>
          executeOrdinarySandboxArgvCommand(sandboxName, probe, Math.min(5_000, remaining()), {
            honorCallerTimeout: true,
            gatewayName,
            ...(runtimeSelection ? { runtimeSelection } : {}),
            ...(restoreEnvironment ? { runtimeEnv: restoreEnvironment } : {}),
          });
        let response;
        try {
          response = await observe(probeCommand);
          // The API answers before the entrypoint finishes its auxiliaries. A
          // gateway restart in that window makes the entrypoint exit for good.
          if (response.status === 0 && remaining() > 0) {
            const completion = await observe(STARTUP_COMPLETION_COMMAND);
            if (completion.status !== 0) return false;
          }
        } catch {
          // This is a read-only readiness probe; transport failure is not health.
          return false;
        }
        await verifyGeneration();
        if (remaining() === 0 || response.status !== 0) return false;
        const body = response.stdout.trim();
        if (body === "ok") return true;
        try {
          const parsed: unknown = JSON.parse(body);
          return (
            typeof parsed === "object" &&
            parsed !== null &&
            "status" in parsed &&
            parsed.status === "ok"
          );
        } catch {
          return false;
        }
      },
      { deadlineMs: deadline, maxIntervalMs: 3_000 },
    );
    if (!healthy) {
      throw new Error(
        "Hermes restored startup did not become ready; retain the backup and target for recovery",
      );
    }
    startupReady = true;
  };
  return {
    begin: async (archiveSha256: string, selectedEnv?: NodeJS.ProcessEnv) => {
      if (archive || !/^[a-f0-9]{64}$/u.test(archiveSha256)) {
        throw new Error("Hermes snapshot maintenance archive authority is invalid");
      }
      archive = archiveSha256;
      restoreEnvironment = selectedEnv;
      await command("arm");
      const lifecycle = createSdkOpenShellSandboxStateLifecycle(
        selectedEnv ? { env: selectedEnv } : {},
      );
      const request = {
        sandboxName,
        sandboxIdentityFingerprint: fingerprint,
        target: { kind: "named" as const, gatewayName },
      };
      await assertCurrent();
      const stopped = await lifecycle.stopSandbox({ ...request, timeoutMs: 75_000 });
      if (stopped.kind !== "accepted") {
        throw new Error("Hermes snapshot stop failed; the startup hold and backup are retained");
      }
      // OpenShell Ready establishes transport, not native gateway/inference
      // readiness. Waiting for either native service here would deadlock.
      // Privileged provider discovery requires a running container; the SDK
      // checks immutable sandbox identity itself before starting the stopped one.
      const started = await lifecycle.startSandbox({ ...request, timeoutMs: 135_000 });
      if (started.kind !== "accepted") {
        throw new Error("Hermes snapshot start failed; the startup hold and backup are retained");
      }
      await command("wait");
      held = true;
    },
    assertCurrent: async () => {
      await assertHeld();
    },
    wrapRestoreCommand: (restoreCommand: string) => {
      if (!held || !archive) throw new Error("Hermes snapshot startup hold is not established");
      return [...maintenanceCommand, "restore", token, archive, restoreCommand];
    },
    publish: async (inputs: HermesSnapshotIntegrityInputs) => {
      await assertHeld();
      const { control, input } = await assertCurrent();
      if (!control.executeAsSandboxUser) {
        throw new Error("Hermes snapshot target cannot execute as the native state owner");
      }
      const owner = managedImageRuntimeIdentity("hermes");
      // Capability-free root cannot read or replace the owner's private files.
      // The restore action rechecks the held token before running the guard.
      const result = control.executeAsSandboxUser({
        ...input,
        sandboxUser: `${owner.uid}:${owner.gid}`,
        expectedResourceHandle: pinned.resourceHandle,
        sanitizeEnvironment: true,
        timeoutMs: 150_000,
        maxOutputBytes: 1024 * 1024,
        input: inputs.config,
        command: [
          ...maintenanceCommand,
          "restore",
          token,
          archive!,
          "exec /opt/hermes/.venv/bin/python -I /usr/local/lib/nemoclaw/hermes-runtime-config-guard.py" +
            " write-config --hermes-dir /sandbox/.hermes" +
            ` --expected-config-sha256 ${inputs.configSha256}` +
            ` --restore-snapshot-env-sha256 ${inputs.envSha256}`,
        ],
      });
      if (result.status !== 0 || result.signal || result.error) {
        // Guard input can contain configuration secrets; keep transport output private.
        throw new Error(
          "Hermes snapshot integrity publication failed; retain the snapshot and retry after checking runtime diagnostics",
        );
      }
      await command("publish");
      await assertHeld();
    },
    release: async () => {
      await assertHeld();
      startupDeadline = Date.now() + healthProbe.timeout_seconds * 1000;
      await command("release");
      held = false;
    },
    assertReleased,
  };
}
