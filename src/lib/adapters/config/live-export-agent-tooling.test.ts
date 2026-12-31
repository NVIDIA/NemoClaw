// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as sandboxCommandSdk from "../openshell/sandbox-command-sdk";
import * as sanitizedCapture from "../openshell/sanitized-capture";
import { observeLiveAgentTooling } from "./live-export-agent-tooling";
import {
  AGENT_TOOLING_OUTPUT_MAX_BYTES,
  buildAgentToolingInspectCommand,
  parseAgentToolingInspectOutput,
} from "./live-export-agent-tooling-scripts";

const tempDirs: string[] = [];

function makeSandboxRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-skills-inspect-"));
  tempDirs.push(dir);
  return dir;
}

function runPythonInspect(script: string): string {
  const uvCheck = spawnSync("uv", ["--version"], { encoding: "utf8", timeout: 5_000 });
  const args =
    uvCheck.status === 0
      ? ["run", "--with", "pyyaml", "python3", "-I", "-c", script]
      : ["-I", "-c", script];
  const bin = uvCheck.status === 0 ? "uv" : "python3";
  return execFileSync(bin, args, { encoding: "utf8" });
}

afterEach(() => {
  vi.restoreAllMocks();
  tempDirs.splice(0).map((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

describe("live-export-agent-tooling skills sandbox inspection (#15306)", () => {
  it("inspects OpenClaw workspace skills, extraDirs, bundled selection, disabled skills, and skips symlinks", () => {
    const root = makeSandboxRoot();
    const secretCanary = `skill-body-secret-${"4".repeat(12)}`;
    const openclawDir = path.join(root, ".openclaw");
    const enabledDir = path.join(openclawDir, "workspace", "skills", "triage");
    const disabledDir = path.join(openclawDir, "skills", "muted");
    const extraDir = path.join(root, "extra-skills");
    const symlinkTarget = path.join(root, "outside-secret");
    fs.mkdirSync(path.join(enabledDir, "scripts"), { recursive: true });
    fs.mkdirSync(disabledDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    fs.mkdirSync(symlinkTarget, { recursive: true });
    fs.writeFileSync(
      path.join(enabledDir, "SKILL.md"),
      `---\nname: triage-skill\n---\nContains secret ${secretCanary}\n`,
    );
    fs.writeFileSync(path.join(enabledDir, "scripts", "run.sh"), "#!/bin/sh\necho ok\n");
    fs.writeFileSync(path.join(disabledDir, "SKILL.md"), "---\nname: muted\n---\nDisabled\n");
    fs.writeFileSync(path.join(symlinkTarget, "SKILL.md"), "---\nname: escape\n---\n");
    fs.symlinkSync(symlinkTarget, path.join(openclawDir, "workspace", "skills", "linked-skill"));
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({
        skills: {
          allowBundled: ["github"],
          entries: { muted: { enabled: false } },
          load: { extraDirs: [extraDir, "~/tilde-dir"] },
        },
      }),
    );

    const command = buildAgentToolingInspectCommand("openclaw", root);
    const stdout = execFileSync(command[0]!, command.slice(1), { encoding: "utf8" });
    expect(stdout).not.toContain(secretCanary);
    const parsed = parseAgentToolingInspectOutput("openclaw", stdout);
    expect(parsed.skills).toEqual({
      enabledSkills: [
        {
          name: "triage-skill",
          path: enabledDir,
          files: ["SKILL.md", "scripts/run.sh"],
        },
      ],
      configuredFolders: [extraDir],
      unresolvedDirectories: [
        {
          field: "skills.load.extraDirs",
          path: "~/tilde-dir",
          reason: "Fabric requires an absolute sandbox path without ~ or variable expansion",
        },
      ],
      disabledSkills: [{ field: "skills.entries.muted", name: "muted" }],
      bundled: { include: ["github"] },
    });
  });

  it("inspects Hermes skills filtering .bundled_manifest entries and disabled bundled skills", () => {
    const root = makeSandboxRoot();
    const secretCanary = `hermes-skill-secret-${"5".repeat(12)}`;
    const hermesDir = path.join(root, ".hermes");
    const bundledDir = path.join(hermesDir, "skills", "bundled-weather");
    const userDir = path.join(hermesDir, "skills", "ops-triage");
    fs.mkdirSync(bundledDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(bundledDir, "SKILL.md"), "---\nname: bundled-weather\n---\n");
    fs.writeFileSync(
      path.join(userDir, "SKILL.md"),
      `---\nname: ops-triage\n---\nSecret ${secretCanary}\n`,
    );
    fs.writeFileSync(
      path.join(hermesDir, "skills", ".bundled_manifest"),
      JSON.stringify({ "bundled-weather/SKILL.md": "abc" }),
    );
    fs.writeFileSync(
      path.join(hermesDir, "config.yaml"),
      [
        "skills:",
        "  disabled:",
        "    - bundled-weather",
        "    - disabled-user",
        "  external_dirs:",
        "    - ${HOME}/rel",
      ].join("\n"),
    );

    const command = buildAgentToolingInspectCommand("hermes", root);
    const stdout = runPythonInspect(command.at(-1)!);
    expect(stdout).not.toContain(secretCanary);
    const parsed = parseAgentToolingInspectOutput("hermes", stdout);
    expect(parsed.skills).toEqual({
      enabledSkills: [{ name: "ops-triage", path: userDir, files: ["SKILL.md"] }],
      configuredFolders: [],
      unresolvedDirectories: [
        {
          field: "skills.external_dirs",
          path: "${HOME}/rel",
          reason: "Fabric requires an absolute sandbox path without ~ or variable expansion",
        },
      ],
      disabledSkills: [{ field: "skills.disabled", name: "disabled-user" }],
      bundled: { exclude: ["bundled-weather"] },
    });
  });

  it("skips sandbox skill inspection for unsupported Deep Agents sandboxes", async () => {
    const sdkSpy = vi.spyOn(sandboxCommandSdk, "createSdkOpenShellSandboxCommandExecutor");
    const observed = await observeLiveAgentTooling({
      sandboxName: "alpha",
      gatewayName: "nemoclaw",
      agent: "langchain-deepagents-code",
      signal: AbortSignal.timeout(5_000),
    });
    expect(sdkSpy).not.toHaveBeenCalled();
    expect(observed.skills.enabledSkills).toEqual([]);
  });

  it("rejects oversized or non-object inspection stdout", () => {
    expect(() =>
      parseAgentToolingInspectOutput("openclaw", " ".repeat(AGENT_TOOLING_OUTPUT_MAX_BYTES + 1)),
    ).toThrow("exceeded the size budget");
    expect(() => parseAgentToolingInspectOutput("openclaw", "[]")).toThrow("non-object payload");
  });

  it("aborts a stalled SDK tooling stream on signal expiry without invoking CLI fallback", async () => {
    const originalCreate = sandboxCommandSdk.createSdkOpenShellSandboxCommandExecutor;
    const stalledStream = () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<never>(() => {}),
        return: async () => ({ done: true as const, value: undefined }),
      }),
    });
    vi.spyOn(sandboxCommandSdk, "createSdkOpenShellSandboxCommandExecutor").mockImplementation(
      (deps) =>
        originalCreate({
          ...deps,
          connect: async () => ({ sandbox: { execStream: stalledStream } }),
        }),
    );
    const cliAsyncSpy = vi.spyOn(sanitizedCapture, "captureSanitizedResolvedOpenshellAsync");
    const cliSyncSpy = vi.spyOn(sanitizedCapture, "captureSanitizedResolvedOpenshell");

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(
      observeLiveAgentTooling({
        sandboxName: "alpha",
        gatewayName: "nemoclaw",
        agent: "openclaw",
        signal: controller.signal,
      }),
    ).rejects.toThrow("The live agent tooling inspection command could not be executed.");
    expect(cliAsyncSpy).not.toHaveBeenCalled();
    expect(cliSyncSpy).not.toHaveBeenCalled();
  });

  it("bounds CLI fallback when SDK is unavailable and aborts cleanly on signal expiry", async () => {
    const release = vi.fn();
    vi.spyOn(sandboxCommandSdk, "createSdkOpenShellSandboxCommandExecutor").mockImplementation(
      () => ({
        runStreaming: async () => ({
          outcome: {
            kind: "failed",
            error: { kind: "unavailable", message: "sdk unavailable" },
          },
          release,
        }),
      }),
    );
    const cliAsyncSpy = vi
      .spyOn(sanitizedCapture, "captureSanitizedResolvedOpenshellAsync")
      .mockResolvedValue({
        status: 0,
        output: JSON.stringify({
          skills: {
            enabledSkills: [
              {
                name: "cli-fallback-skill",
                path: "/sandbox/.openclaw/workspace/skills/cli-fallback-skill",
                files: ["SKILL.md"],
              },
            ],
            configuredFolders: [],
            unresolvedDirectories: [],
            disabledSkills: [],
          },
        }),
        stdout: JSON.stringify({
          skills: {
            enabledSkills: [
              {
                name: "cli-fallback-skill",
                path: "/sandbox/.openclaw/workspace/skills/cli-fallback-skill",
                files: ["SKILL.md"],
              },
            ],
            configuredFolders: [],
            unresolvedDirectories: [],
            disabledSkills: [],
          },
        }),
        stderr: "",
      });

    const observed = await observeLiveAgentTooling({
      sandboxName: "alpha",
      gatewayName: "nemoclaw",
      agent: "openclaw",
      signal: AbortSignal.timeout(5_000),
    });
    expect(release).toHaveBeenCalledTimes(1);
    expect(cliAsyncSpy).toHaveBeenCalledTimes(1);
    expect(observed.skills.enabledSkills).toEqual([
      {
        name: "cli-fallback-skill",
        path: "/sandbox/.openclaw/workspace/skills/cli-fallback-skill",
        files: ["SKILL.md"],
      },
    ]);
  });

  it("collects OpenClaw native tool settings, dreaming flag, and plugin omissions while skipping baseline plugins", () => {
    const root = makeSandboxRoot();
    const openclawDir = path.join(root, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({
        tools: {
          allow: ["read"],
          deny: ["browser"],
          codeMode: true,
          exec: { notifyOnExit: false },
          alsoAllow: ["extra"],
        },
        plugins: {
          entries: {
            nemoclaw: { enabled: true },
            "memory-core": { config: { dreaming: { enabled: true } } },
            "user-plugin": { enabled: true },
          },
        },
      }),
    );

    const command = buildAgentToolingInspectCommand("openclaw", root);
    const stdout = execFileSync(command[0]!, command.slice(1), { encoding: "utf8" });
    const parsed = parseAgentToolingInspectOutput("openclaw", stdout);
    expect(parsed.toolSettings).toEqual({
      enabledTools: ["read"],
      blockedTools: ["browser"],
      openclawCodeMode: true,
      openclawNotifyOnExit: false,
      memoryCoreDreaming: true,
      omittedToolSettings: [
        {
          field: "tools.alsoAllow",
          reason:
            "nvidia.fabric.openclaw does not accept tools.alsoAllow; configure MCP servers under agent.mcp.servers (exposure: harness_native) or list allowed tools in agent.tools.enabled on the destination deployment.",
        },
      ],
      omittedPlugins: [
        {
          id: "user-plugin",
          sourceField: "plugins.entries.user-plugin",
          reason:
            "external or user-enabled OpenClaw plugins require a prepared volume or bundled entry under harness.settings.plugins.",
        },
      ],
    });
  });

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

  it("collects Hermes disabled_toolsets, plugin controls, and external plugin directories", () => {
    const root = makeSandboxRoot();
    const hermesDir = path.join(root, ".hermes");
    fs.mkdirSync(path.join(hermesDir, "plugins", "my-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(hermesDir, "config.yaml"),
      [
        "agent:",
        "  disabled_toolsets:",
        "    - terminal",
        "plugins:",
        "  auto_apply: false",
        "  isolation: host",
        "  enabled:",
        "    - nemoclaw",
        "    - extra-plugin",
      ].join("\n"),
    );

    const command = buildAgentToolingInspectCommand("hermes", root);
    const stdout = runPythonInspect(command.at(-1)!);
    const parsed = parseAgentToolingInspectOutput("hermes", stdout);
    expect(parsed.toolSettings).toEqual({
      blockedTools: ["terminal"],
      hermesPluginControls: { auto_apply: false, isolation: "host" },
      omittedToolSettings: [],
      omittedPlugins: [
        {
          id: "my-plugin",
          sourceField: ".hermes/plugins/my-plugin",
          path: path.join(hermesDir, "plugins", "my-plugin"),
          reason:
            "Hermes plugin directories require a mounted volume with plugin.yaml and importable dependencies under harness.settings.plugins.external.",
        },
        {
          id: "extra-plugin",
          sourceField: "plugins.enabled.extra-plugin",
          reason:
            "verify whether the plugin ships with the v1 Hermes image (harness.settings.plugins.bundled) or provide its folder via harness.settings.plugins.external.",
        },
      ],
    });
  });

  it("fails inspection instead of silently exporting partial skills when openclaw.json is malformed or unreadable", () => {
    const root = makeSandboxRoot();
    const openclawDir = path.join(root, ".openclaw");
    const skillDir = path.join(openclawDir, "workspace", "skills", "triage");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: triage\n---\n");
    fs.writeFileSync(path.join(openclawDir, "openclaw.json"), "{ invalid json");

    const command = buildAgentToolingInspectCommand("openclaw", root);
    const malformed = spawnSync(command[0]!, command.slice(1), { encoding: "utf8" });
    expect(malformed.status).toBe(2);
    expect(malformed.stdout).toBe("");

    fs.writeFileSync(path.join(openclawDir, "openclaw.json"), "[]");
    const nonObject = spawnSync(command[0]!, command.slice(1), { encoding: "utf8" });
    expect(nonObject.status).toBe(2);
    expect(nonObject.stdout).toBe("");
  });

  it("fails inspection instead of silently exporting partial skills when Hermes config.yaml is malformed, non-mapping, or unreadable", () => {
    const root = makeSandboxRoot();
    const hermesDir = path.join(root, ".hermes");
    const skillDir = path.join(hermesDir, "skills", "ops-triage");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: ops-triage\n---\n");

    const script = buildAgentToolingInspectCommand("hermes", root).at(-1)!;
    const uvAvailable =
      spawnSync("uv", ["--version"], { encoding: "utf8", timeout: 5_000 }).status === 0;
    const runHermes = () =>
      uvAvailable
        ? spawnSync("uv", ["run", "--with", "pyyaml", "python3", "-I", "-c", script], {
            encoding: "utf8",
          })
        : spawnSync("python3", ["-I", "-c", script], { encoding: "utf8" });

    const cfgPath = path.join(hermesDir, "config.yaml");
    fs.writeFileSync(cfgPath, "skills: [unclosed");
    const malformed = runHermes();
    expect(malformed.status).toBe(2);
    expect(malformed.stdout).toBe("");

    fs.writeFileSync(cfgPath, "- item1\n- item2\n");
    const nonMapping = runHermes();
    expect(nonMapping.status).toBe(2);
    expect(nonMapping.stdout).toBe("");

    const linkTarget = path.join(root, "real-config.yaml");
    fs.writeFileSync(linkTarget, "skills:\n  disabled: []\n");
    fs.unlinkSync(cfgPath);
    fs.symlinkSync(linkTarget, cfgPath);
    const symlinked = runHermes();
    expect(symlinked.status).toBe(2);
    expect(symlinked.stdout).toBe("");
  });

  it("fails Hermes inspection when .bundled_manifest is malformed, non-object, or symlinked", () => {
    const root = makeSandboxRoot();
    const hermesSkillsDir = path.join(root, ".hermes", "skills");
    fs.mkdirSync(hermesSkillsDir, { recursive: true });
    const script = buildAgentToolingInspectCommand("hermes", root).at(-1)!;
    const uvAvailable =
      spawnSync("uv", ["--version"], { encoding: "utf8", timeout: 5_000 }).status === 0;
    const runHermes = () =>
      uvAvailable
        ? spawnSync("uv", ["run", "--with", "pyyaml", "python3", "-I", "-c", script], {
            encoding: "utf8",
          })
        : spawnSync("python3", ["-I", "-c", script], { encoding: "utf8" });

    const bmanPath = path.join(hermesSkillsDir, ".bundled_manifest");
    fs.writeFileSync(bmanPath, "{ bad json");
    const malformed = runHermes();
    expect(malformed.status).toBe(2);
    expect(malformed.stdout).toBe("");

    fs.writeFileSync(bmanPath, "[]");
    const nonObject = runHermes();
    expect(nonObject.status).toBe(2);
    expect(nonObject.stdout).toBe("");

    const linkTarget = path.join(root, "outside-manifest.json");
    fs.writeFileSync(linkTarget, "{}");
    fs.unlinkSync(bmanPath);
    fs.symlinkSync(linkTarget, bmanPath);
    const symlinked = runHermes();
    expect(symlinked.status).toBe(2);
    expect(symlinked.stdout).toBe("");

    fs.unlinkSync(bmanPath);
    fs.writeFileSync(bmanPath, "not a valid manifest line!\n");
    const badText = runHermes();
    expect(badText.status).toBe(2);
    expect(badText.stdout).toBe("");
  });

  it("parses Hermes v1/v2 line-based .bundled_manifest entries (name and name:hash)", () => {
    const root = makeSandboxRoot();
    const hermesDir = path.join(root, ".hermes");
    const bundledV2 = path.join(hermesDir, "skills", "apple-notes");
    const bundledV1 = path.join(hermesDir, "skills", "legacy-bundled");
    const userDir = path.join(hermesDir, "skills", "custom-skill");
    fs.mkdirSync(bundledV2, { recursive: true });
    fs.mkdirSync(bundledV1, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(bundledV2, "SKILL.md"), "---\nname: apple-notes\n---\n");
    fs.writeFileSync(path.join(bundledV1, "SKILL.md"), "---\nname: legacy-bundled\n---\n");
    fs.writeFileSync(path.join(userDir, "SKILL.md"), "---\nname: custom-skill\n---\n");
    fs.writeFileSync(
      path.join(hermesDir, "skills", ".bundled_manifest"),
      "apple-notes:0123456789abcdef\nlegacy-bundled\n",
    );
    fs.writeFileSync(
      path.join(hermesDir, "config.yaml"),
      "skills:\n  disabled:\n    - apple-notes\n",
    );

    const command = buildAgentToolingInspectCommand("hermes", root);
    const stdout = runPythonInspect(command.at(-1)!);
    const parsed = parseAgentToolingInspectOutput("hermes", stdout);
    expect(parsed.skills).toEqual({
      enabledSkills: [{ name: "custom-skill", path: userDir, files: ["SKILL.md"] }],
      configuredFolders: [],
      unresolvedDirectories: [],
      disabledSkills: [],
      bundled: { exclude: ["apple-notes"] },
    });
  });
});
