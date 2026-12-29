// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  raw,
  mockSupportedLiveSource,
  exportLiveSource,
  expectExportRefusal,
} from "../../../../test/support/config-export-harness";
import { describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import { observeLiveAgentTooling } from "./live-export-agent-tooling";
import { runConfigExport } from "../../actions/config/export";
import { observeStableExportSource } from "../../actions/config/observe-export-source";
import {
  parseNemoClawConfigDocumentName,
  parseNemoClawConfigDocumentUid,
} from "../../config/model";
import { deriveMcpBridgeProviderName } from "../../domain/mcp-credential-target";
import { load as loadRegistry } from "../../state/registry/persistence";
import { createLiveExportSnapshotReader } from "./live-export-source";
import {
  entry,
  readFailureCanary,
  imageRef,
  inventory,
  provider,
  configuration,
} from "./live-export-source-test-fixture";

describe("MCP and agent tooling live observation (#15306)", () => {
  it("reads MCP provider metadata without reading credentials and exports end to end", async () => {
    mockSupportedLiveSource();
    const readCredential = vi.fn(() => {
      throw new Error(readFailureCanary);
    });
    const mcpProvider = {
      metadata: {
        id: "mcp-provider-id",
        name: "alpha-mcp-bookings",
        workspace: "default",
        resourceVersion: 5n,
      },
      type: "nemoclaw-mcp-v1",
      credentials: Object.defineProperty({}, "BOOKINGS_API_KEY", {
        enumerable: true,
        get: readCredential,
      }),
      config: {},
    };
    raw.getProvider.mockImplementation(async ({ name }: { name: string }) =>
      name === "alpha-mcp-bookings" ? { provider: mcpProvider } : provider(),
    );
    raw.getSandbox.mockResolvedValue({
      sandbox: {
        ...inventory().sandbox,
        spec: { template: { image: imageRef }, providers: ["alpha-mcp-bookings"] },
      },
    });
    const effective = configuration();
    raw.getSandboxConfig.mockResolvedValue({
      ...effective,
      policy: {
        ...effective.policy,
        network_policies: {
          ...effective.policy.network_policies,
          mcp_bridge_bookings: {
            name: "mcp_bridge_bookings",
            endpoints: [
              {
                host: "bookings.example.com",
                port: 443,
                path: "/mcp/**",
                protocol: "rest",
                access: "full",
                credential_binding: { provider: "alpha-mcp-bookings" },
              },
            ],
            binaries: [{ path: "/**" }],
          },
        },
      },
    });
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
      mcpServers: [
        {
          kind: "remote",
          name: "bookings",
          sourceField: "mcp.servers.bookings",
          sourceKind: "native",
          enabled: true,
          transport: "streamable-http",
          url: "https://bookings.example.com/mcp",
          credentialEnv: "BOOKINGS_API_KEY",
          credentialOrigin: "openshell-placeholder",
          authStyle: "bearer",
          headerName: "Authorization",
          safeCustomHeaders: {},
          literalSecretHeaderCount: 0,
          oauthConfigured: false,
        },
      ],
      toolSettings: {
        blockedTools: [],
        omittedToolSettings: [],
        omittedPlugins: [],
      },
    });

    const exported = await exportLiveSource({}, { skillsDir: "/tmp/live-skills" });
    expect(exported.result.ok).toBe(true);
    expect(observeLiveAgentTooling).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxName: "alpha",
        gatewayName: "nemoclaw",
        signal: expect.any(AbortSignal),
        deadlineMs: expect.any(Number),
      }),
    );
    expect(readCredential).not.toHaveBeenCalled();
    const yaml = exported.writeStdout.mock.calls[0]?.[0] ?? "";
    expect(yaml).not.toContain(readFailureCanary);
    const parsed = asExportedConfig(YAML.parse(yaml));
    expect(parsed.spec.integrations).toEqual({
      "mcp-bookings": {
        kind: "api",
        endpoints: ["https://bookings.example.com/mcp"],
        credential: { env: "BOOKINGS_API_KEY" },
        sandboxEnv: "BOOKINGS_API_KEY",
      },
    });
    expect(parsed.spec.sandboxes.alpha?.agent.mcp?.servers.bookings).toEqual({
      transport: "streamable-http",
      url: "https://bookings.example.com/mcp",
      exposure: "harness_native",
      custom_headers: { Authorization: "Bearer ${BOOKINGS_API_KEY}" },
    });
  });

  it("reports agent-tooling read failures without leaking the error text", async () => {
    mockSupportedLiveSource();
    vi.mocked(observeLiveAgentTooling).mockRejectedValue(new Error(readFailureCanary));

    const exported = await exportLiveSource();
    expectExportRefusal(exported, {
      field: "source.live",
      category: "live-verification-failed",
    });
    expect(JSON.stringify(exported.result)).not.toContain(readFailureCanary);
  });

  it("discovers truncated MCP provider names across long sandbox and server names", async () => {
    mockSupportedLiveSource();
    const longRegistryName = "alpha-long-production-sandbox-name-for-managed-mcp-export1";
    const truncatedBySandbox = deriveMcpBridgeProviderName(longRegistryName, "bookings");
    expect(truncatedBySandbox.startsWith(`${longRegistryName}-mcp-`)).toBe(false);

    const maxValidSandboxName = "max-sandbox-name-19";
    const longServerName = `bookings-${"s".repeat(50)}`;
    const hashedProviderName = deriveMcpBridgeProviderName(maxValidSandboxName, longServerName);
    const bridgeKey = `mcp_bridge_${longServerName.replace(/-/gu, "_")}`;

    vi.mocked(loadRegistry).mockReturnValue({
      sandboxes: {
        [longRegistryName]: { ...entry, name: longRegistryName },
        [maxValidSandboxName]: { ...entry, name: maxValidSandboxName },
      },
      defaultSandbox: null,
    });
    raw.getProvider.mockImplementation(async ({ name }: { name: string }) =>
      name === truncatedBySandbox || name === hashedProviderName
        ? {
            provider: {
              metadata: {
                id: "mcp-provider-long-id",
                name,
                workspace: "default",
                resourceVersion: 5n,
              },
              type: "nemoclaw-mcp-v1",
              credentials: { BOOKINGS_API_KEY: "redacted" },
              config: {},
            },
          }
        : provider(),
    );
    raw.getSandbox.mockImplementation(async ({ name }: { name: string }) => ({
      sandbox: {
        ...inventory().sandbox,
        metadata: { ...inventory().sandbox.metadata, name },
        spec: {
          template: { image: imageRef },
          providers: [name === longRegistryName ? truncatedBySandbox : hashedProviderName],
        },
      },
    }));
    const effective = configuration();
    raw.getSandboxConfig.mockResolvedValue({
      ...effective,
      policy: {
        ...effective.policy,
        network_policies: {
          ...effective.policy.network_policies,
          [bridgeKey]: {
            name: bridgeKey.replace(/_/gu, "-"),
            endpoints: [
              {
                host: "bookings.example.com",
                port: 443,
                path: "/mcp/**",
                protocol: "rest",
                access: "full",
                credential_binding: { provider: hashedProviderName },
              },
            ],
            binaries: [{ path: "/**" }],
          },
        },
      },
    });
    vi.mocked(observeLiveAgentTooling).mockResolvedValue({
      skills: {
        enabledSkills: [],
        configuredFolders: [],
        unresolvedDirectories: [],
        disabledSkills: [],
      },
      mcpServers: [
        {
          kind: "remote",
          name: longServerName,
          sourceField: `mcp.servers.${longServerName}`,
          sourceKind: "native",
          enabled: true,
          transport: "streamable-http",
          url: "https://bookings.example.com/mcp",
          credentialEnv: "BOOKINGS_API_KEY",
          credentialOrigin: "openshell-placeholder",
          authStyle: "bearer",
          headerName: "Authorization",
          safeCustomHeaders: {},
          literalSecretHeaderCount: 0,
          oauthConfigured: false,
        },
      ],
      toolSettings: {
        blockedTools: [],
        omittedToolSettings: [],
        omittedPlugins: [],
      },
    });

    const reader = createLiveExportSnapshotReader();
    const longSnapshot = await reader.read(longRegistryName);
    expect(longSnapshot).toMatchObject({
      kind: "observed",
      mcpProviders: [expect.objectContaining({ name: truncatedBySandbox })],
    });

    const writeStdout = vi.fn(async (_yaml: string) => {});
    const outcome = await runConfigExport(
      {
        sandboxName: maxValidSandboxName,
        documentName: parseNemoClawConfigDocumentName(maxValidSandboxName),
        target: { kind: "stdout" },
      },
      {
        observe: (name) => observeStableExportSource(name, reader),
        createDocumentUid: () =>
          parseNemoClawConfigDocumentUid("123e4567-e89b-42d3-a456-426614174002"),
        writeStdout,
        publish: vi.fn(),
      },
    );
    expect(outcome.ok).toBe(true);
    const parsed = asExportedConfig(YAML.parse(writeStdout.mock.calls[0]?.[0] ?? ""));
    const integrationNames = Object.keys(parsed.spec.integrations ?? {});
    expect(integrationNames).toHaveLength(1);
    expect(parsed.spec.integrations?.[integrationNames[0]!]).toEqual({
      kind: "api",
      endpoints: ["https://bookings.example.com/mcp"],
      credential: { env: "BOOKINGS_API_KEY" },
      sandboxEnv: "BOOKINGS_API_KEY",
    });
  });
});
