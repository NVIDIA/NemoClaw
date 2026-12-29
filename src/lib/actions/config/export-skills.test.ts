// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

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

  it("downloads each skill into <skills-dir>/<name>/ via the shared download contract", async () => {
    const root = makeTempDir("nemoclaw-export-skills-");
    const skillsDir = path.join(root, "nemoclaw-skills");
    const download = vi.fn(async (opts: { sandboxPath: string; hostDest?: string }) => {
      fs.mkdirSync(opts.hostDest!, { recursive: true });
      fs.writeFileSync(path.join(opts.hostDest!, "SKILL.md"), `from:${opts.sandboxPath}\n`);
      return { sandboxPath: opts.sandboxPath, hostDest: opts.hostDest! };
    });

    const outcome = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [
          { name: "alpha-skill", path: "/sandbox/.openclaw/workspace/skills/alpha-skill" },
          { name: "beta-skill", path: "/sandbox/.openclaw/skills/beta-skill" },
        ],
        skillsDir,
        force: false,
      },
      { download },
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

  it("refuses an existing skills directory without --force and replaces it with --force", async () => {
    const root = makeTempDir("nemoclaw-export-skills-conflict-");
    const skillsDir = path.join(root, "nemoclaw-skills");
    fs.mkdirSync(path.join(skillsDir, "stale-skill"), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, "stale-skill", "SKILL.md"), "stale\n");

    const download = vi.fn(async (opts: { hostDest?: string }) => {
      fs.mkdirSync(opts.hostDest!, { recursive: true });
      fs.writeFileSync(path.join(opts.hostDest!, "SKILL.md"), "fresh\n");
    });

    const refused = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "fresh-skill", path: "/sandbox/.openclaw/workspace/skills/fresh-skill" }],
        skillsDir,
        force: false,
      },
      { download },
    );
    expect(refused).toMatchObject({ ok: false, category: "output-conflict" });
    expect(download).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(skillsDir, "stale-skill", "SKILL.md"))).toBe(true);

    const replaced = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "fresh-skill", path: "/sandbox/.openclaw/workspace/skills/fresh-skill" }],
        skillsDir,
        force: true,
      },
      { download },
    );
    expect(replaced.ok).toBe(true);
    (replaced as Extract<typeof replaced, { ok: true }>).commit?.();
    expect(fs.existsSync(path.join(skillsDir, "stale-skill"))).toBe(false);
    expect(fs.readFileSync(path.join(skillsDir, "fresh-skill", "SKILL.md"), "utf8")).toBe(
      "fresh\n",
    );
    expect(fs.readdirSync(root)).toEqual(["nemoclaw-skills"]);
  });

  it("refuses symlinked skills destinations and leaves no partial folder when a download fails", async () => {
    const root = makeTempDir("nemoclaw-export-skills-unsafe-");
    const targetDir = path.join(root, "real-target");
    const symlinkSkillsDir = path.join(root, "linked-skills");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.symlinkSync(targetDir, symlinkSkillsDir);

    const symlinkOutcome = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "triage", path: "/sandbox/.openclaw/workspace/skills/triage" }],
        skillsDir: symlinkSkillsDir,
        force: true,
      },
      { download: vi.fn() },
    );
    expect(symlinkOutcome).toMatchObject({ ok: false, category: "unsafe-output" });

    const partialSkillsDir = path.join(root, "never-created-skills");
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
        force: false,
      },
      { download: failingDownload },
    );
    expect(failed).toMatchObject({
      ok: false,
      category: "download-failed",
      detail: "Symbolic links are not supported.",
    });
    expect(fs.existsSync(partialSkillsDir)).toBe(false);
  });

  it("cleans up a newly created skills directory via cleanupOnAbort when YAML publication fails", async () => {
    const root = makeTempDir("nemoclaw-export-skills-cleanup-");
    const skillsDir = path.join(root, "new-skills");
    const outcome = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "triage", path: "/sandbox/.openclaw/workspace/skills/triage" }],
        skillsDir,
        force: false,
      },
      {
        download: async (opts) => {
          fs.mkdirSync(opts.hostDest!, { recursive: true });
          fs.writeFileSync(path.join(opts.hostDest!, "SKILL.md"), "ok\n");
        },
      },
    );

    expect(outcome.ok).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, "triage", "SKILL.md"))).toBe(true);
    (outcome as Extract<typeof outcome, { ok: true }>).cleanupOnAbort?.();
    expect(fs.existsSync(skillsDir)).toBe(false);
  });

  it("refuses filesystem root and preserves an existing skills directory when staged output contains a symlink", async () => {
    const rootRefusal = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "triage", path: "/sandbox/.openclaw/workspace/skills/triage" }],
        skillsDir: path.parse(process.cwd()).root,
        force: true,
      },
      { download: vi.fn() },
    );
    expect(rootRefusal).toMatchObject({ ok: false, category: "unsafe-output" });

    const root = makeTempDir("nemoclaw-export-skills-preserve-");
    const skillsDir = path.join(root, "existing-skills");
    fs.mkdirSync(path.join(skillsDir, "kept-skill"), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, "kept-skill", "SKILL.md"), "keep-me\n");

    const symlinkDownload = vi.fn(async (opts: { hostDest?: string }) => {
      fs.mkdirSync(opts.hostDest!, { recursive: true });
      fs.symlinkSync("/etc/passwd", path.join(opts.hostDest!, "SKILL.md"));
    });
    const refused = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "bad-skill", path: "/sandbox/.openclaw/workspace/skills/bad-skill" }],
        skillsDir,
        force: true,
      },
      { download: symlinkDownload },
    );
    expect(refused).toMatchObject({ ok: false, category: "unsafe-output" });
    expect(fs.readFileSync(path.join(skillsDir, "kept-skill", "SKILL.md"), "utf8")).toBe(
      "keep-me\n",
    );
  });

  it("preserves an existing forced skills directory when publication fails or YAML write aborts", async () => {
    const root = makeTempDir("nemoclaw-export-skills-atomic-");
    const skillsDir = path.join(root, "existing-skills");
    fs.mkdirSync(path.join(skillsDir, "original-skill"), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, "original-skill", "SKILL.md"), "original\n");

    const download = vi.fn(async (opts: { hostDest?: string }) => {
      fs.mkdirSync(opts.hostDest!, { recursive: true });
      fs.writeFileSync(path.join(opts.hostDest!, "SKILL.md"), "replacement\n");
    });

    const injectedPublishFailure = vi.fn((_src: string, dest: string) => {
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, "partial.txt"), "incomplete");
      throw new Error("Simulated publication failure mid-copy");
    });

    const failedPublish = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "new-skill", path: "/sandbox/.openclaw/workspace/skills/new-skill" }],
        skillsDir,
        force: true,
      },
      { download, publish: injectedPublishFailure },
    );

    expect(failedPublish).toMatchObject({
      ok: false,
      category: "unsafe-output",
      detail: "Simulated publication failure mid-copy",
    });
    expect(fs.readFileSync(path.join(skillsDir, "original-skill", "SKILL.md"), "utf8")).toBe(
      "original\n",
    );
    expect(fs.readdirSync(root)).toEqual(["existing-skills"]);

    const swapped = await exportSandboxSkills(
      {
        sandboxName: "alpha",
        skills: [{ name: "new-skill", path: "/sandbox/.openclaw/workspace/skills/new-skill" }],
        skillsDir,
        force: true,
      },
      { download },
    );
    expect(swapped.ok).toBe(true);
    expect(fs.readFileSync(path.join(skillsDir, "new-skill", "SKILL.md"), "utf8")).toBe(
      "replacement\n",
    );

    (swapped as Extract<typeof swapped, { ok: true }>).cleanupOnAbort?.();
    expect(fs.readFileSync(path.join(skillsDir, "original-skill", "SKILL.md"), "utf8")).toBe(
      "original\n",
    );
    expect(fs.existsSync(path.join(skillsDir, "new-skill"))).toBe(false);
    expect(fs.readdirSync(root)).toEqual(["existing-skills"]);
  });
});
