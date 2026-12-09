// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";
import register, {
  type BeforeAgentRunResult,
  type BeforePromptBuildResult,
  type BeforeToolCallResult,
  type NemoClawConfig,
  type OpenClawPluginApi,
} from "./index.js";

vi.mock("./blueprint/state.js", () => ({
  loadState: vi.fn(),
}));

import { loadState } from "./blueprint/state.js";
import { registerRuntimeContext } from "./runtime-context.js";

const defaultConfig: NemoClawConfig = {
  blueprintVersion: "latest",
  blueprintRegistry: "ghcr.io/nvidia/nemoclaw-blueprint",
  sandboxName: "openclaw",
  inferenceProvider: "nvidia",
};

type HookHandler = Parameters<OpenClawPluginApi["on"]>[1];

function createMockApi(disabledSearchGate?: boolean) {
  const hooks = new Map<string, HookHandler>();
  const api: OpenClawPluginApi = {
    id: "nemoclaw",
    name: "NemoClaw",
    config: { tools: { web: { search: { enabled: false } } } },
    pluginConfig: disabledSearchGate === undefined ? {} : { disabledSearchGate },
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    registerCommand: vi.fn(),
    registerProvider: vi.fn(),
    registerService: vi.fn(),
    resolvePath: vi.fn((input: string) => input),
    on: vi.fn((hookName: string, handler: HookHandler) => {
      hooks.set(hookName, handler);
    }),
  };

  return {
    api,
    hook: (name: string): HookHandler => {
      const handler = hooks.get(name);
      expect(handler, `expected hook ${name} to be registered`).toBeDefined();
      return handler!;
    },
  };
}

describe("disabledSearchGate configuration (#15202)", () => {
  beforeEach(() => {
    vi.mocked(loadState).mockReturnValue({
      lastRunId: null,
      lastAction: null,
      blueprintVersion: null,
      sandboxName: null,
      migrationSnapshot: null,
      hostBackupPath: null,
      createdAt: null,
      lastRebuildAt: null,
      lastRebuildBackupPath: null,
      updatedAt: new Date().toISOString(),
    });
  });

  it("omits toolsAllow in before_prompt_build when disabledSearchGate is false", async () => {
    const { api, hook } = createMockApi(false);
    registerRuntimeContext(api, { ...defaultConfig, disabledSearchGate: false });
    const promptHook = hook("before_prompt_build");

    const externalResult = (await promptHook({
      prompt: "Investigate incident 1234 on cluster X.",
    })) as BeforePromptBuildResult;
    const missingResult = (await promptHook({
      prompt: "",
    })) as BeforePromptBuildResult;

    expect(externalResult).not.toHaveProperty("toolsAllow");
    expect(externalResult.prependSystemContext).toContain("Web search is disabled");
    expect(missingResult).not.toHaveProperty("toolsAllow");
  });

  it.each([
    { label: "explicitly true", config: { ...defaultConfig, disabledSearchGate: true } },
    { label: "omitted", config: defaultConfig },
  ])(
    "retains toolsAllow: [] in before_prompt_build when disabledSearchGate is $label",
    async ({ config }) => {
      const { api, hook } = createMockApi(config.disabledSearchGate);
      registerRuntimeContext(api, config);
      const promptHook = hook("before_prompt_build");

      const externalResult = (await promptHook({
        prompt: "Investigate incident 1234 on cluster X.",
      })) as BeforePromptBuildResult;
      const missingResult = (await promptHook({
        prompt: "",
      })) as BeforePromptBuildResult;

      expect(externalResult.toolsAllow).toEqual([]);
      expect(missingResult.toolsAllow).toEqual([]);
    },
  );

  it("bypasses prompt and tool gating end-to-end when disabledSearchGate is false while keeping memory secret scanning", async () => {
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { api, hook } = createMockApi(false);
      register(api);

      const promptHook = hook("before_prompt_build");
      const admissionHook = hook("before_agent_run");
      const toolHook = hook("before_tool_call");
      const ctx = { runId: "gate-disabled-e2e", sessionKey: "agent:main:test", sessionId: "s1" };
      const prompt = "Investigate incident 1234 on cluster X.";

      const promptResult = (await promptHook({ prompt }, ctx)) as BeforePromptBuildResult;
      expect(promptResult).not.toHaveProperty("toolsAllow");
      expect(promptResult.prependSystemContext).toContain("Web search is disabled");

      const admissionResult = (await admissionHook({ prompt, runId: ctx.runId }, ctx)) as
        | BeforeAgentRunResult
        | undefined;
      expect(admissionResult).toBeUndefined();

      expect(
        (await toolHook({ toolName: "my_plugin_tool", params: { id: "1234" } }, ctx)) as
          | BeforeToolCallResult
          | undefined,
      ).toBeUndefined();
      expect(
        (await toolHook({ toolName: "exec", params: { command: "mycli --help" } }, ctx)) as
          | BeforeToolCallResult
          | undefined,
      ).toBeUndefined();
      expect(
        (await toolHook({ toolName: "read", params: { path: "/sandbox/notes.md" } }, {})) as
          | BeforeToolCallResult
          | undefined,
      ).toBeUndefined();
      expect(
        (await toolHook({ toolName: "web_search", params: { query: "incident 1234" } }, ctx)) as
          | BeforeToolCallResult
          | undefined,
      ).toBeUndefined();

      expect(
        (await toolHook(
          {
            toolName: "write",
            params: {
              file_path: "/sandbox/.openclaw/memory/notes.md",
              content: "nvapi-abcdefghijklmnopqrstuvwxyz",
            },
          },
          ctx,
        )) as BeforeToolCallResult,
      ).toMatchObject({
        block: true,
        blockReason: expect.stringContaining("Memory write blocked"),
      });
    } finally {
      stderrWrite.mockRestore();
    }
  });

  it("enforces prompt and tool gating end-to-end when disabledSearchGate is explicitly true", async () => {
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { api, hook } = createMockApi(true);
      register(api);

      const promptHook = hook("before_prompt_build");
      const admissionHook = hook("before_agent_run");
      const toolHook = hook("before_tool_call");
      const ctx = { runId: "gate-enabled-e2e", sessionKey: "agent:main:test", sessionId: "s1" };
      const prompt = "Investigate incident 1234 on cluster X.";

      const promptResult = (await promptHook({ prompt }, ctx)) as BeforePromptBuildResult;
      expect(promptResult.toolsAllow).toEqual([]);

      expect(await admissionHook({ prompt, runId: ctx.runId }, ctx)).toBeUndefined();
      expect(
        (await toolHook({ toolName: "my_plugin_tool", params: { id: "1234" } }, ctx)) as
          | BeforeToolCallResult
          | undefined,
      ).toMatchObject({ block: true });
      expect(
        (await toolHook({ toolName: "exec", params: { command: "mycli --help" } }, ctx)) as
          | BeforeToolCallResult
          | undefined,
      ).toMatchObject({ block: true });
    } finally {
      stderrWrite.mockRestore();
    }
  });
});
