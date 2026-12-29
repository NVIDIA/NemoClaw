// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { publishDownloadArtifact } from "../sandbox/sessions/download-verify";
import { defaultExportSkillsDir, exportSandboxSkills } from "./export-skills";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  tempDirs.splice(0).map((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

describe("config export sandbox skills action (#15306)", () => {
  it("derives default skills directory beside the exported YAML file", () => {
    expect(defaultExportSkillsDir("/tmp/exports/nemoclaw.yaml")).toBe(
      "/tmp/exports/nemoclaw-skills",
    );
    expect(defaultExportSkillsDir("/tmp/exports/nemoclaw")).toBe("/tmp/exports/nemoclaw-skills");
  });

  it("downloads each skill into <skills-dir>/<name>/ via downloadFromSandbox", async () => {
    const root = makeTempDir("nemoclaw-export-skills-");
    const skillsDir = path.join(root, "nemoclaw-skills");
    const download = vi.fn(async (opts: { sandboxPath: string; hostDest?: string }) => {
      fs.mkdirSync(opts.hostDest!, { recursive: true });
      fs.writeFileSync(path.join(opts.hostDest!, "SKILL.md"), `from:${opts.sandboxPath}\n`);
    });

    const outcome = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [
          { name: "alpha-skill", path: "/sandbox/.openclaw/workspace/skills/alpha-skill" },
          { name: "beta-skill", path: "/sandbox/.openclaw/skills/beta-skill" },
        ],
        skillsDir,
      },
      download,
    );

    expect(outcome.ok).toBe(true);
    expect(download).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(path.join(skillsDir, "alpha-skill", "SKILL.md"), "utf8")).toBe(
      "from:/sandbox/.openclaw/workspace/skills/alpha-skill\n",
    );
    expect(fs.readFileSync(path.join(skillsDir, "beta-skill", "SKILL.md"), "utf8")).toBe(
      "from:/sandbox/.openclaw/skills/beta-skill\n",
    );
  });

  it("succeeds under a symlinked parent directory (such as macOS /var or symlinked workspaces)", async () => {
    const root = fs.realpathSync(makeTempDir("nemoclaw-export-skills-parent-link-"));
    const realParent = path.join(root, "real-parent");
    const linkedParent = path.join(root, "linked-parent");
    const stagedSkill = path.join(root, "staged-skill");
    fs.mkdirSync(realParent, { recursive: true });
    fs.symlinkSync(realParent, linkedParent);
    fs.mkdirSync(stagedSkill, { recursive: true });
    fs.writeFileSync(path.join(stagedSkill, "SKILL.md"), "hello\n");

    const skillsDir = path.join(linkedParent, "nemoclaw-skills");
    const outcome = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "triage", path: "/sandbox/.openclaw/workspace/skills/triage" }],
        skillsDir,
      },
      async (opts) => {
        // Run the real no-follow publisher used by downloadFromSandbox to prove
        // symlinked parent paths resolve cleanly without failing ancestor checks.
        publishDownloadArtifact(stagedSkill, opts.hostDest!, "dir");
      },
    );

    expect(outcome).toMatchObject({ ok: true, skillsDir });
    expect(fs.readFileSync(path.join(skillsDir, "triage", "SKILL.md"), "utf8")).toBe("hello\n");
  });

  it("refuses an existing directory or symlink without touching its contents", async () => {
    const root = makeTempDir("nemoclaw-export-skills-conflict-");
    const skillsDir = path.join(root, "nemoclaw-skills");
    fs.mkdirSync(path.join(skillsDir, "existing-skill"), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, "existing-skill", "SKILL.md"), "keep\n");

    const download = vi.fn();
    const existing = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "fresh-skill", path: "/sandbox/.openclaw/workspace/skills/fresh-skill" }],
        skillsDir,
      },
      download,
    );
    expect(existing).toMatchObject({ ok: false, category: "output-conflict" });
    expect(download).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(skillsDir, "existing-skill", "SKILL.md"), "utf8")).toBe(
      "keep\n",
    );

    const symlinkSkillsDir = path.join(root, "linked-skills");
    fs.symlinkSync(skillsDir, symlinkSkillsDir);
    const linked = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "fresh-skill", path: "/sandbox/.openclaw/workspace/skills/fresh-skill" }],
        skillsDir: symlinkSkillsDir,
      },
      download,
    );
    expect(linked).toMatchObject({ ok: false, category: "output-conflict" });
    expect(download).not.toHaveBeenCalled();
  });

  it("deletes the created folder when a download fails or YAML publication aborts", async () => {
    const root = makeTempDir("nemoclaw-export-skills-cleanup-");
    const partialSkillsDir = path.join(root, "partial-skills");
    const failingDownload = vi
      .fn()
      .mockImplementationOnce(async (opts: { hostDest?: string }) => {
        fs.mkdirSync(opts.hostDest!, { recursive: true });
        fs.writeFileSync(path.join(opts.hostDest!, "SKILL.md"), "ok\n");
      })
      .mockRejectedValueOnce(new Error("Symbolic links are not supported."));

    const failed = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [
          { name: "first", path: "/sandbox/.openclaw/workspace/skills/first" },
          { name: "second", path: "/sandbox/.openclaw/workspace/skills/second" },
        ],
        skillsDir: partialSkillsDir,
      },
      failingDownload,
    );
    expect(failed).toMatchObject({
      ok: false,
      category: "download-failed",
      detail: "Symbolic links are not supported.",
    });
    expect(fs.existsSync(partialSkillsDir)).toBe(false);

    const abortSkillsDir = path.join(root, "abort-skills");
    const succeeded = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "triage", path: "/sandbox/.openclaw/workspace/skills/triage" }],
        skillsDir: abortSkillsDir,
      },
      async (opts) => {
        fs.mkdirSync(opts.hostDest!, { recursive: true });
        fs.writeFileSync(path.join(opts.hostDest!, "SKILL.md"), "ok\n");
      },
    );
    expect(succeeded.ok).toBe(true);
    expect(fs.existsSync(path.join(abortSkillsDir, "triage", "SKILL.md"))).toBe(true);
    (succeeded as Extract<typeof succeeded, { ok: true }>).cleanupOnAbort?.();
    expect(fs.existsSync(abortSkillsDir)).toBe(false);
  });
});
