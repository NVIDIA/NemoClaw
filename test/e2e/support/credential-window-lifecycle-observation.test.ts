// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import {
  observeCredentialWindowRebuild,
  projectLifecycleEvent,
  projectLifecycleSandbox,
  type LifecycleReadClient,
} from "../fixtures/credential-window-lifecycle-observation.ts";

const NAME = "e2e-cred-window";
const ID = "55424d39-2b4c-4c02-8d1f-60e795adb067";
const INSTANCE = "a3b423d4-13b5-49aa-8877-875fed388f74";
const SECRET = "synthetic-fixture-credential-never-retain";
const sandbox = (phase = 2) => ({
  metadata: { id: ID, name: NAME, resourceVersion: 23n, labels: { secret: SECRET } },
  spec: { environment: { KEY: SECRET }, providers: [SECRET] },
  status: {
    phase,
    agentPod: "a".repeat(64),
    mainProcessInstanceId: INSTANCE,
    exitCode: 0,
    conditions: [
      {
        type: "Ready",
        status: "False",
        reason: "ContainerExited",
        message: SECRET,
        lastTransitionTime: "2026-12-19T00:00:00.000Z",
      },
    ],
  },
});
const options = () => ({
  sandboxName: NAME,
  env: { OPENSHELL_GATEWAY: "nemoclaw" },
  signal: new AbortController().signal,
  artifacts: { writeJson: vi.fn().mockResolvedValue("receipt") },
});

describe("credential-window rebuild lifecycle observation", () => {
  it("retains the public phase, main-process result and exact generation without credentials", () => {
    const result = projectLifecycleSandbox(sandbox(3), NAME);
    expect(result).toMatchObject({
      phase: "Error",
      resourceVersion: "23",
      backendInstanceId: "a".repeat(64),
      mainProcessInstanceId: INSTANCE,
      exitCode: 0,
    });
    expect(result?.conditions).toEqual([
      {
        type: "Ready",
        status: "False",
        reason: "ContainerExited",
        reasonOmitted: false,
        messageOmitted: true,
        lastTransitionTime: "2026-12-19T00:00:00.000Z",
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(projectLifecycleSandbox(sandbox(), "other")).toBeNull();
    expect(
      projectLifecycleSandbox({ ...sandbox(), metadata: { id: SECRET, name: NAME } }, NAME),
    ).toBeNull();
  });

  it("selects structured phase and session events while excluding arbitrary log and error fields", () => {
    const event = {
      payload: {
        case: "log",
        value: {
          sandboxId: ID,
          timestampMs: 1797638396732n,
          message: "supervisor session: accepted",
          fields: {
            session_id: INSTANCE,
            instance_id: INSTANCE,
            error: SECRET,
            command: SECRET,
            old_phase: "Starting",
            new_phase: "Error",
          },
        },
      },
    };
    expect(projectLifecycleEvent(event, NAME, ID)).toMatchObject({
      event: "supervisor session: accepted",
      sessionId: INSTANCE,
      instanceId: INSTANCE,
      oldPhase: "Starting",
      newPhase: "Error",
    });
    expect(JSON.stringify(projectLifecycleEvent(event, NAME, ID))).not.toContain(SECRET);
    expect(projectLifecycleEvent(event, NAME, INSTANCE)).toBeNull();
    expect(
      projectLifecycleEvent(
        { payload: { case: "log", value: { ...event.payload.value, message: SECRET } } },
        NAME,
        ID,
      ),
    ).toBeNull();
  });

  it("records the lifecycle sequence on the owned stream and aborts it after the unchanged operation", async () => {
    const config = options();
    let delivered!: () => void;
    const sequenceDelivered = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    let streamAborted = false;
    const watch = vi.fn((_request, { signal }: { signal: AbortSignal }) =>
      (async function* () {
        yield { payload: { case: "sandbox", value: sandbox(6) } };
        yield { payload: { case: "sandbox", value: sandbox(7) } };
        yield { payload: { case: "sandbox", value: sandbox(8) } };
        yield { payload: { case: "sandbox", value: sandbox(3) } };
        delivered();
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              streamAborted = true;
              resolve();
            },
            { once: true },
          ),
        );
      })(),
    );
    const client: LifecycleReadClient = {
      raw: { getSandbox: vi.fn().mockResolvedValue({ sandbox: sandbox() }), watchSandbox: watch },
    };
    const result = { exitCode: 1, timedOut: false };
    const operation = vi.fn(async () => {
      await sequenceDelivered;
      return result;
    });
    await expect(
      observeCredentialWindowRebuild(config, operation, { connect: async () => client }),
    ).resolves.toBe(result);
    expect(operation).toHaveBeenCalledOnce();
    expect(streamAborted).toBe(true);
    expect(watch).toHaveBeenCalledOnce();
    expect(watch.mock.calls[0]?.[0]).toMatchObject({
      id: ID,
      followStatus: true,
      followLogs: true,
      followEvents: true,
      stopOnTerminal: false,
      logTailLines: 200,
    });
    const receipt = config.artifacts.writeJson.mock.calls[0]?.[1];
    expect(receipt.records.map((record: { phase: string }) => record.phase)).toEqual([
      "Ready",
      "Stopping",
      "Stopped",
      "Starting",
      "Error",
    ]);
    expect(receipt.outcome).toBe("stopped");
  });

  it("never gates the rebuild on connection setup and does not retain an unavailable reader error", async () => {
    const config = options();
    const operation = vi.fn().mockResolvedValue("unchanged-result");
    await expect(
      observeCredentialWindowRebuild(config, operation, {
        connect: async () => {
          throw new Error(SECRET);
        },
      }),
    ).resolves.toBe("unchanged-result");
    expect(operation).toHaveBeenCalledOnce();
    expect(JSON.stringify(config.artifacts.writeJson.mock.calls)).not.toContain(SECRET);
    const hanging = new Promise<LifecycleReadClient>(() => {});
    await expect(
      observeCredentialWindowRebuild(options(), operation, { connect: () => hanging }),
    ).resolves.toBe("unchanged-result");
  });

  it("aborts an outstanding read and preserves the exact operation exception even if receipt writing fails", async () => {
    const config = options();
    config.artifacts.writeJson.mockRejectedValue(new Error("artifact failure"));
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let signal: AbortSignal | undefined;
    const client: LifecycleReadClient = {
      raw: {
        getSandbox: (_request, value) => {
          signal = value.signal;
          entered();
          return new Promise(() => {});
        },
        watchSandbox: vi.fn(),
      },
    };
    const failure = new Error("original rebuild failure");
    await expect(
      observeCredentialWindowRebuild(
        config,
        async () => {
          await reading;
          throw failure;
        },
        { connect: async () => client },
      ),
    ).rejects.toBe(failure);
    expect(signal?.aborted).toBe(true);
    expect(client.raw.watchSandbox).not.toHaveBeenCalled();
  });

  it("stops the observer at its record limit without cancelling or retrying the rebuild", async () => {
    const config = options();
    let completed!: () => void;
    const observerComplete = new Promise<void>((resolve) => {
      completed = resolve;
    });
    const client: LifecycleReadClient = {
      raw: {
        getSandbox: async () => ({ sandbox: sandbox() }),
        watchSandbox: (_request, { signal }) => {
          signal.addEventListener("abort", completed, { once: true });
          return {
            [Symbol.asyncIterator]: () => ({
              next: async () => ({
                done: false,
                value: { payload: { case: "sandbox", value: sandbox() } },
              }),
            }),
          };
        },
      },
    };
    const operation = vi.fn(async () => {
      await observerComplete;
      return 17;
    });
    await expect(
      observeCredentialWindowRebuild(config, operation, { connect: async () => client }),
    ).resolves.toBe(17);
    const receipt = config.artifacts.writeJson.mock.calls[0]?.[1];
    expect(receipt.outcome).toBe("capture-limit");
    expect(receipt.records).toHaveLength(512);
    expect(receipt.retainedBytes).toBeLessThanOrEqual(524_288);
    expect(operation).toHaveBeenCalledOnce();
    expect(config.signal.aborted).toBe(false);
  });
});
