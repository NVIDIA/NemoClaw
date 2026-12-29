// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildAgentToolingInspectCommand,
  parseAgentToolingInspectOutput,
} from "./live-export-agent-tooling-scripts";

const tempDirs: string[] = [];

function makeSandboxRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-openclaw-defaults-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  tempDirs.splice(0).map((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

describe("OpenClaw live tooling toolSearch and NemoClaw default filtering (#15306)", () => {
  it("maps OpenClaw toolSearch from openclaw.json and suppresses NemoClaw default tool/plugin entries", () => {
    const root = makeSandboxRoot();
    const openclawDir = path.join(root, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({
        tools: {
          alsoAllow: ["bundle-mcp"],
          toolSearch: false,
          web: {
            fetch: { enabled: true, useTrustedEnvProxy: true },
            search: { enabled: false },
          },
        },
        plugins: {
          entries: {
            nemoclaw: { enabled: true },
            "nemoclaw-kimi-inference-compat": { enabled: true },
            "nemoclaw-gemini-inference-compat": { enabled: true },
          },
          load: {
            paths: [
              "/usr/local/share/nemoclaw/openclaw-plugins/kimi-inference-compat",
              "/usr/local/share/nemoclaw/openclaw-plugins/gemini-inference-compat",
            ],
          },
        },
      }),
    );

    const disabledCmd = buildAgentToolingInspectCommand("openclaw", root);
    const disabledParsed = parseAgentToolingInspectOutput(
      "openclaw",
      execFileSync(disabledCmd[0]!, disabledCmd.slice(1), { encoding: "utf8" }),
    );
    expect(disabledParsed.toolSettings).toEqual({
      blockedTools: [],
      openclawToolSearch: false,
      omittedToolSettings: [],
      omittedPlugins: [],
    });

    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({
        tools: {
          alsoAllow: ["bundle-mcp", "custom-tool"],
          toolSearch: { mode: "tools", searchDefaultLimit: 8, maxSearchLimit: 20 },
        },
        plugins: {
          load: {
            paths: [
              "/usr/local/share/nemoclaw/openclaw-plugins/kimi-inference-compat",
              "/sandbox/plugins/custom-ext",
            ],
          },
        },
      }),
    );

    const enabledCmd = buildAgentToolingInspectCommand("openclaw", root);
    const enabledParsed = parseAgentToolingInspectOutput(
      "openclaw",
      execFileSync(enabledCmd[0]!, enabledCmd.slice(1), { encoding: "utf8" }),
    );
    expect(enabledParsed.toolSettings.openclawToolSearch).toBe(true);
    expect(enabledParsed.toolSettings.omittedToolSettings.map((item) => item.field)).toEqual([
      "tools.alsoAllow",
    ]);
    expect(enabledParsed.toolSettings.omittedPlugins).toEqual([
      {
        id: "/sandbox/plugins/custom-ext",
        sourceField: "plugins.load.paths",
        path: "/sandbox/plugins/custom-ext",
        reason:
          "plugin load paths require a mounted volume and matching harness.settings.plugins.external entries.",
      },
    ]);
  });
});
