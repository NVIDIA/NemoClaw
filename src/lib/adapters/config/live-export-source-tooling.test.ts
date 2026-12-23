// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  mockSupportedLiveSource,
  exportLiveSource,
  expectExportRefusal,
} from "../../../../test/support/config-export-harness";
import { describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import { observeLiveAgentTooling } from "./live-export-agent-tooling";

describe("live agent skills export observation (#15306)", () => {
  it("reads live sandbox skills and projects agent.skills into v1alpha1 YAML", async () => {
    mockSupportedLiveSource();
    vi.mocked(observeLiveAgentTooling).mockResolvedValue({
      skills: {
        enabledSkills: [
          {
            name: "summarize",
            path: "/sandbox/.openclaw/workspace/skills/summarize",
            files: ["SKILL.md"],
          },
        ],
        configuredFolders: [],
        unresolvedDirectories: [],
        disabledSkills: [],
      },
      toolSettings: {
        blockedTools: [],
        omittedToolSettings: [],
        omittedPlugins: [],
      },
    });

    const exported = await exportLiveSource();
    expect(exported.result.ok).toBe(true);
    const yaml = exported.writeStdout.mock.calls[0]?.[0] ?? "";
    expect(yaml).toContain("# review skills.directories ");
    const document = asExportedConfig(YAML.parse(yaml));
    expect(document.spec.sandboxes.alpha?.agent.skills).toEqual({
      directories: [{ skill: "/sandbox/.openclaw/workspace/skills/summarize" }],
      duplicates: "reject",
    });
  });

  it("refuses export without YAML output when live agent skills inspection fails", async () => {
    mockSupportedLiveSource();
    vi.mocked(observeLiveAgentTooling).mockRejectedValue(new Error("sandbox exec failed"));

    const exported = await exportLiveSource();
    expectExportRefusal(exported, {
      field: "source.live",
      category: "live-verification-failed",
    });
    expect(JSON.stringify(exported.result)).toContain(
      "The live agent skills and tool configuration could not be read or verified.",
    );
  });
});
