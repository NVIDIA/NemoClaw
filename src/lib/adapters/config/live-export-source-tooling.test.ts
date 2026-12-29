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
import { EXPORTED_SKILLS_MOUNT_TARGET } from "../../domain/config/export-document";
import { V1_MIGRATION_WORKSPACE_FILES_URL } from "../../domain/config/export-omissions";
import { observeLiveAgentTooling } from "./live-export-agent-tooling";

describe("live agent skills export observation (#15306)", () => {
  it("reads live sandbox skills, copies them via exportSkills, and projects /sandbox/skills into YAML", async () => {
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

    const exported = await exportLiveSource({}, { skillsDir: "/tmp/live-skills" });
    expect(exported.result.ok).toBe(true);
    expect(exported.exportSkills).toHaveBeenCalledWith({
      sandboxName: "alpha",
      skills: [{ name: "summarize", path: "/sandbox/.openclaw/workspace/skills/summarize" }],
      skillsDir: "/tmp/live-skills",
    });
    const yaml = exported.writeStdout.mock.calls[0]?.[0] ?? "";
    expect(yaml).toContain("# review skills.directories ");
    expect(yaml).toContain(V1_MIGRATION_WORKSPACE_FILES_URL);
    const document = asExportedConfig(YAML.parse(yaml));
    expect(document.spec.sandboxes.alpha?.agent.skills).toEqual({
      directories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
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
