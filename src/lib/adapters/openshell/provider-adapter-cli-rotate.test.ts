// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

import { createCliOpenShellProviderAdapter, type RunProviderCommand } from "./provider-adapter-cli";
import { namedOpenShellGateway } from "./sandbox-observer";

describe("CLI OpenShell provider refresh rotation", () => {
  it("requests a rotation for one credential", async () => {
    const run = vi.fn<RunProviderCommand>(() => ({ status: 0, stdout: "", stderr: "" }));
    const adapter = createCliOpenShellProviderAdapter({ run });

    const rotated = await adapter.rotateProviderRefresh!({
      target: namedOpenShellGateway("nemoclaw-18080"),
      providerName: "search-prod",
      credentialKey: "TAVILY_API_KEY",
    });

    expect(rotated).toEqual({ ok: true });
    expect(run).toHaveBeenCalledWith(
      [
        "provider",
        "refresh",
        "-g",
        "nemoclaw-18080",
        "rotate",
        "search-prod",
        "--credential-key",
        "TAVILY_API_KEY",
      ],
      expect.objectContaining({ ignoreError: true }),
    );
  });

  it("rejects an invalid provider name without running a command", async () => {
    const run = vi.fn<RunProviderCommand>();
    const adapter = createCliOpenShellProviderAdapter({ run });

    const rotated = await adapter.rotateProviderRefresh!({
      target: namedOpenShellGateway("nemoclaw-18080"),
      providerName: "bad name",
      credentialKey: "TAVILY_API_KEY",
    });

    expect(rotated).toMatchObject({ ok: false, error: { kind: "validation" } });
    expect(run).not.toHaveBeenCalled();
  });
});
