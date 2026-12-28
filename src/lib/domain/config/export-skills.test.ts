// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import {
  dcodeSnapshot,
  emptyObservedTooling,
  hermesSnapshot,
  snapshot,
} from "./export-source-test-fixture";

function headerLines(raw: string): string {
  return raw
    .split("\n")
    .filter((line) => line.startsWith("#"))
    .join("\n");
}

describe("Classic agent skills export (#15306)", () => {
  it("exports OpenClaw skills, folder entries, bundled allowlist, and report omissions", async () => {
    const result = await exportSnapshots([
      {
        ...snapshot(),
        agentTooling: emptyObservedTooling({
          skills: {
            enabledSkills: [
              {
                name: "triage",
                path: "/sandbox/.openclaw/workspace/skills/triage",
                files: ["SKILL.md", "scripts/check.sh"],
              },
            ],
            configuredFolders: ["/sandbox/custom-skills"],
            unresolvedDirectories: [
              {
                field: "skills.load.extraDirs",
                path: "~/rel-skills",
                reason: "Fabric requires an absolute sandbox path without ~ or variable expansion",
              },
            ],
            disabledSkills: [{ field: "skills.entries.legacy-skill", name: "legacy-skill" }],
            bundled: { include: ["github", "weather"] },
          },
        }),
      },
    ]);

    expect(result.outcome.ok).toBe(true);
    const raw = result.writeStdout.mock.calls[0]![0];
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha?.agent.skills).toEqual({
      directories: [
        { skill: "/sandbox/.openclaw/workspace/skills/triage" },
        { folder: "/sandbox/custom-skills" },
      ],
      duplicates: "reject",
      bundled: { include: ["github", "weather"] },
    });
    const report = headerLines(raw);
    expect(report).toContain("# review skills.directories ");
    expect(report).toContain("# omitted skills.load.extraDirs ");
    expect(report).toContain("# omitted skills.entries.legacy-skill ");
  });

  it("omits folder entries already covered by an individual enabled skill path", async () => {
    const result = await exportSnapshots([
      {
        ...snapshot(),
        agentTooling: emptyObservedTooling({
          skills: {
            enabledSkills: [
              {
                name: "ops-runbook",
                path: "/sandbox/shared-skills/ops-runbook",
                files: ["SKILL.md"],
              },
            ],
            configuredFolders: ["/sandbox/shared-skills"],
            unresolvedDirectories: [],
            disabledSkills: [],
          },
        }),
      },
    ]);

    expect(result.outcome.ok).toBe(true);
    const doc = asExportedConfig(YAML.parse(result.writeStdout.mock.calls[0]![0]));
    expect(doc.spec.sandboxes.alpha?.agent.skills).toEqual({
      directories: [{ skill: "/sandbox/shared-skills/ops-runbook" }],
      duplicates: "reject",
    });
  });

  it("exports Hermes bundled exclusions and reports unsupported hermes-agent exclusion", async () => {
    const excluded = await exportSnapshots([
      {
        ...hermesSnapshot(),
        agentTooling: emptyObservedTooling({
          skills: {
            enabledSkills: [
              {
                name: "incident-notes",
                path: "/sandbox/.hermes/skills/incident-notes",
                files: ["SKILL.md"],
              },
            ],
            configuredFolders: [],
            unresolvedDirectories: [],
            disabledSkills: [{ field: "skills.disabled", name: "disabled-user" }],
            bundled: { exclude: ["bundled-weather"] },
          },
        }),
      },
    ]);
    expect(excluded.outcome.ok).toBe(true);
    const raw = excluded.writeStdout.mock.calls[0]![0];
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha?.agent.skills).toEqual({
      directories: [{ skill: "/sandbox/.hermes/skills/incident-notes" }],
      duplicates: "reject",
      bundled: { exclude: ["bundled-weather"] },
    });
    expect(headerLines(raw)).toContain("# omitted skills.disabled ");

    const unsupported = await exportSnapshots([
      {
        ...hermesSnapshot(),
        agentTooling: emptyObservedTooling({
          skills: {
            enabledSkills: [],
            configuredFolders: [],
            unresolvedDirectories: [],
            disabledSkills: [],
            unsupportedBundledReason:
              "Hermes requires bundled skill hermes-agent and rejects excluding it",
          },
        }),
      },
    ]);
    expect(unsupported.outcome.ok).toBe(true);
    expect(headerLines(unsupported.writeStdout.mock.calls[0]![0])).toContain(
      "# omitted skills.bundled:",
    );
  });

  it("exports Deep Agents skills from .deepagents and .agents directories", async () => {
    const result = await exportSnapshots([
      {
        ...dcodeSnapshot(),
        agentTooling: emptyObservedTooling({
          skills: {
            enabledSkills: [
              {
                name: "repo-helper",
                path: "/sandbox/.deepagents/agent/skills/repo-helper",
                files: ["SKILL.md", "notes.txt"],
              },
            ],
            configuredFolders: [],
            unresolvedDirectories: [],
            disabledSkills: [],
          },
        }),
      },
    ]);

    expect(result.outcome.ok).toBe(true);
    const raw = result.writeStdout.mock.calls[0]![0];
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha?.agent.skills).toEqual({
      directories: [{ skill: "/sandbox/.deepagents/agent/skills/repo-helper" }],
      duplicates: "reject",
    });
    expect(headerLines(raw)).toContain("# review skills.directories ");
  });

  it("writes skill and folder entries for OpenClaw, Hermes, and Deep Agents", async () => {
    const openclaw = await exportSnapshots([
      {
        ...snapshot(),
        agentTooling: emptyObservedTooling({
          skills: {
            enabledSkills: [
              {
                name: "triage",
                path: "/sandbox/.openclaw/workspace/skills/triage",
                files: ["SKILL.md"],
              },
            ],
            configuredFolders: ["/sandbox/extra-skills"],
            unresolvedDirectories: [],
            disabledSkills: [],
            bundled: { enabled: false },
          },
        }),
      },
    ]);
    const hermes = await exportSnapshots([
      {
        ...hermesSnapshot(),
        agentTooling: emptyObservedTooling({
          skills: {
            enabledSkills: [
              {
                name: "incident-notes",
                path: "/sandbox/.hermes/skills/incident-notes",
                files: ["SKILL.md"],
              },
            ],
            configuredFolders: [],
            unresolvedDirectories: [],
            disabledSkills: [],
            bundled: { exclude: ["bundled-weather"] },
          },
        }),
      },
    ]);
    const dcode = await exportSnapshots([
      {
        ...dcodeSnapshot(),
        agentTooling: emptyObservedTooling({
          skills: {
            enabledSkills: [
              {
                name: "repo-helper",
                path: "/sandbox/.deepagents/agent/skills/repo-helper",
                files: ["SKILL.md"],
              },
            ],
            configuredFolders: [],
            unresolvedDirectories: [],
            disabledSkills: [],
          },
        }),
      },
    ]);

    expect(openclaw.outcome.ok).toBe(true);
    expect(hermes.outcome.ok).toBe(true);
    expect(dcode.outcome.ok).toBe(true);

    const directories = (result: typeof openclaw) =>
      asExportedConfig(YAML.parse(result.writeStdout.mock.calls[0]![0])).spec.sandboxes.alpha?.agent
        .skills?.directories;

    expect(directories(openclaw)).toEqual([
      { skill: "/sandbox/.openclaw/workspace/skills/triage" },
      { folder: "/sandbox/extra-skills" },
    ]);
    expect(directories(hermes)).toEqual([{ skill: "/sandbox/.hermes/skills/incident-notes" }]);
    expect(directories(dcode)).toEqual([
      { skill: "/sandbox/.deepagents/agent/skills/repo-helper" },
    ]);
  });
});
