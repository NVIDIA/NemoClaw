// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAgentToolingInspectCommand,
  emptyObservedAgentTooling,
  parseAgentToolingInspectOutput,
} from "./live-export-agent-tooling-scripts";
import { observeLiveAgentTooling } from "./live-export-agent-tooling";
import * as sandboxCommandSdk from "../openshell/sandbox-command-sdk";
import * as sanitizedCapture from "../openshell/sanitized-capture";

const tempDirs: string[] = [];
const hasUv = spawnSync("uv", ["--version"], { stdio: "ignore" }).status === 0;

function runPythonInspect(pythonCode: string, withPyYaml = false): string {
  return hasUv
    ? execFileSync(
        "uv",
        ["run", ...(withPyYaml ? ["--with", "pyyaml"] : []), "python3", "-I", "-c", pythonCode],
        { encoding: "utf8" },
      )
    : execFileSync("python3", ["-I", "-c", pythonCode], { encoding: "utf8" });
}

function makeSandboxRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-tooling-inspect-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("live-export-agent-tooling sandbox inspection scripts (#15306)", () => {
  it("inspects OpenClaw skills, MCP transports, tool settings, and plugins without leaking secrets", () => {
    const root = makeSandboxRoot();
    const openclawDir = path.join(root, ".openclaw");
    const skillDir = path.join(openclawDir, "workspace", "skills", "summarize");
    const disabledDir = path.join(openclawDir, "workspace", "skills", "draft");
    const extraSkillDir = path.join(root, "shared-skills");
    const localScript = path.join(root, "mcp-local.mjs");
    fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    fs.mkdirSync(disabledDir, { recursive: true });
    fs.mkdirSync(extraSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: summarize-docs\ndescription: Summarize files\n---\nSecret content: sk-secret-file-body-1234567890abcdef\n",
    );
    fs.writeFileSync(path.join(skillDir, "scripts", "run.mjs"), "console.log('ok');\n");
    fs.writeFileSync(path.join(disabledDir, "SKILL.md"), "---\nname: draft\n---\n");
    fs.writeFileSync(localScript, "console.log('mcp');\n");

    const secretToken = "sk-openclaw-secret-canary-0123456789abcdef";
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({
        skills: {
          allowBundled: ["github"],
          entries: { draft: { enabled: false } },
          load: { extraDirs: [extraSkillDir, `${root}/missing-dir`, "~/relative-skills"] },
        },
        mcp: {
          servers: {
            bookings: {
              transport: "streamable-http",
              url: "https://bookings.example.com/mcp?tenant=acme&version=2",
              headers: {
                Authorization: "Bearer openshell:resolve:env:v2_BOOKINGS_API_KEY",
                "X-Trace": "enabled",
              },
            },
            opaqueCustomHdr: {
              transport: "streamable-http",
              url: "https://api.example.com/mcp",
              headers: {
                "X-Vendor-Gate": "opaque-custom-val-9f8e7d6c5b4a",
              },
            },
            literalAuth: {
              transport: "sse",
              url: "https://sse.example.com/events",
              headers: {
                Authorization: `Bearer ${secretToken}`,
              },
            },
            embeddedUrl: {
              transport: "streamable-http",
              url: `https://user:${secretToken}@leak.example.com/mcp?api_key=${secretToken}`,
            },
            secondTemplate: {
              transport: "streamable-http",
              url: "https://api.example.com/mcp",
              headers: {
                Authorization: "Bearer ${FIRST_KEY}",
                "X-Extra": "${UNRELATED_TOKEN}",
              },
            },
            localStdio: {
              transport: "stdio",
              command: process.execPath,
              args: [localScript, `${root}/missing.db`],
              env: {
                SAFE_MODE: "1",
                VENDOR_CFG: "vendor-short-cred-9x",
                MCP_API_KEY: secretToken,
              },
            },
          },
        },
        tools: {
          alsoAllow: ["bundle-mcp"],
          web: { fetch: { enabled: true } },
          toolSearch: false,
          codeMode: true,
          exec: { notifyOnExit: false },
          allow: ["read"],
          deny: ["browser"],
          experimentalCustom: true,
        },
        plugins: {
          entries: {
            bonjour: { enabled: false },
            nemoclaw: { enabled: true },
            "diagnostics-otel": { enabled: false },
            "memory-core": { config: { dreaming: { enabled: false } } },
            "custom-ext": { enabled: true },
          },
          installs: {
            brave: {},
            "installed-ext": {},
          },
          load: { paths: [`${root}/ext-folder`] },
        },
      }),
    );

    const command = buildAgentToolingInspectCommand("openclaw", root);
    const stdout = execFileSync(command[0]!, command.slice(1), { encoding: "utf8" });
    expect(stdout).not.toContain(secretToken);
    expect(stdout).not.toContain("sk-secret-file-body");
    expect(stdout).not.toContain("opaque-custom-val-9f8e7d6c5b4a");
    expect(stdout).not.toContain("vendor-short-cred-9x");

    const parsed = parseAgentToolingInspectOutput("openclaw", stdout);
    expect(parsed.skills).toEqual({
      enabledSkills: [
        {
          name: "summarize-docs",
          path: skillDir,
          files: ["SKILL.md", "scripts/run.mjs"],
        },
      ],
      configuredFolders: [extraSkillDir],
      unresolvedDirectories: [
        {
          field: "skills.load.extraDirs",
          path: `${root}/missing-dir`,
          reason: "directory is missing or a symbolic link in the source sandbox",
        },
        {
          field: "skills.load.extraDirs",
          path: "~/relative-skills",
          reason: "Fabric requires an absolute sandbox path without ~ or variable expansion",
        },
      ],
      disabledSkills: [{ field: "skills.entries.draft", name: "draft" }],
      bundled: { include: ["github"] },
    });

    const bookings = parsed.mcpServers.find((s) => s.name === "bookings");
    expect(bookings).toMatchObject({
      kind: "remote",
      url: "https://bookings.example.com/mcp?tenant=acme&version=2",
      credentialEnv: "BOOKINGS_API_KEY",
      credentialOrigin: "openshell-placeholder",
      authStyle: "bearer",
      headerName: "Authorization",
      safeCustomHeaders: { "X-Trace": "enabled" },
    });

    const opaqueCustomHdr = parsed.mcpServers.find((s) => s.name === "opaqueCustomHdr");
    expect(opaqueCustomHdr).toMatchObject({
      kind: "remote",
      safeCustomHeaders: {},
      literalSecretHeaderCount: 1,
    });

    const literalAuth = parsed.mcpServers.find((s) => s.name === "literalAuth");
    expect(literalAuth).toMatchObject({
      kind: "remote",
      literalSecretHeaderCount: 1,
      safeCustomHeaders: {},
    });

    const embeddedUrl = parsed.mcpServers.find((s) => s.name === "embeddedUrl");
    expect(embeddedUrl).toMatchObject({
      kind: "remote",
      url: "https://leak.example.com/mcp",
      embeddedCredentials: true,
    });

    const secondTemplate = parsed.mcpServers.find((s) => s.name === "secondTemplate");
    expect(secondTemplate).toMatchObject({
      kind: "remote",
      safeCustomHeaders: {},
      unverifiedTemplateHeader: true,
    });

    const localStdio = parsed.mcpServers.find((s) => s.name === "localStdio");
    expect(localStdio).toMatchObject({
      kind: "stdio",
      command: process.execPath,
      args: [localScript, `${root}/missing.db`],
      safeEnv: { SAFE_MODE: "1" },
      secretEnvCount: 2,
      missingFiles: [`${root}/missing.db`],
    });

    expect(parsed.toolSettings).toMatchObject({
      enabledTools: ["read"],
      blockedTools: ["browser"],
      openclawCodeMode: true,
      openclawNotifyOnExit: false,
      memoryCoreDreaming: false,
      omittedToolSettings: [
        {
          field: "tools.alsoAllow",
          reason:
            "nvidia.fabric.openclaw does not accept tools.alsoAllow; configure MCP servers under agent.mcp.servers (exposure: harness_native) or list allowed tools in agent.tools.enabled on the destination deployment.",
        },
        {
          field: "tools.experimentalCustom",
          reason: "the selected Fabric adapter schema does not accept this native tool setting.",
        },
        {
          field: "tools.web",
          reason:
            "nvidia.fabric.openclaw does not accept tools.web; managed Brave or Tavily search exports via spec.integrations and the OpenClaw search plugin volume, and custom tools.web.fetch or search overrides require destination image configuration.",
        },
      ],
    });
    expect(parsed.toolSettings.omittedPlugins.map((p) => p.id)).toEqual([
      "custom-ext",
      "installed-ext",
      `${root}/ext-folder`,
    ]);
  });

  it("inspects Hermes skills (excluding bundled copies), MCP servers, and plugins via uv python", () => {
    const root = makeSandboxRoot();
    const hermesDir = path.join(root, ".hermes");
    const bundledSkill = path.join(hermesDir, "skills", "hermes-agent");
    const bundledExcluded = path.join(hermesDir, "skills", "apple-notes");
    const userSkill = path.join(hermesDir, "skills", "custom-research");
    const pluginDir = path.join(hermesDir, "plugins", "my-hermes-plugin");
    fs.mkdirSync(bundledSkill, { recursive: true });
    fs.mkdirSync(bundledExcluded, { recursive: true });
    fs.mkdirSync(userSkill, { recursive: true });
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(bundledSkill, "SKILL.md"), "---\nname: hermes-agent\n---\n");
    fs.writeFileSync(path.join(bundledExcluded, "SKILL.md"), "---\nname: apple-notes\n---\n");
    fs.writeFileSync(path.join(userSkill, "SKILL.md"), "---\nname: custom-research\n---\n");
    fs.writeFileSync(
      path.join(hermesDir, "skills", ".bundled_manifest"),
      JSON.stringify({
        "hermes-agent/SKILL.md": "abc",
        "apple-notes/SKILL.md": "def",
      }),
    );
    fs.writeFileSync(
      path.join(hermesDir, "config.yaml"),
      [
        "agent:",
        "  disabled_toolsets:",
        "    - vision",
        "skills:",
        "  disabled:",
        "    - apple-notes",
        "plugins:",
        "  enabled:",
        "    - nemoclaw",
        "    - security-guidance",
        "  isolation: host",
        "  load_timeout_seconds: 20",
        "mcp_servers:",
        "  docs:",
        "    url: https://docs.example.com/mcp",
        "    headers:",
        "      Authorization: Bearer ${DOCS_MCP_KEY}",
      ].join("\n"),
    );

    const command = buildAgentToolingInspectCommand("hermes", root);
    const pythonCode = command[4]!;
    const stdout = runPythonInspect(pythonCode, true);
    const parsed = parseAgentToolingInspectOutput("hermes", stdout);

    expect(parsed.skills.enabledSkills).toEqual([
      { name: "custom-research", path: userSkill, files: ["SKILL.md"] },
    ]);
    expect(parsed.skills.bundled).toEqual({ exclude: ["apple-notes"] });
    expect(parsed.mcpServers).toEqual([
      {
        kind: "remote",
        name: "docs",
        sourceField: "mcp_servers.docs",
        sourceKind: "native",
        enabled: true,
        transport: "",
        url: "https://docs.example.com/mcp",
        credentialEnv: "DOCS_MCP_KEY",
        credentialOrigin: "env-template",
        authStyle: "bearer",
        headerName: "Authorization",
        safeCustomHeaders: {},
        literalSecretHeaderCount: 0,
        oauthConfigured: false,
      },
    ]);
    expect(parsed.toolSettings.blockedTools).toEqual(["vision"]);
    expect(parsed.toolSettings.hermesPluginControls).toEqual({
      isolation: "host",
      load_timeout_seconds: 20,
    });
    expect(parsed.toolSettings.omittedPlugins.map((p) => p.id)).toEqual([
      "my-hermes-plugin",
      "security-guidance",
    ]);
  });

  it("inspects Deep Agents skills and detects native vs legacy MCP conflicts via uv python", () => {
    const root = makeSandboxRoot();
    const dcodeDir = path.join(root, ".deepagents");
    const skillDir = path.join(dcodeDir, "agent", "skills", "code-audit");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: code-audit\n---\n");
    fs.writeFileSync(
      path.join(dcodeDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          kb: {
            type: "http",
            url: "https://kb.example.com/mcp",
            headers: { Authorization: "Bearer openshell:resolve:env:KB_API_KEY" },
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(dcodeDir, ".nemoclaw-mcp.json"),
      JSON.stringify({
        mcpServers: {
          kb: {
            type: "http",
            url: "https://old-kb.example.com/mcp",
          },
        },
      }),
    );

    const command = buildAgentToolingInspectCommand("langchain-deepagents-code", root);
    const pythonCode = command[4]!;
    const stdout = runPythonInspect(pythonCode);
    const parsed = parseAgentToolingInspectOutput("langchain-deepagents-code", stdout);

    expect(parsed.skills.enabledSkills).toEqual([
      { name: "code-audit", path: skillDir, files: ["SKILL.md"] },
    ]);
    expect(parsed.legacyMcpConflict).toBe("kb");
    expect(parsed.mcpServers).toHaveLength(1);
    expect(parsed.mcpServers[0]).toMatchObject({
      kind: "remote",
      name: "kb",
      credentialEnv: "KB_API_KEY",
      credentialOrigin: "openshell-placeholder",
    });
  });

  it("refuses export without YAML output when workspace/config/mcporter.json and .mcp.json define the same MCP server name", async () => {
    const root = makeSandboxRoot();
    const openclawDir = path.join(root, ".openclaw");
    const mcporterDir = path.join(openclawDir, "workspace", "config");
    fs.mkdirSync(mcporterDir, { recursive: true });
    fs.writeFileSync(path.join(openclawDir, "openclaw.json"), JSON.stringify({}));
    fs.writeFileSync(
      path.join(mcporterDir, "mcporter.json"),
      JSON.stringify({
        mcpServers: {
          shared: {
            transport: "streamable-http",
            url: "https://api.example.com/mcp-one",
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(openclawDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: {
            transport: "streamable-http",
            url: "https://api.example.com/mcp-two",
          },
        },
      }),
    );

    const command = buildAgentToolingInspectCommand("openclaw", root);
    const stdout = execFileSync(command[0]!, command.slice(1), { encoding: "utf8" });
    const parsed = parseAgentToolingInspectOutput("openclaw", stdout);
    expect(parsed.legacyMcpConflict).toBe("shared");
    expect(parsed.mcpServers).toHaveLength(1);

    const { exportSnapshots } = await import("../../actions/config/export-test-fixture");
    const { snapshot } = await import("../../domain/config/export-source-test-fixture");
    const exported = await exportSnapshots([{ ...snapshot(), agentTooling: parsed }], {
      kind: "file",
      outputPath: path.join(root, "refused-duplicate-legacy.yaml"),
      force: true,
    });
    expect(exported.outcome.ok).toBe(false);
    expect(exported.writeStdout).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, "refused-duplicate-legacy.yaml"))).toBe(false);
  });

  it("rejects Host: ${MCP_TOKEN} as a credential binding and omits the token reference from YAML", async () => {
    const root = makeSandboxRoot();
    const openclawDir = path.join(root, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({
        mcp: {
          servers: {
            hostPlaceholder: {
              transport: "streamable-http",
              url: "https://api.example.com/mcp",
              headers: { Host: "${MCP_TOKEN}" },
            },
          },
        },
      }),
    );

    const command = buildAgentToolingInspectCommand("openclaw", root);
    const stdout = execFileSync(command[0]!, command.slice(1), { encoding: "utf8" });
    const parsed = parseAgentToolingInspectOutput("openclaw", stdout);
    expect(parsed.mcpServers[0]).toMatchObject({
      kind: "remote",
      name: "hostPlaceholder",
      safeCustomHeaders: {},
      unverifiedTemplateHeader: true,
    });
    expect(parsed.mcpServers[0]).not.toHaveProperty("credentialEnv");

    const { exportSnapshots } = await import("../../actions/config/export-test-fixture");
    const { snapshot } = await import("../../domain/config/export-source-test-fixture");
    const exported = await exportSnapshots([{ ...snapshot(), agentTooling: parsed }]);
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    expect(raw).not.toContain("MCP_TOKEN");
    expect(raw).toContain("# omitted mcp.servers.hostPlaceholder ");
  });

  it("retains a required non-secret query parameter from sandbox inspection through exported YAML", async () => {
    const root = makeSandboxRoot();
    const openclawDir = path.join(root, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({
        mcp: {
          servers: {
            tenantDocs: {
              transport: "streamable-http",
              url: "https://api.example.com/mcp?tenant=acme&version=2",
              headers: { Authorization: "Bearer ${TENANT_DOCS_KEY}" },
            },
          },
        },
      }),
    );

    const command = buildAgentToolingInspectCommand("openclaw", root);
    const stdout = execFileSync(command[0]!, command.slice(1), { encoding: "utf8" });
    const parsed = parseAgentToolingInspectOutput("openclaw", stdout);
    expect(parsed.mcpServers[0]).toMatchObject({
      kind: "remote",
      url: "https://api.example.com/mcp?tenant=acme&version=2",
    });

    const { exportSnapshots } = await import("../../actions/config/export-test-fixture");
    const { snapshot } = await import("../../domain/config/export-source-test-fixture");
    const exported = await exportSnapshots([{ ...snapshot(), agentTooling: parsed }]);
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    expect(raw).toContain("https://api.example.com/mcp?tenant=acme&version=2");
  });

  it("aborts a stalled SDK tooling stream on signal expiry and fails export without YAML output", async () => {
    const originalCreate = sandboxCommandSdk.createSdkOpenShellSandboxCommandExecutor;
    const stalledStream = () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<never>(() => {}),
        return: async () => ({ done: true as const, value: undefined }),
      }),
    });
    const sdkSpy = vi
      .spyOn(sandboxCommandSdk, "createSdkOpenShellSandboxCommandExecutor")
      .mockImplementation((deps) =>
        originalCreate({
          ...deps,
          connect: async () => ({ sandbox: { execStream: stalledStream } }),
        }),
      );
    const cliAsyncSpy = vi.spyOn(sanitizedCapture, "captureSanitizedResolvedOpenshellAsync");
    const cliSyncSpy = vi.spyOn(sanitizedCapture, "captureSanitizedResolvedOpenshell");

    try {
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

      const { observeStableExportSource } =
        await import("../../actions/config/observe-export-source");
      const { runConfigExport } = await import("../../actions/config/export");
      const { parseNemoClawConfigDocumentName, parseNemoClawConfigDocumentUid } =
        await import("../../config/model");
      const publish = vi.fn();
      const writeStdout = vi.fn();
      const reader = {
        read: async (sandboxName: string) =>
          observeLiveAgentTooling({
            sandboxName,
            gatewayName: "nemoclaw",
            agent: "openclaw",
            signal: AbortSignal.timeout(25),
          }).then(
            () => {
              throw new Error("expected stalled SDK stream to fail");
            },
            () => ({ kind: "read-failed" as const, stage: "agent-tooling" as const }),
          ),
      };
      const outcome = await runConfigExport(
        {
          sandboxName: "alpha",
          documentName: parseNemoClawConfigDocumentName("alpha"),
          target: { kind: "file", outputPath: "/tmp/refused-stalled-sdk.yaml", force: true },
        },
        {
          observe: (name) => observeStableExportSource(name, reader),
          createDocumentUid: () =>
            parseNemoClawConfigDocumentUid("123e4567-e89b-42d3-a456-426614174000"),
          publish,
          writeStdout,
        },
      );
      expect(outcome.ok).toBe(false);
      expect(cliAsyncSpy).not.toHaveBeenCalled();
      expect(cliSyncSpy).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(writeStdout).not.toHaveBeenCalled();
      expect(outcome).toEqual({
        ok: false,
        failure: {
          kind: "observation",
          attempts: 1,
          findings: [
            {
              field: "source.live",
              category: "live-verification-failed",
              diagnostic:
                "The live agent skills, MCP, and tool configuration could not be read or verified.",
            },
          ],
        },
      });
    } finally {
      sdkSpy.mockRestore();
      cliAsyncSpy.mockRestore();
      cliSyncSpy.mockRestore();
    }
  });

  it("does not start CLI fallback after signal expiry when SDK reports unavailable and writes no YAML", async () => {
    const root = makeSandboxRoot();
    const outputPath = path.join(root, "refused-expired-cli-fallback.yaml");
    const release = vi.fn();
    const sdkSpy = vi
      .spyOn(sandboxCommandSdk, "createSdkOpenShellSandboxCommandExecutor")
      .mockImplementation(() => ({
        runStreaming: async (request) => {
          await new Promise<void>((resolve) => {
            request.signal?.aborted
              ? resolve()
              : request.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return {
            outcome: {
              kind: "failed",
              error: { kind: "unavailable", message: "sdk unavailable after deadline" },
            },
            release,
          };
        },
      }));
    const cliAsyncSpy = vi.spyOn(sanitizedCapture, "captureSanitizedResolvedOpenshellAsync");
    const cliSyncSpy = vi.spyOn(sanitizedCapture, "captureSanitizedResolvedOpenshell");

    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 15);
      await expect(
        observeLiveAgentTooling({
          sandboxName: "alpha",
          gatewayName: "nemoclaw",
          agent: "openclaw",
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      expect(release).toHaveBeenCalledTimes(1);
      expect(cliAsyncSpy).not.toHaveBeenCalled();
      expect(cliSyncSpy).not.toHaveBeenCalled();

      const { observeStableExportSource } =
        await import("../../actions/config/observe-export-source");
      const { runConfigExport } = await import("../../actions/config/export");
      const { publishExportFile } = await import("../fs/config-export-file");
      const { parseNemoClawConfigDocumentName, parseNemoClawConfigDocumentUid } =
        await import("../../config/model");
      const publish = vi.fn(publishExportFile);
      const writeStdout = vi.fn();
      const reader = {
        read: async (sandboxName: string) =>
          observeLiveAgentTooling({
            sandboxName,
            gatewayName: "nemoclaw",
            agent: "openclaw",
            signal: AbortSignal.timeout(15),
          }).then(
            () => {
              throw new Error("expected expired SDK-unavailable inspection to fail");
            },
            () => ({ kind: "read-failed" as const, stage: "agent-tooling" as const }),
          ),
      };
      const outcome = await runConfigExport(
        {
          sandboxName: "alpha",
          documentName: parseNemoClawConfigDocumentName("alpha"),
          target: { kind: "file", outputPath, force: true },
        },
        {
          observe: (name) => observeStableExportSource(name, reader),
          createDocumentUid: () =>
            parseNemoClawConfigDocumentUid("123e4567-e89b-42d3-a456-426614174000"),
          publish,
          writeStdout,
        },
      );
      expect(outcome.ok).toBe(false);
      expect(release).toHaveBeenCalledTimes(2);
      expect(cliAsyncSpy).not.toHaveBeenCalled();
      expect(cliSyncSpy).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(writeStdout).not.toHaveBeenCalled();
      expect(fs.existsSync(outputPath)).toBe(false);
      expect(outcome).toEqual({
        ok: false,
        failure: {
          kind: "observation",
          attempts: 1,
          findings: [
            {
              field: "source.live",
              category: "live-verification-failed",
              diagnostic:
                "The live agent skills, MCP, and tool configuration could not be read or verified.",
            },
          ],
        },
      });
    } finally {
      sdkSpy.mockRestore();
      cliAsyncSpy.mockRestore();
      cliSyncSpy.mockRestore();
    }
  });

  it("executes SDK streaming inspection and bounds CLI fallback to the remaining signal deadline", async () => {
    const emptyJson = JSON.stringify({
      skills: {
        enabledSkills: [],
        configuredFolders: [],
        unresolvedDirectories: [],
        disabledSkills: [],
      },
      mcpServers: [],
      rawTools: { blockedTools: [], extraToolKeys: [] },
      rawPlugins: {},
    });

    const release = vi.fn();
    const sdkSpy = vi
      .spyOn(sandboxCommandSdk, "createSdkOpenShellSandboxCommandExecutor")
      .mockImplementationOnce((deps) => ({
        runStreaming: async () => {
          deps?.stdout?.(Buffer.from(emptyJson, "utf8"));
          return { outcome: { kind: "completed", exitCode: 0 }, release };
        },
      }))
      .mockImplementationOnce(() => ({
        runStreaming: async () => ({
          outcome: { kind: "failed", error: { kind: "unavailable", message: "missing sdk" } },
          release,
        }),
      }))
      .mockImplementationOnce(() => ({
        runStreaming: async () => ({
          outcome: { kind: "failed", error: { kind: "unavailable", message: "missing sdk" } },
          release,
        }),
      }));
    const cliAsyncSpy = vi
      .spyOn(sanitizedCapture, "captureSanitizedResolvedOpenshellAsync")
      .mockResolvedValueOnce({ status: 0, output: emptyJson, stdout: emptyJson, stderr: "" })
      .mockImplementationOnce(() => new Promise<never>(() => {}));
    const cliSyncSpy = vi.spyOn(sanitizedCapture, "captureSanitizedResolvedOpenshell");

    try {
      const first = await observeLiveAgentTooling({
        sandboxName: "alpha",
        gatewayName: "nemoclaw",
        agent: "openclaw",
        signal: AbortSignal.timeout(5_000),
      });
      expect(first).toEqual(emptyObservedAgentTooling());
      expect(cliAsyncSpy).not.toHaveBeenCalled();
      expect(cliSyncSpy).not.toHaveBeenCalled();

      const nearDeadlineSignal = AbortSignal.timeout(4_800);
      const second = await observeLiveAgentTooling({
        sandboxName: "alpha",
        gatewayName: "nemoclaw",
        agent: "hermes",
        signal: nearDeadlineSignal,
        deadlineMs: Date.now() + 4_800,
      });
      expect(second).toEqual(emptyObservedAgentTooling());
      expect(cliAsyncSpy).toHaveBeenCalledTimes(1);
      expect(cliSyncSpy).not.toHaveBeenCalled();
      const [fallbackArgs, fallbackOpts] = cliAsyncSpy.mock.calls[0]!;
      const timeoutFlagIndex = fallbackArgs.indexOf("--timeout");
      expect(Number(fallbackArgs[timeoutFlagIndex + 1])).toBeLessThanOrEqual(5);
      expect(Number(fallbackArgs[timeoutFlagIndex + 1])).toBeGreaterThanOrEqual(1);
      expect(fallbackOpts.timeout).toBeLessThanOrEqual(4_800);
      expect(fallbackOpts.timeout).toBeGreaterThan(0);
      expect(fallbackOpts.signal).toBe(nearDeadlineSignal);

      const abortInFlight = new AbortController();
      setTimeout(() => abortInFlight.abort(), 20);
      await expect(
        observeLiveAgentTooling({
          sandboxName: "alpha",
          gatewayName: "nemoclaw",
          agent: "hermes",
          signal: abortInFlight.signal,
          deadlineMs: Date.now() + 2_000,
        }),
      ).rejects.toThrow("The live agent tooling CLI fallback timed out or was cancelled.");
      expect(cliAsyncSpy).toHaveBeenCalledTimes(2);
      expect(cliSyncSpy).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(3);
    } finally {
      sdkSpy.mockRestore();
      cliAsyncSpy.mockRestore();
      cliSyncSpy.mockRestore();
    }
  });

  it("enforces identical MCP header, environment, and query policy across host and all agent collectors", async () => {
    const {
      hasCredentialBearingMcpUrl,
      isAllowedMcpCredentialHeaderName,
      isProvenSafeMcpLiteralHeader,
      isProvenSafeMcpQueryEntry,
      isProvenSafeMcpStdioArg,
      isProvenSafeMcpStdioEnv,
    } = await import("../../domain/mcp-credential-target");

    const canarySecret = `sk-${"0".repeat(20)}`;
    const splitArgCanary = `split-${"1".repeat(16)}`;
    const positionalCanary = `poscred-${"2".repeat(16)}`;
    expect([
      isAllowedMcpCredentialHeaderName("Authorization", "bearer"),
      isAllowedMcpCredentialHeaderName("X-Api-Key", "header"),
      isAllowedMcpCredentialHeaderName("X-Api-Key", "bearer"),
      isAllowedMcpCredentialHeaderName("Host", "header"),
      isProvenSafeMcpLiteralHeader("X-Trace", "enabled"),
      isProvenSafeMcpLiteralHeader("X-Vendor-Gate", "opaque-custom-val-9f8e7d6c5b4a"),
      isProvenSafeMcpStdioEnv("SAFE_MODE", "1"),
      isProvenSafeMcpStdioEnv("MCP_API_KEY", canarySecret),
      isProvenSafeMcpStdioEnv("TZ", "opaque_secret_value_123456"),
      isProvenSafeMcpStdioArg("/sandbox/notes.sqlite"),
      isProvenSafeMcpStdioArg("--mode=readonly"),
      isProvenSafeMcpStdioArg(positionalCanary),
      isProvenSafeMcpStdioArg("--api-key"),
      isProvenSafeMcpQueryEntry("tenant", "acme"),
      isProvenSafeMcpQueryEntry("api_key", "leak123"),
      isProvenSafeMcpQueryEntry("tenant", "opaque_secret_value_123456"),
      hasCredentialBearingMcpUrl("https://mcp.example.com/v1?tenant=acme&version=2"),
      hasCredentialBearingMcpUrl("https://mcp.example.com/v1?tenant=acme&api_key=leak123"),
    ]).toEqual([
      true,
      true,
      false,
      false,
      true,
      false,
      true,
      false,
      false,
      true,
      true,
      false,
      false,
      true,
      false,
      false,
      false,
      true,
    ]);

    const root = makeSandboxRoot();
    const localCmd = process.execPath;
    const parityServers = {
      bearerAuthOk: {
        transport: "streamable-http",
        url: "https://mcp.example.com/v1?tenant=acme&version=2",
        headers: {
          Authorization: "Bearer ${BOOKINGS_API_KEY}",
          "X-Trace": "enabled",
          "X-Vendor-Gate": "opaque-custom-val-9f8e7d6c5b4a",
        },
      },
      openshellHeaderOk: {
        transport: "sse",
        url: "https://mcp.example.com/events",
        headers: { "X-Api-Key": "openshell:resolve:env:v2_SERVICE_API_KEY" },
      },
      bearerWrongHeaderRejected: {
        transport: "streamable-http",
        url: "https://mcp.example.com/v1",
        headers: { "X-Api-Key": "Bearer ${WRONG_BEARER_HEADER}" },
      },
      hostHeaderTemplateRejected: {
        transport: "streamable-http",
        url: "https://mcp.example.com/v1",
        headers: { Host: "${DISALLOWED_HOST_CRED}" },
      },
      rejectedQueryKey: {
        transport: "streamable-http",
        url: "https://mcp.example.com/v1?tenant=acme&api_key=leak123",
      },
      rejectedQueryOpaqueVal: {
        transport: "streamable-http",
        url: "https://mcp.example.com/v1?tenant=opaque_secret_value_123456",
      },
      stdioEnvAndPublicArg: {
        transport: "stdio",
        command: localCmd,
        args: ["--public-key", "/sandbox/pub.pem", "--mode=readonly", "serve"],
        env: {
          SAFE_MODE: "1",
          LOG_LEVEL: "info",
          MCP_API_KEY: canarySecret,
          UNLISTED_FLAG: "1",
          TZ: "opaque_secret_value_123456",
        },
      },
      stdioPositionalOpaqueRejected: {
        transport: "stdio",
        command: localCmd,
        args: [localCmd, positionalCanary],
        env: { SAFE_MODE: "1" },
      },
      stdioSecretArgRejected: {
        transport: "stdio",
        command: localCmd,
        args: ["--api-key=inline_secret"],
        env: { SAFE_MODE: "1" },
      },
      stdioSplitSecretArgRejected: {
        transport: "stdio",
        command: localCmd,
        args: ["--api-key", splitArgCanary],
        env: { SAFE_MODE: "1" },
      },
    };

    fs.mkdirSync(path.join(root, ".openclaw"), { recursive: true });
    fs.mkdirSync(path.join(root, ".hermes"), { recursive: true });
    fs.mkdirSync(path.join(root, ".deepagents"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".openclaw", "openclaw.json"),
      JSON.stringify({ mcp: { servers: parityServers } }),
    );
    fs.writeFileSync(
      path.join(root, ".hermes", "config.yaml"),
      JSON.stringify({ mcp_servers: parityServers }),
    );
    fs.writeFileSync(
      path.join(root, ".deepagents", ".mcp.json"),
      JSON.stringify({ mcpServers: parityServers }),
    );

    const openclawCmd = buildAgentToolingInspectCommand("openclaw", root);
    const openclawStdout = execFileSync(openclawCmd[0]!, openclawCmd.slice(1), {
      encoding: "utf8",
    });
    const hermesStdout = runPythonInspect(
      buildAgentToolingInspectCommand("hermes", root)[4]!,
      true,
    );
    const deepAgentsStdout = runPythonInspect(
      buildAgentToolingInspectCommand("langchain-deepagents-code", root)[4]!,
    );
    expect(openclawStdout).not.toContain(splitArgCanary);
    expect(hermesStdout).not.toContain(splitArgCanary);
    expect(deepAgentsStdout).not.toContain(splitArgCanary);
    expect(openclawStdout).not.toContain(positionalCanary);
    expect(hermesStdout).not.toContain(positionalCanary);
    expect(deepAgentsStdout).not.toContain(positionalCanary);

    const openclawParsed = parseAgentToolingInspectOutput("openclaw", openclawStdout);
    const hermesParsed = parseAgentToolingInspectOutput("hermes", hermesStdout);
    const deepAgentsParsed = parseAgentToolingInspectOutput(
      "langchain-deepagents-code",
      deepAgentsStdout,
    );

    const stripSourceField = (servers: typeof openclawParsed.mcpServers) =>
      servers.map(({ sourceField: _sourceField, ...rest }) => rest);

    const openclawNormalized = stripSourceField(openclawParsed.mcpServers);
    expect(stripSourceField(hermesParsed.mcpServers)).toEqual(openclawNormalized);
    expect(stripSourceField(deepAgentsParsed.mcpServers)).toEqual(openclawNormalized);
    expect(openclawNormalized).toEqual([
      {
        kind: "remote",
        name: "bearerAuthOk",
        sourceKind: "native",
        enabled: true,
        transport: "streamable-http",
        url: "https://mcp.example.com/v1?tenant=acme&version=2",
        credentialEnv: "BOOKINGS_API_KEY",
        credentialOrigin: "env-template",
        authStyle: "bearer",
        headerName: "Authorization",
        safeCustomHeaders: { "X-Trace": "enabled" },
        literalSecretHeaderCount: 1,
        oauthConfigured: false,
      },
      {
        kind: "remote",
        name: "bearerWrongHeaderRejected",
        sourceKind: "native",
        enabled: true,
        transport: "streamable-http",
        url: "https://mcp.example.com/v1",
        safeCustomHeaders: {},
        unverifiedTemplateHeader: true,
        literalSecretHeaderCount: 0,
        oauthConfigured: false,
      },
      {
        kind: "remote",
        name: "hostHeaderTemplateRejected",
        sourceKind: "native",
        enabled: true,
        transport: "streamable-http",
        url: "https://mcp.example.com/v1",
        safeCustomHeaders: {},
        unverifiedTemplateHeader: true,
        literalSecretHeaderCount: 0,
        oauthConfigured: false,
      },
      {
        kind: "remote",
        name: "openshellHeaderOk",
        sourceKind: "native",
        enabled: true,
        transport: "sse",
        url: "https://mcp.example.com/events",
        credentialEnv: "SERVICE_API_KEY",
        credentialOrigin: "openshell-placeholder",
        authStyle: "header",
        headerName: "X-Api-Key",
        safeCustomHeaders: {},
        literalSecretHeaderCount: 0,
        oauthConfigured: false,
      },
      {
        kind: "remote",
        name: "rejectedQueryKey",
        sourceKind: "native",
        enabled: true,
        transport: "streamable-http",
        url: "https://mcp.example.com/v1",
        embeddedCredentials: true,
        safeCustomHeaders: {},
        literalSecretHeaderCount: 0,
        oauthConfigured: false,
      },
      {
        kind: "remote",
        name: "rejectedQueryOpaqueVal",
        sourceKind: "native",
        enabled: true,
        transport: "streamable-http",
        url: "https://mcp.example.com/v1",
        embeddedCredentials: true,
        safeCustomHeaders: {},
        literalSecretHeaderCount: 0,
        oauthConfigured: false,
      },
      {
        kind: "stdio",
        name: "stdioEnvAndPublicArg",
        sourceKind: "native",
        enabled: true,
        command: localCmd,
        args: ["--public-key", "/sandbox/pub.pem", "--mode=readonly", "serve"],
        safeEnv: { LOG_LEVEL: "info", SAFE_MODE: "1" },
        secretEnvCount: 3,
        requiredFiles: ["/sandbox/pub.pem", localCmd].sort(),
        missingFiles: ["/sandbox/pub.pem"],
      },
      {
        kind: "stdio",
        name: "stdioPositionalOpaqueRejected",
        sourceKind: "native",
        enabled: true,
        command: localCmd,
        args: [],
        embeddedSecretArg: true,
        safeEnv: { SAFE_MODE: "1" },
        secretEnvCount: 0,
        requiredFiles: [localCmd],
        missingFiles: [],
      },
      {
        kind: "stdio",
        name: "stdioSecretArgRejected",
        sourceKind: "native",
        enabled: true,
        command: localCmd,
        args: [],
        embeddedSecretArg: true,
        safeEnv: { SAFE_MODE: "1" },
        secretEnvCount: 0,
        requiredFiles: [localCmd],
        missingFiles: [],
      },
      {
        kind: "stdio",
        name: "stdioSplitSecretArgRejected",
        sourceKind: "native",
        enabled: true,
        command: localCmd,
        args: [],
        embeddedSecretArg: true,
        safeEnv: { SAFE_MODE: "1" },
        secretEnvCount: 0,
        requiredFiles: [localCmd],
        missingFiles: [],
      },
    ]);

    const { exportSnapshots } = await import("../../actions/config/export-test-fixture");
    const { snapshot } = await import("../../domain/config/export-source-test-fixture");
    const { formatConfigExportFailure } = await import("../../cli/config-export-diagnostics");
    const splitOutputPath = path.join(root, "refused-split-stdio.yaml");
    const splitExported = await exportSnapshots([{ ...snapshot(), agentTooling: openclawParsed }], {
      kind: "file",
      outputPath: splitOutputPath,
      force: true,
    });
    expect(splitExported.outcome.ok).toBe(false);
    expect(splitExported.writeStdout).not.toHaveBeenCalled();
    expect(fs.existsSync(splitOutputPath)).toBe(false);
    expect(JSON.stringify(splitExported.outcome)).not.toContain(splitArgCanary);
    expect(JSON.stringify(splitExported.outcome)).not.toContain(positionalCanary);
    const splitDiag = splitExported.outcome.ok
      ? ""
      : formatConfigExportFailure(splitExported.outcome.failure);
    expect(splitDiag).not.toContain(splitArgCanary);
    expect(splitDiag).not.toContain(positionalCanary);
  });

  it("refuses export without YAML output when an enabled stdio MCP server has neither command nor url", async () => {
    const root = makeSandboxRoot();
    const openclawDir = path.join(root, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({
        mcp: {
          servers: {
            brokenStdio: {
              transport: "stdio",
            },
          },
        },
      }),
    );

    const cmd = buildAgentToolingInspectCommand("openclaw", root);
    const stdout = execFileSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
    const parsed = parseAgentToolingInspectOutput("openclaw", stdout);
    expect(parsed.mcpServers).toEqual([
      expect.objectContaining({
        kind: "stdio",
        name: "brokenStdio",
        enabled: true,
        command: "",
      }),
    ]);

    const { exportSnapshots } = await import("../../actions/config/export-test-fixture");
    const { snapshot } = await import("../../domain/config/export-source-test-fixture");
    const outputPath = path.join(root, "refused-empty-stdio.yaml");
    const exported = await exportSnapshots([{ ...snapshot(), agentTooling: parsed }], {
      kind: "file",
      outputPath,
      force: true,
    });
    expect(exported.outcome.ok).toBe(false);
    expect(exported.writeStdout).not.toHaveBeenCalled();
    expect(fs.existsSync(outputPath)).toBe(false);
  });

  it("refuses export without YAML output when enabled remote MCP entries omit url or use a non-string url", async () => {
    const root = makeSandboxRoot();
    const openclawDir = path.join(root, ".openclaw");
    const hermesDir = path.join(root, ".hermes");
    fs.mkdirSync(openclawDir, { recursive: true });
    fs.mkdirSync(hermesDir, { recursive: true });
    const malformedServers = {
      missingUrl: { transport: "streamable-http" },
      numericUrl: { transport: "sse", url: 12345 },
    };
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({ mcp: { servers: malformedServers } }),
    );
    fs.writeFileSync(
      path.join(hermesDir, "config.yaml"),
      JSON.stringify({ mcp_servers: malformedServers }),
    );

    const openclawCmd = buildAgentToolingInspectCommand("openclaw", root);
    const openclawParsed = parseAgentToolingInspectOutput(
      "openclaw",
      execFileSync(openclawCmd[0]!, openclawCmd.slice(1), { encoding: "utf8" }),
    );
    const hermesParsed = parseAgentToolingInspectOutput(
      "hermes",
      runPythonInspect(buildAgentToolingInspectCommand("hermes", root)[4]!, true),
    );
    expect(openclawParsed.mcpServers).toEqual([
      expect.objectContaining({
        kind: "remote",
        name: "missingUrl",
        sourceField: "mcp.servers.missingUrl",
        url: "<invalid-url>",
      }),
      expect.objectContaining({
        kind: "remote",
        name: "numericUrl",
        sourceField: "mcp.servers.numericUrl",
        url: "<invalid-url>",
      }),
    ]);
    expect(hermesParsed.mcpServers).toEqual([
      expect.objectContaining({
        kind: "remote",
        name: "missingUrl",
        sourceField: "mcp_servers.missingUrl",
        url: "<invalid-url>",
      }),
      expect.objectContaining({
        kind: "remote",
        name: "numericUrl",
        sourceField: "mcp_servers.numericUrl",
        url: "<invalid-url>",
      }),
    ]);

    const { exportSnapshots } = await import("../../actions/config/export-test-fixture");
    const { snapshot } = await import("../../domain/config/export-source-test-fixture");
    const outputPath = path.join(root, "refused-malformed-remote.yaml");
    const exported = await exportSnapshots([{ ...snapshot(), agentTooling: openclawParsed }], {
      kind: "file",
      outputPath,
      force: true,
    });
    expect(exported.outcome.ok).toBe(false);
    expect(exported.writeStdout).not.toHaveBeenCalled();
    expect(fs.existsSync(outputPath)).toBe(false);
    expect(JSON.stringify(exported.outcome)).toContain("mcp.servers.missingUrl");
    expect(JSON.stringify(exported.outcome)).toContain("mcp.servers.numericUrl");
  });

  it("refuses export without YAML output when an enabled stdio MCP server passes an opaque positional credential", async () => {
    const root = makeSandboxRoot();
    const openclawDir = path.join(root, ".openclaw");
    fs.mkdirSync(openclawDir, { recursive: true });
    const positionalSecret = `opaque-positional-${"9".repeat(12)}`;
    fs.writeFileSync(
      path.join(openclawDir, "openclaw.json"),
      JSON.stringify({
        mcp: {
          servers: {
            opaquePositional: {
              transport: "stdio",
              command: process.execPath,
              args: [positionalSecret],
            },
          },
        },
      }),
    );

    const cmd = buildAgentToolingInspectCommand("openclaw", root);
    const stdout = execFileSync(cmd[0]!, cmd.slice(1), { encoding: "utf8" });
    expect(stdout).not.toContain(positionalSecret);
    const parsed = parseAgentToolingInspectOutput("openclaw", stdout);
    expect(parsed.mcpServers).toEqual([
      expect.objectContaining({
        kind: "stdio",
        name: "opaquePositional",
        args: [],
        embeddedSecretArg: true,
      }),
    ]);

    const { exportSnapshots } = await import("../../actions/config/export-test-fixture");
    const { snapshot } = await import("../../domain/config/export-source-test-fixture");
    const outputPath = path.join(root, "refused-positional-stdio.yaml");
    const exported = await exportSnapshots([{ ...snapshot(), agentTooling: parsed }], {
      kind: "file",
      outputPath,
      force: true,
    });
    expect(exported.outcome.ok).toBe(false);
    expect(exported.writeStdout).not.toHaveBeenCalled();
    expect(fs.existsSync(outputPath)).toBe(false);
    expect(JSON.stringify(exported.outcome)).not.toContain(positionalSecret);
  });

  it("redacts credential-bearing stdio commands in Node and Python collectors even when disabled", async () => {
    const root = makeSandboxRoot();
    const cmdSecret = `cmd-secret-${"7".repeat(12)}`;
    const unsafeCommand = `/usr/local/bin/mcp-server --token=${cmdSecret}`;
    fs.mkdirSync(path.join(root, ".openclaw"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".openclaw", "openclaw.json"),
      JSON.stringify({
        mcp: {
          servers: {
            leakedCmd: { transport: "stdio", enabled: false, command: unsafeCommand, args: [] },
          },
        },
      }),
    );
    fs.mkdirSync(path.join(root, ".deepagents"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".deepagents", ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          leakedCmd: { enabled: false, command: unsafeCommand, args: [] },
        },
      }),
    );

    const nodeCmd = buildAgentToolingInspectCommand("openclaw", root);
    const nodeStdout = execFileSync(nodeCmd[0]!, nodeCmd.slice(1), { encoding: "utf8" });
    expect(nodeStdout).not.toContain(cmdSecret);
    expect(parseAgentToolingInspectOutput("openclaw", nodeStdout).mcpServers).toEqual([
      expect.objectContaining({
        kind: "stdio",
        name: "leakedCmd",
        enabled: false,
        command: "<unsafe-command>",
        embeddedSecretArg: true,
      }),
    ]);

    const pyCmd = buildAgentToolingInspectCommand("langchain-deepagents-code", root);
    const pyStdout = execFileSync(pyCmd[0]!, pyCmd.slice(1), { encoding: "utf8" });
    expect(pyStdout).not.toContain(cmdSecret);
    expect(
      parseAgentToolingInspectOutput("langchain-deepagents-code", pyStdout).mcpServers,
    ).toEqual([
      expect.objectContaining({
        kind: "stdio",
        name: "leakedCmd",
        enabled: false,
        command: "<unsafe-command>",
        embeddedSecretArg: true,
      }),
    ]);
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
    const stdout = runPythonInspect(command.at(-1)!, true);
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
