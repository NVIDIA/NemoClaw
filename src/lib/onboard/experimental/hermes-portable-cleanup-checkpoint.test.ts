// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runHermesPortableOnboardingTransaction } from "./hermes-portable-onboarding";
import {
  createHermesPortableTestInput,
  createHermesPortableTransactionFixture,
  HERMES_PORTABLE_TEST_POLICY,
  HERMES_PORTABLE_TEST_LIVE_IDENTITY,
} from "../../../../test/helpers/hermes-portable-onboarding-fixture";

it("consumes the original route snapshot after verified cleanup metadata is recorded", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-checkpoint-registry-"));
  vi.stubEnv("HOME", home);
  vi.resetModules();
  try {
    const registry = await import("../../state/registry");
    const policyPath = path.join(home, "create.yaml");
    fs.writeFileSync(policyPath, HERMES_PORTABLE_TEST_POLICY, { mode: 0o600 });
    const current = createHermesPortableTestInput(home, policyPath);
    const authority = {
      sandboxName: current.sandboxName,
      gatewayName: current.gatewayName,
      ...current.inferenceRouteReservation,
    };
    registry.reserveSandboxInferenceRoute(current.sandboxName, {
      ...authority.selection,
      gatewayName: current.gatewayName,
      reservationSessionId: authority.sessionId,
    });
    const original = registry.qualifyPendingSandboxCreateReservation(
      authority,
      registry.getSandbox(current.sandboxName),
    );
    const checkpoint = {
      schemaVersion: 1 as const,
      state: "verified-create" as const,
      sandboxName: current.sandboxName,
      gatewayName: current.gatewayName,
      gatewayPort: (await import("../../state/gateway-registry")).registryEntryGatewayPort({
        name: current.sandboxName,
        gatewayName: current.gatewayName,
      }),
      lifecycleGeneration: current.lifecycleGeneration,
      sandboxIdentityFingerprint: HERMES_PORTABLE_TEST_LIVE_IDENTITY,
      route: "none" as const,
      cleanupAuthority: { openshellDriver: "docker", agent: "hermes", hostMounts: [] },
    };
    const fixture = createHermesPortableTransactionFixture(current, {
      readRegistry: () => registry.getSandbox(current.sandboxName),
      createSandbox: async () => {
        registry.recordPendingSandboxCreateIdentity(original, checkpoint);
        return { ready: true };
      },
      revalidatePendingCreateRegistry: () =>
        registry.requireCurrentPendingSandboxCreateIdentity(original, checkpoint),
      registerSandbox: async (_result, _receipt, _fingerprint, revalidate, admitted) => {
        expect(admitted).toEqual(original);
        expect(admitted.entry).not.toHaveProperty("agent");
        expect(
          registry.isCurrentSandboxInferenceRouteReservation(
            admitted,
            registry.getSandbox(current.sandboxName),
          ),
        ).toBe(true);
        await revalidate();
        return registry.registerSandbox(
          {
            name: current.sandboxName,
            ...authority.selection,
            ...checkpoint.cleanupAuthority,
            gatewayName: current.gatewayName,
            gatewayPort: checkpoint.gatewayPort,
            lifecycleGeneration: current.lifecycleGeneration,
            lifecycleLiveIdentityFingerprint: HERMES_PORTABLE_TEST_LIVE_IDENTITY,
            openshellVersion: current.openshellExecutableAuthority.version,
          },
          admitted,
          {
            pending: true,
            reservationSessionId: authority.sessionId,
            verifiedCreate: { reservation: original, checkpoint },
          },
        );
      },
    });
    await expect(
      runHermesPortableOnboardingTransaction(current, fixture.value),
    ).resolves.toBeDefined();
    expect(registry.getSandbox(current.sandboxName)).toMatchObject({
      agent: "hermes",
      openshellDriver: "docker",
    });
    expect(registry.getSandbox(current.sandboxName)?.pendingCreateIdentity).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
