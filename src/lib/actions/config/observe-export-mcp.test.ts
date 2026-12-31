// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import { V1_CONFIGURING_MCP_SERVERS_URL } from "../../domain/config/export-tooling-evidence";
import { MCP_BRIDGE_ALLOWED_METHODS } from "../sandbox/mcp-bridge-policy-render";
import type { SandboxEntry } from "../../state/registry/types";

const mocks = vi.hoisted(() => ({
  inspectAgentMcpSources: vi.fn(),
  joinMcpEntriesToOpenShell: vi.fn(),
  getMcpProviderInspectionRuntimeSelection: vi.fn(),
}));

vi.mock("../sandbox/mcp-bridge-source", () => ({
  inspectAgentMcpSources: mocks.inspectAgentMcpSources,
  joinMcpEntriesToOpenShell: mocks.joinMcpEntriesToOpenShell,
}));

vi.mock("../sandbox/mcp-bridge-provider", () => ({
  getMcpProviderInspectionRuntimeSelection: mocks.getMcpProviderInspectionRuntimeSelection,
}));

import { observeLiveExportMcp } from "./observe-export-mcp";

function sampleEntry(agent: "openclaw" | "hermes" | "langchain-deepagents-code"): SandboxEntry {
  return {
    name: "alpha",
    agent,
    gatewayName: "nemoclaw",
  } as unknown as SandboxEntry;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getMcpProviderInspectionRuntimeSelection.mockReturnValue({
    gatewayName: "nemoclaw",
    workspace: "default",
  });
});

describe("observeLiveExportMcp", () => {
  it("returns undefined without joining OpenShell when no MCP sources exist", async () => {
    mocks.inspectAgentMcpSources.mockResolvedValue({ native: {}, legacy: {} });

    const observed = await observeLiveExportMcp({
      entry: sampleEntry("openclaw"),
      gatewayName: "nemoclaw",
      policyDocument: YAML.stringify({ version: 1, network_policies: {} }),
      providerNames: [],
      deadlineMs: Date.now() + 30_000,
    });

    expect(observed).toBeUndefined();
    expect(mocks.joinMcpEntriesToOpenShell).not.toHaveBeenCalled();
  });

  it("reuses inspectAgentMcpSources and joinMcpEntriesToOpenShell to separate mcp add bridges from omitted servers", async () => {
    mocks.inspectAgentMcpSources.mockResolvedValue({
      native: {
        github: {
          server: "github",
          agent: "openclaw",
          adapter: "openclaw-config",
          url: "https://api.githubcopilot.com/mcp/",
          env: ["GITHUB_MCP_TOKEN"],
          policyName: "mcp-bridge-github",
          source: "native",
        },
        docs: {
          server: "docs",
          agent: "openclaw",
          adapter: "openclaw-config",
          url: "https://docs.example.com/mcp",
          env: [],
          policyName: "mcp-bridge-docs",
          source: "native",
        },
      },
      legacy: {
        oldbox: {
          server: "oldbox",
          agent: "openclaw",
          adapter: "openclaw-config",
          url: "https://legacy.example.com/mcp",
          env: [],
          policyName: "mcp-bridge-oldbox",
          source: "legacy",
        },
      },
    });
    mocks.joinMcpEntriesToOpenShell.mockResolvedValue({
      github: {
        server: "github",
        agent: "openclaw",
        adapter: "openclaw-config",
        url: "https://api.githubcopilot.com/mcp/",
        env: ["GITHUB_MCP_TOKEN"],
        policyName: "mcp-bridge-github",
        providerName: "alpha-mcp-github",
        providerId: "prov-1",
        allowedIps: ["140.82.114.6"],
        source: "native",
      },
      docs: {
        server: "docs",
        agent: "openclaw",
        adapter: "openclaw-config",
        url: "https://docs.example.com/mcp",
        env: [],
        policyName: "mcp-bridge-docs",
        source: "native",
      },
    });

    const policyDocument = YAML.stringify({
      version: 1,
      network_policies: {
        mcp_bridge_github: {
          name: "mcp_bridge_github",
          endpoints: [
            {
              host: "api.githubcopilot.com",
              port: 443,
              path: "/mcp/",
              protocol: "mcp",
              enforcement: "enforce",
              allowed_ips: ["140.82.114.6"],
              credential_binding: { provider: "alpha-mcp-github" },
              mcp: { max_body_bytes: 131_072 },
              rules: MCP_BRIDGE_ALLOWED_METHODS.map((method) => ({ allow: { method } })),
            },
          ],
          binaries: [{ path: "/usr/local/bin/openclaw" }],
        },
      },
    });

    const observed = await observeLiveExportMcp({
      entry: sampleEntry("openclaw"),
      gatewayName: "nemoclaw",
      policyDocument,
      providerNames: ["alpha-mcp-github"],
      deadlineMs: Date.now() + 30_000,
    });

    expect(observed).toEqual({
      bridges: [
        {
          server: "github",
          integrationName: "github",
          url: "https://api.githubcopilot.com/mcp/",
          credentialEnv: "GITHUB_MCP_TOKEN",
          providerName: "alpha-mcp-github",
          providerId: "prov-1",
          policyKey: "mcp_bridge_github",
          allowedMethods: [...MCP_BRIDGE_ALLOWED_METHODS],
          hasAllowedIps: true,
          hasMaxBodyBytes: true,
          denyTools: [],
        },
      ],
      omitted: [
        {
          server: "oldbox",
          sourceField: "mcporter.mcpServers.oldbox",
          reason: `legacy MCP entry is not carried over; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`,
        },
        {
          server: "docs",
          sourceField: "mcp.servers.docs",
          reason: `not managed by \`nemoclaw <sandbox> mcp add\`; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`,
        },
      ],
    });
  });

  it("omits Deep Agents MCP servers while recording attached provider and policy cleanup keys", async () => {
    mocks.inspectAgentMcpSources.mockResolvedValue({
      native: {
        github: {
          server: "github",
          agent: "langchain-deepagents-code",
          adapter: "deepagents-config",
          url: "https://api.githubcopilot.com/mcp",
          env: ["GITHUB_MCP_TOKEN"],
          policyName: "mcp-bridge-github",
          source: "native",
        },
      },
      legacy: {},
    });
    mocks.joinMcpEntriesToOpenShell.mockResolvedValue({
      github: {
        server: "github",
        agent: "langchain-deepagents-code",
        adapter: "deepagents-config",
        url: "https://api.githubcopilot.com/mcp",
        env: ["GITHUB_MCP_TOKEN"],
        policyName: "mcp-bridge-github",
        providerName: "alpha-mcp-github",
        source: "native",
      },
    });

    const observed = await observeLiveExportMcp({
      entry: sampleEntry("langchain-deepagents-code"),
      gatewayName: "nemoclaw",
      policyDocument: YAML.stringify({
        version: 1,
        network_policies: { mcp_bridge_github: { name: "mcp_bridge_github", endpoints: [] } },
      }),
      providerNames: ["alpha-mcp-github"],
      deadlineMs: Date.now() + 30_000,
    });

    expect(observed).toEqual({
      bridges: [],
      omitted: [
        {
          server: "github",
          sourceField: ".mcp.json.github",
          reason: `Deep Agents MCP export is omitted; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`,
        },
      ],
      omittedProviderNames: ["alpha-mcp-github"],
      omittedPolicyKeys: ["mcp_bridge_github"],
    });
  });
});
