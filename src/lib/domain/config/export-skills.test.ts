// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import { formatConfigExportFailure } from "../../cli/config-export-diagnostics";
import { EXPORTED_SKILLS_MOUNT_TARGET } from "./export-document";
import { V1_MIGRATION_WORKSPACE_FILES_URL } from "./export-omissions";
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
  it("exports OpenClaw skills to <skills-dir>/<name>/ with a single /sandbox/skills folder and migration link", async () => {
    const fileSecretCanary = `file-secret-${"8".repeat(12)}`;
    const publishedYaml: string[] = [];
    const result = await exportSnapshots(
      [
        {
          ...snapshot(),
          agentTooling: emptyObservedTooling({
            skills: {
              enabledSkills: [
                {
                  name: "triage",
                  path: "/sandbox/.openclaw/workspace/skills/triage",
                  files: ["SKILL.md", `${fileSecretCanary}.sh`],
                },
              ],
              configuredFolders: ["/sandbox/custom-skills"],
              unresolvedDirectories: [
                {
                  field: "skills.load.extraDirs",
                  path: "~/rel-skills",
                  reason:
                    "Fabric requires an absolute sandbox path without ~ or variable expansion",
                },
              ],
              disabledSkills: [{ field: "skills.entries.legacy-skill", name: "legacy-skill" }],
              bundled: { include: ["github", "weather"] },
            },
          }),
        },
      ],
      { kind: "file", outputPath: "/tmp/openclaw.yaml", force: false },
      (_path, contents) => {
        publishedYaml.push(contents);
        return { ok: true, outputPath: "/tmp/openclaw.yaml" };
      },
    );

    expect(result.outcome.ok).toBe(true);
    expect(result.exportSkills).toHaveBeenCalledWith({
      sandboxName: "alpha",
      skills: [{ name: "triage", path: "/sandbox/.openclaw/workspace/skills/triage" }],
      skillsDir: "/tmp/openclaw-skills",
      force: false,
    });
    expect(result.outcome).toMatchObject({
      ok: true,
      completion: {
        kind: "file",
        result: { outputPath: "/tmp/openclaw.yaml", skillsDir: "/tmp/openclaw-skills" },
      },
    });
    const raw = publishedYaml[0]!;
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha?.agent.skills).toEqual({
      directories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
      duplicates: "reject",
      bundled: { include: ["github", "weather"] },
    });
    expect(raw).not.toContain("/sandbox/.openclaw/workspace/skills/triage");
    expect(raw).not.toContain(fileSecretCanary);
    const report = headerLines(raw);
    expect(report).toContain("# review skills.directories ");
    expect(report).toContain("/tmp/openclaw-skills");
    expect(report).toContain(EXPORTED_SKILLS_MOUNT_TARGET);
    expect(report).toContain(V1_MIGRATION_WORKSPACE_FILES_URL);
    expect(report).toContain("# omitted skills.load.extraDirs ");
    expect(report).toContain("# omitted skills.entries.legacy-skill ");
  });

  it("writes bundled.enabled: true for Hermes when no built-in skills are disabled, even without user skills", async () => {
    const noUserSkills = await exportSnapshots([hermesSnapshot()]);
    expect(noUserSkills.outcome.ok).toBe(true);
    expect(noUserSkills.exportSkills).not.toHaveBeenCalled();
    const bareDoc = asExportedConfig(YAML.parse(noUserSkills.writeStdout.mock.calls[0]![0]));
    expect(bareDoc.spec.sandboxes.alpha?.agent.skills).toEqual({
      bundled: { enabled: true },
    });

    const withUserSkill = await exportSnapshots(
      [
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
            },
          }),
        },
      ],
      { kind: "stdout" },
      undefined,
      undefined,
      { skillsDir: "/tmp/hermes-skills" },
    );
    expect(withUserSkill.outcome.ok).toBe(true);
    expect(withUserSkill.exportSkills).toHaveBeenCalledWith({
      sandboxName: "alpha",
      skills: [{ name: "incident-notes", path: "/sandbox/.hermes/skills/incident-notes" }],
      skillsDir: "/tmp/hermes-skills",
      force: false,
    });
    const raw = withUserSkill.writeStdout.mock.calls[0]![0];
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha?.agent.skills).toEqual({
      directories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
      duplicates: "reject",
      bundled: { enabled: true },
    });
  });

  it("exports Hermes bundled exclusions and reports unsupported hermes-agent exclusion", async () => {
    const excluded = await exportSnapshots(
      [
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
      ],
      { kind: "stdout" },
      undefined,
      undefined,
      { skillsDir: "/tmp/hermes-excluded-skills" },
    );
    expect(excluded.outcome.ok).toBe(true);
    const raw = excluded.writeStdout.mock.calls[0]![0];
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha?.agent.skills).toEqual({
      directories: [{ folder: EXPORTED_SKILLS_MOUNT_TARGET }],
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

  it("refuses duplicate enabled skill names and unsafe skill names without writing YAML or copying skills", async () => {
    const duplicate = await exportSnapshots(
      [
        {
          ...snapshot(),
          agentTooling: emptyObservedTooling({
            skills: {
              enabledSkills: [
                {
                  name: "shared-skill",
                  path: "/sandbox/.openclaw/workspace/skills/shared-skill",
                  files: ["SKILL.md"],
                },
                {
                  name: "shared-skill",
                  path: "/sandbox/.openclaw/skills/shared-skill",
                  files: ["SKILL.md"],
                },
              ],
              configuredFolders: [],
              unresolvedDirectories: [],
              disabledSkills: [],
            },
          }),
        },
      ],
      { kind: "file", outputPath: "/tmp/dup.yaml", force: true },
    );
    expect(duplicate.outcome.ok).toBe(false);
    expect(duplicate.exportSkills).not.toHaveBeenCalled();
    expect(duplicate.publish).not.toHaveBeenCalled();
    const dupText = formatConfigExportFailure(
      (duplicate.outcome as Extract<typeof duplicate.outcome, { ok: false }>).failure,
    );
    expect(dupText).toContain("spec.sandboxes[].agent.skills (ambiguous):");

    const unsafeName = await exportSnapshots(
      [
        {
          ...snapshot(),
          agentTooling: emptyObservedTooling({
            skills: {
              enabledSkills: [
                {
                  name: "../escape",
                  path: "/sandbox/.openclaw/workspace/skills/escape",
                  files: ["SKILL.md"],
                },
              ],
              configuredFolders: [],
              unresolvedDirectories: [],
              disabledSkills: [],
            },
          }),
        },
      ],
      { kind: "file", outputPath: "/tmp/unsafe.yaml", force: true },
    );
    expect(unsafeName.outcome.ok).toBe(false);
    expect(unsafeName.exportSkills).not.toHaveBeenCalled();
    expect(unsafeName.publish).not.toHaveBeenCalled();
    const unsafeText = formatConfigExportFailure(
      (unsafeName.outcome as Extract<typeof unsafeName.outcome, { ok: false }>).failure,
    );
    expect(unsafeText).toContain("spec.sandboxes[].agent.skills (unsupported):");
  });

  it("refuses stdout export without --skills-dir when enabled skills exist, and cleans up skills on publish failure", async () => {
    const withSkill = {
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
          configuredFolders: [],
          unresolvedDirectories: [],
          disabledSkills: [],
        },
      }),
    };

    const stdoutMissingDir = await exportSnapshots([withSkill], { kind: "stdout" });
    expect(stdoutMissingDir.outcome.ok).toBe(false);
    expect(stdoutMissingDir.writeStdout).not.toHaveBeenCalled();
    expect(stdoutMissingDir.exportSkills).not.toHaveBeenCalled();
    expect(
      formatConfigExportFailure(
        (stdoutMissingDir.outcome as Extract<typeof stdoutMissingDir.outcome, { ok: false }>)
          .failure,
      ),
    ).toContain("skills-dir-required");

    const cleanupOnAbort = vi.fn();
    const commit = vi.fn();
    const failedPublish = await exportSnapshots(
      [withSkill],
      { kind: "file", outputPath: "/tmp/existing.yaml", force: false },
      () => ({
        ok: false,
        failure: {
          category: "output-conflict",
          fileState: { publication: "not-published", stagingCleanup: "complete" },
          stagingReference: null,
        },
      }),
      undefined,
      {
        exportSkills: async (req) => ({
          ok: true,
          skillsDir: req.skillsDir,
          commit,
          cleanupOnAbort,
        }),
      },
    );
    expect(failedPublish.outcome.ok).toBe(false);
    expect(cleanupOnAbort).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();

    const succeededPublish = await exportSnapshots(
      [withSkill],
      { kind: "file", outputPath: "/tmp/fresh.yaml", force: true },
      () => ({ ok: true, outputPath: "/tmp/fresh.yaml" }),
      undefined,
      {
        exportSkills: async (req) => ({
          ok: true,
          skillsDir: req.skillsDir,
          commit,
          cleanupOnAbort,
        }),
      },
    );
    expect(succeededPublish.outcome.ok).toBe(true);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(cleanupOnAbort).toHaveBeenCalledTimes(1);

    const overlapping = await exportSnapshots(
      [withSkill],
      { kind: "file", outputPath: "/tmp/out/nemoclaw.yaml", force: true },
      undefined,
      undefined,
      { skillsDir: "/tmp/out" },
    );
    expect(overlapping.outcome).toEqual({
      ok: false,
      failure: {
        kind: "skills-export",
        category: "unsafe-output",
        detail: "The exported skills directory cannot equal or contain the YAML --output path.",
      },
    });
    expect(overlapping.exportSkills).not.toHaveBeenCalled();
  });

  it("does not export or copy skills for Deep Agents sandboxes", async () => {
    const result = await exportSnapshots([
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

    expect(result.outcome.ok).toBe(true);
    expect(result.exportSkills).not.toHaveBeenCalled();
    const raw = result.writeStdout.mock.calls[0]![0];
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha?.agent.skills).toBeUndefined();
    expect(headerLines(raw)).not.toContain("skills.directories");
  });
});
