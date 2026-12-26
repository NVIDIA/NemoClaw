// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSession } from "../../../state/onboard-session";
import type { SandboxEntry } from "../../../state/registry";
import { OnboardSnapshotRestoreIncompleteError } from "../../sandbox-create/identity-boundary";
import { handleSandboxState } from "./sandbox";
import { baseOptions, bindJournaledRecreate, createDeps } from "./sandbox-test-fixtures";

let temporaryHome: string;
beforeEach(() => {
  temporaryHome = fs.mkdtempSync(path.join(os.tmpdir(), "pending-restore-resume-"));
  vi.stubEnv("HOME", temporaryHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(temporaryHome, { recursive: true, force: true });
});

async function interruptedRestore(agent = "hermes") {
  const session = createSession({ sandboxName: "saved", agent });
  const journal = bindJournaledRecreate(session, "saved", agent);
  let entry: SandboxEntry = {
    name: "saved",
    agent,
    provider: "provider",
    model: "model",
    preferredInferenceApi: "openai-completions",
    gatewayName: "nemoclaw",
    gatewayPort: 8080,
    toolDisclosure: "progressive",
  };
  const createSandbox = vi.fn(async (...args: unknown[]): Promise<string> => {
    await journal.completeCreate(...args);
    const transaction = session.checkpoint!.sandboxRecreate!;
    entry = {
      ...entry,
      pendingRouteReservation: true,
      reservationSessionId: session.sessionId,
      lifecycleGeneration: transaction.targetGeneration,
      lifecycleLiveIdentityFingerprint: transaction.targetLiveIdentityFingerprint!,
      pendingCreateIdentity: {
        schemaVersion: 1,
        state: "verified-create",
        sandboxName: "saved",
        gatewayName: "nemoclaw",
        gatewayPort: 8080,
        route: "none",
        lifecycleGeneration: transaction.targetGeneration,
        sandboxIdentityFingerprint: transaction.targetLiveIdentityFingerprint!,
        restoreSnapshot: {
          backupPath: "/private/backups/saved/original",
          manifestSha256: "a".repeat(64),
        },
      },
    };
    throw new OnboardSnapshotRestoreIncompleteError("saved", new Error("copy interrupted"));
  });
  const { deps, calls } = createDeps(
    {
      getSandboxReuseState: () => "ready",
      getSandboxRecreateObservation: journal.observe,
      getSandboxRegistryEntry: () => entry,
      createSandbox,
      finalizeSandboxRouteReservation: (name, sessionId) => {
        expect(name).toBe("saved");
        expect(sessionId).toBe(session.sessionId);
        calls.finalizeRouteReservation();
        // Mirrors the registry's publication guard: a Ready container alone
        // does not authorize exposing an unfinished restore.
        return entry.pendingCreateIdentity === undefined;
      },
    },
    session,
  );
  const options = { ...baseOptions(deps, session), agent: { name: agent }, sandboxName: "saved" };
  await expect(
    handleSandboxState({ ...options, resume: true, recreateSandbox: () => true }),
  ).rejects.toBeInstanceOf(OnboardSnapshotRestoreIncompleteError);
  session.steps.sandbox.status = "failed";
  session.machine.state = "sandbox";
  session.checkpoint = { ...session.checkpoint!, machineState: "sandbox" };
  const transaction = structuredClone(session.checkpoint!.sandboxRecreate!);
  const pending = structuredClone(entry.pendingCreateIdentity!);
  expect(calls.finalizeRouteReservation).not.toHaveBeenCalled();
  createSandbox.mockClear();
  createSandbox.mockImplementation(async (...args: unknown[]) => {
    expect(args.at(-2)).toMatchObject({
      recreate: true,
      recreateTransaction: {
        id: transaction.id,
        targetGeneration: transaction.targetGeneration,
        targetIntentFingerprint: transaction.targetIntentFingerprint,
      },
    });
    expect(entry.pendingCreateIdentity).toEqual(pending);
    expect(session.checkpoint!.sandboxRecreate).toEqual(transaction);
    expect(calls.finalizeRouteReservation).not.toHaveBeenCalled();
    delete entry.pendingCreateIdentity;
    return "saved";
  });
  return { options, deps, calls, session, entry, transaction, pending, createSandbox };
}

it.each(["hermes", "openclaw"])(
  "plain %s resume finalizes the exact pending restore before publishing a Ready target",
  async (agent) => {
    const fixture = await interruptedRestore(agent);
    await handleSandboxState({ ...fixture.options, resume: true });
    expect(fixture.createSandbox).toHaveBeenCalledOnce();
    expect(fixture.calls.skipped).not.toHaveBeenCalled();
    expect(fixture.calls.finalizeRouteReservation).toHaveBeenCalledOnce();
    expect(fixture.session.checkpoint!.sandboxRecreate).toBeNull();
  },
);

it("does not trust a completed step while snapshot finalization is still pending", async () => {
  const fixture = await interruptedRestore();
  fixture.session.steps.sandbox.status = "complete";
  fixture.session.machine.state = "agent_setup";
  fixture.session.checkpoint = { ...fixture.session.checkpoint!, machineState: "agent_setup" };
  await handleSandboxState({ ...fixture.options, resume: true });
  expect(fixture.createSandbox).toHaveBeenCalledOnce();
  expect(fixture.calls.skipped).not.toHaveBeenCalled();
  expect(fixture.calls.finalizeRouteReservation).toHaveBeenCalledOnce();
});

it("retains the original target and snapshot when restore continuation fails again", async () => {
  const fixture = await interruptedRestore();
  const failure = new OnboardSnapshotRestoreIncompleteError("saved", new Error("copy failed"));
  fixture.createSandbox.mockRejectedValue(failure);
  await expect(handleSandboxState({ ...fixture.options, resume: true })).rejects.toBe(failure);
  expect(fixture.createSandbox).toHaveBeenCalledOnce();
  expect(fixture.calls.finalizeRouteReservation).not.toHaveBeenCalled();
  expect(fixture.entry.pendingCreateIdentity).toEqual(fixture.pending);
  expect(fixture.session.checkpoint!.sandboxRecreate).toEqual(fixture.transaction);
});

type RestoreFixture = Awaited<ReturnType<typeof interruptedRestore>>;
const changedRestoreInputs: Array<{
  name: string;
  change(fixture: RestoreFixture): void;
}> = [
  {
    name: "model",
    change: (fixture) => {
      fixture.options.model = "other-model";
    },
  },
  {
    name: "resource intent",
    change: (fixture) => {
      const resolve = fixture.deps.resolveSandboxCreateIntent;
      fixture.deps.resolveSandboxCreateIntent = async (
        input: Parameters<typeof fixture.options.deps.resolveSandboxCreateIntent>[0],
      ) => ({
        ...(await resolve(input)),
        resourceCreateArgs: ["--cpu", "2"],
      });
    },
  },
  {
    name: "reservation owner",
    change: (fixture) => {
      fixture.entry.reservationSessionId = "another-session";
    },
  },
  {
    name: "live target",
    change: (fixture) => {
      fixture.deps.getSandboxRecreateObservation = () => ({
        state: "ready",
        liveIdentityFingerprint: "b".repeat(64),
      });
    },
  },
];

it.each(changedRestoreInputs)(
  "refuses changed $name before continuing the pending restore",
  async ({ change }) => {
    const fixture = await interruptedRestore();
    change(fixture);
    const options = { ...fixture.options, resume: true };
    await expect(handleSandboxState(options)).rejects.toThrow();
    expect(fixture.createSandbox).not.toHaveBeenCalled();
    expect(fixture.calls.finalizeRouteReservation).not.toHaveBeenCalled();
    expect(fixture.entry.pendingCreateIdentity).toEqual(fixture.pending);
    expect(fixture.session.checkpoint!.sandboxRecreate).toEqual(fixture.transaction);
  },
);
