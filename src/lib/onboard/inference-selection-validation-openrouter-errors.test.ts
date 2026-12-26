// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";

import { createInferenceSelectionValidationHelpers } from "./inference-selection-validation";

const originalExitCode = process.exitCode;
const credentialGuidance =
  "Verify or rotate the selected OpenRouter API key, then rerun the original onboarding command.";
const modelGuidance =
  "Verify `NEMOCLAW_MODEL` against the models available to your OpenRouter account, then rerun the original onboarding command.";
const endpointGuidance =
  "Verify the OpenRouter endpoint configuration, then rerun the original onboarding command.";
const unknownGuidance =
  "Check the OpenRouter provider configuration and account status before rerunning the original onboarding command.";

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
});

function createHarness(
  failures: Record<string, unknown>[],
  options: {
    interactive?: boolean;
    provider?: string;
    apiKey?: string;
    model?: string;
    credentialEnv?: string;
    message?: string;
  } = {},
) {
  const probe = vi.fn(() => ({ ok: false, failures, message: options.message }));
  const prompt = vi.fn(async () => "selection" as const);
  const teardown = vi.fn(() => true);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const helpers = createInferenceSelectionValidationHelpers({
    isNonInteractive: () => !options.interactive,
    agentProductName: () => "NemoClaw",
    getCredential: () => options.apiKey ?? "sk-or-test-key",
    probeOpenAiLikeEndpoint: probe,
    promptValidationRecovery: prompt,
    teardownOrphanManagedGatewayOnAbort: teardown,
  });
  return {
    probe,
    prompt,
    teardown,
    output: () => error.mock.calls.map((args) => args.join(" ")).join("\n"),
    validate: () =>
      helpers.validateOpenAiLikeSelection(
        "OpenRouter",
        "https://openrouter.ai/api/v1",
        options.model ?? "fixture/unavailable-model",
        options.credentialEnv ?? "OPENROUTER_API_KEY",
        undefined,
        undefined,
        { provider: options.provider ?? "openrouter-api", skipResponsesProbe: true },
      ),
  };
}

async function expectNonInteractiveRejection(harness: ReturnType<typeof createHarness>) {
  await expect(harness.validate()).rejects.toMatchObject({
    name: "OnboardDeferredExitError",
    code: 1,
    preserveIncompleteSession: true,
  });
  expect(process.exitCode).toBe(1);
  expect(harness.probe).toHaveBeenCalledOnce();
  expect(harness.prompt).not.toHaveBeenCalled();
  expect(harness.teardown).toHaveBeenCalledOnce();
  expect(harness.output()).toContain(
    "Validation details were omitted to avoid exposing credentials.",
  );
}

describe("OpenRouter noninteractive validation guidance", () => {
  it.each([
    { status: 400, message: "Unknown model fixture/unavailable-model" },
    { status: 404, message: "Model fixture/unavailable-model not found" },
    { status: 400, message: "Malformed request" },
    { status: 400, message: "" },
  ])("guides model or request repair after HTTP $status: $message", async ({ status, message }) => {
    const harness = createHarness([
      { name: "Chat Completions API", httpStatus: status, curlStatus: 0, message },
    ]);
    await expectNonInteractiveRejection(harness);
    expect(harness.output()).toContain(
      `Validation probe summary: Chat Completions API: HTTP ${status}.`,
    );
    expect(harness.output()).toContain(
      "OpenRouter rejected the configured model or Chat Completions request.",
    );
    expect(harness.output()).toContain(modelGuidance);
    expect(harness.output()).not.toContain(credentialGuidance);
    expect(harness.output()).not.toMatch(/unknown model|model .*not found|model does not exist/i);
  });

  it.each([
    { status: 400, message: "Invalid API key" },
    { status: 401, message: "" },
    { status: 403, message: "" },
  ])("guides credential repair after HTTP $status", async ({ status, message }) => {
    const harness = createHarness([
      { name: "Chat Completions API", httpStatus: status, curlStatus: 0, message },
    ]);
    await expectNonInteractiveRejection(harness);
    expect(harness.output()).toContain(credentialGuidance);
    expect(harness.output()).not.toContain(modelGuidance);
  });

  it("keeps credential recovery precedence when another probe rejects the model", async () => {
    const harness = createHarness([
      { name: "Chat Completions API", httpStatus: 400, message: "Unknown model" },
      { name: "Responses API", httpStatus: 401 },
    ]);
    await expectNonInteractiveRejection(harness);
    expect(harness.output()).toContain(credentialGuidance);
    expect(harness.output()).not.toContain(modelGuidance);
  });

  it("does not diagnose a generic HTTP 404 as an unavailable model", async () => {
    const harness = createHarness([
      { name: "Chat Completions API", httpStatus: 404, message: "Not found" },
    ]);
    await expectNonInteractiveRejection(harness);
    expect(harness.output()).toContain(endpointGuidance);
    expect(harness.output()).not.toContain(modelGuidance);
    expect(harness.output()).not.toContain(credentialGuidance);
  });

  it.each([
    { scenario: "unclassified probe", failures: [{ name: "Chat Completions API" }], message: "" },
    { scenario: "missing probe details", failures: [], message: "HTTP 400: Unknown model" },
  ])("keeps guidance generic for $scenario", async ({ failures, message }) => {
    const harness = createHarness(failures, { message });
    await expectNonInteractiveRejection(harness);
    expect(harness.output()).toContain(unknownGuidance);
    expect(harness.output()).not.toContain(modelGuidance);
    expect(harness.output()).not.toContain(credentialGuidance);
  });

  it.each([
    { kind: "model", message: "Unknown model", guidance: modelGuidance },
    { kind: "credential", message: "Invalid API key", guidance: credentialGuidance },
  ])("omits secrets and terminal controls from $kind guidance", async ({ message, guidance }) => {
    const apiKey = `sk-or-v1-${"x".repeat(32)}`;
    const opaqueSecret = "opaque-credential-fixture";
    const control = "\u001b[31mprovider-control\rforged-output";
    const harness = createHarness(
      [
        {
          name: "Chat Completions API",
          httpStatus: 400,
          message: `${message} ${apiKey} ${opaqueSecret} ${control}`,
          body: `provider response body ${apiKey} ${opaqueSecret} ${control}`,
          stderr: `provider stderr ${apiKey} ${control}`,
        },
      ],
      {
        apiKey,
        model: `${apiKey}/${control}`,
        credentialEnv: `${opaqueSecret}${control}`,
        message: `aggregate provider response ${apiKey} ${opaqueSecret} ${control}`,
      },
    );
    await expectNonInteractiveRejection(harness);
    expect(harness.output()).toContain(guidance);
    expect(harness.output()).not.toContain(apiKey);
    expect(harness.output()).not.toContain(opaqueSecret);
    expect(harness.output()).not.toContain("provider response");
    expect(harness.output()).not.toContain("provider stderr");
    expect(harness.output()).not.toContain("provider-control");
    expect(harness.output()).not.toContain("forged-output");
    expect(harness.output()).not.toContain("\u001b");
    expect(harness.output()).not.toContain("\r");
  });

  it("retains transport guidance without suggesting a model or credential change", async () => {
    const harness = createHarness([
      { name: "Chat Completions API", httpStatus: 503, message: "Upstream unavailable" },
    ]);
    await expectNonInteractiveRejection(harness);
    expect(harness.output()).toContain(
      "The provider endpoint is reachable but currently failing upstream.",
    );
    expect(harness.output()).not.toContain(modelGuidance);
    expect(harness.output()).not.toContain(credentialGuidance);
    expect(harness.output()).not.toContain(endpointGuidance);
    expect(harness.output()).not.toContain(unknownGuidance);
  });

  it("keeps interactive recovery unchanged", async () => {
    const harness = createHarness([{ name: "Chat Completions API", httpStatus: 400 }], {
      interactive: true,
    });
    await expect(harness.validate()).resolves.toEqual({ ok: false, retry: "selection" });
    expect(harness.prompt).toHaveBeenCalledWith(
      "OpenRouter",
      { kind: "unknown", retry: "selection" },
      "OPENROUTER_API_KEY",
      null,
      undefined,
    );
    expect(harness.teardown).not.toHaveBeenCalled();
    expect(harness.output()).not.toContain(modelGuidance);
  });

  it("does not infer OpenRouter provider identity from the display label", async () => {
    const harness = createHarness([{ name: "Chat Completions API", httpStatus: 400 }], {
      provider: "openai-api",
    });
    await expectNonInteractiveRejection(harness);
    expect(harness.output()).not.toContain(modelGuidance);
  });
});
