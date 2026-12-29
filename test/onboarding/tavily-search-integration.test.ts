// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import { createWebSearchFlowHelpers } from "../../src/lib/onboard/web-search-flow";
import { TAVILY_TEST_KEY, startTavilyBackend } from "../e2e/fixtures/tavily-backend";

describe("Tavily Search with a local backend", () => {
  it.each([
    [TAVILY_TEST_KEY, { fetchEnabled: true, provider: "tavily" }, true],
    ["wrong-tavily-key", null, false],
  ])(
    "validates the onboarding key %s against the local backend without a Tavily account",
    async (key, configured, authenticated) => {
      const backend = await startTavilyBackend();
      try {
        vi.stubEnv("PATH", backend.env.PATH);
        const flow = createWebSearchFlowHelpers({
          env: { NEMOCLAW_WEB_SEARCH_PROVIDER: "tavily" },
          getCredential: (name) => (name === "TAVILY_API_KEY" ? key : null),
          saveCredential: vi.fn(),
          prompt: vi.fn(async () => {
            throw new Error("Unexpected interactive prompt");
          }),
          note: vi.fn(),
          cliName: () => "nemoclaw",
          isNonInteractive: () => true,
          commandExecutor: {
            runBuffered: async () => {
              throw new Error("Unexpected sandbox command");
            },
          },
        });
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        expect({
          configured: await flow.configureWebSearch(null),
          requests: await backend.requests(),
        }).toEqual({
          configured,
          requests: [{ method: "POST", path: "/search", query: "ping", authenticated }],
        });
      } finally {
        vi.unstubAllEnvs();
        await backend.close();
      }
    },
  );
});
