// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import type { SandboxClient } from "../fixtures/clients/sandbox.ts";
import type { FakeOpenAiCompatibleRequest } from "../fixtures/fake-openai-compatible.ts";
import { evidenceDigest } from "../lib/fake-openai-evidence.mts";
import { runManagedActivationAgentTurn } from "../live/managed-image-activation-e2e-helpers.ts";
import { expectHermesEndpointTurn } from "../live/hermes-inference-switch-helpers.ts";

const authenticated = {
  auth: "ok",
  authorizationSent: true,
  bodyBytes: 100,
  method: "POST",
  model: "selected-model",
  path: "/v1/chat/completions",
} satisfies FakeOpenAiCompatibleRequest;

function promptId(script: string): string | undefined {
  return script.match(/hermes-turn-([a-f0-9]{32})/u)?.[1];
}

function evidenceFixture(
  newRequests: FakeOpenAiCompatibleRequest[],
  responseModel = "selected-model",
) {
  const arrivals: (FakeOpenAiCompatibleRequest | undefined)[] = [undefined];
  const execShell = vi.fn(async (_name: string, script: string) => {
    // An older POST finishes while Hermes is answering this turn.
    arrivals[0] = authenticated;
    const digest = evidenceDigest(promptId(script));
    arrivals.push(...newRequests.map((row) => ({ hermesTurnDigest: digest, ...row })));
    return {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        model: responseModel,
        choices: [{ message: { content: "PONG" } }],
      }),
    };
  });
  const onEvidence = vi.fn();
  return {
    arrivals,
    execShell,
    onEvidence,
    options: {
      sandboxName: "native-local-turn",
      sandbox: { execShell } as unknown as SandboxClient,
      endpoint: {
        requests: () => arrivals.filter((row) => row !== undefined),
        postArrivals: () => arrivals,
      },
      model: "selected-model",
      artifactName: "native-local-turn",
      redactionValues: [],
      onEvidence,
    },
  };
}

async function probeAfterRecordedTimeout(retryRequests: FakeOpenAiCompatibleRequest[]) {
  const fixture = evidenceFixture(retryRequests);
  fixture.execShell.mockImplementationOnce(async (_name, script) => {
    fixture.arrivals.push({
      ...authenticated,
      hermesTurnDigest: evidenceDigest(promptId(script)),
    });
    return { exitCode: 28, stderr: "timed out", stdout: "" };
  });
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    vi.setTimerTickMode("nextTimerAsync");
    await expectHermesEndpointTurn(fixture.options);
    return fixture.execShell.mock.calls.map(([, script]) => promptId(script));
  } finally {
    vi.useRealTimers();
  }
}

describe("Hermes native local live evidence", () => {
  it("rejects a retry that returns PONG with only the timed-out attempt's receipt", async () => {
    await expect(probeAfterRecordedTimeout([])).rejects.toThrow("native-local-turn");
  });

  it("accepts a retry with an authenticated receipt for its own prompt", async () => {
    const [first, second] = await probeAfterRecordedTimeout([authenticated]);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
  });

  it("requires a new authenticated upstream request and matching Hermes response", async () => {
    const fixture = evidenceFixture([authenticated]);
    await expect(expectHermesEndpointTurn(fixture.options)).resolves.toBeUndefined();
    expect(fixture.execShell).toHaveBeenCalledOnce();
    expect(fixture.onEvidence).toHaveBeenCalled();
  });

  it.each([
    { name: "an older POST completing during the probe", requests: [] },
    {
      name: "a concurrent POST for a different turn",
      requests: [{ ...authenticated, hermesTurnDigest: evidenceDigest("another-turn") }],
    },
    { name: "unauthenticated request", requests: [{ ...authenticated, auth: "missing" }] },
    { name: "wrong upstream model", requests: [{ ...authenticated, model: "previous-model" }] },
    { name: "inventory only", requests: [{ ...authenticated, method: "GET", path: "/v1/models" }] },
  ])("rejects $name despite a successful Hermes response", async ({ requests }) => {
    const fixture = evidenceFixture(requests);
    await expect(expectHermesEndpointTurn(fixture.options)).rejects.toThrow();
    expect(fixture.execShell).toHaveBeenCalledOnce();
  });

  it("rejects a stale Hermes response even when the selected upstream receives a request", async () => {
    const fixture = evidenceFixture([authenticated], "previous-model");
    await expect(expectHermesEndpointTurn(fixture.options)).rejects.toThrow();
    expect(fixture.execShell).toHaveBeenCalledOnce();
  });
});

describe("Hermes managed image request evidence", () => {
  it.each([
    {
      name: "new authenticated completion",
      newRequests: [{ ...authenticated, model: "nemoclaw-managed-activation-model" }],
      accepted: true,
    },
    { name: "stale completion", newRequests: [], accepted: false },
    { name: "wrong model", newRequests: [authenticated], accepted: false },
    {
      name: "unauthenticated completion",
      newRequests: [
        { ...authenticated, model: "nemoclaw-managed-activation-model", auth: "missing" },
      ],
      accepted: false,
    },
    {
      name: "inventory only",
      newRequests: [
        {
          ...authenticated,
          model: "nemoclaw-managed-activation-model",
          method: "GET",
          path: "/v1/models",
        },
      ],
      accepted: false,
    },
  ])("classifies $name", async ({ newRequests, accepted }) => {
    const requests: FakeOpenAiCompatibleRequest[] = [
      { ...authenticated, model: "nemoclaw-managed-activation-model" },
    ];
    const exec = vi.fn(async () => {
      requests.push(...newRequests);
      return { exitCode: 0, stdout: "PONG", stderr: "", timedOut: false };
    });
    const outcome = await runManagedActivationAgentTurn(
      { exec } as unknown as SandboxClient,
      "hermes",
      "ext-img-hermes",
      "after",
      {},
      () => requests,
    ).then(
      () => true,
      () => false,
    );
    expect(outcome).toBe(accepted);
    expect(exec).toHaveBeenCalledOnce();
  });
});
