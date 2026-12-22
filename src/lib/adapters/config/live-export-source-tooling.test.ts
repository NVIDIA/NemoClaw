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
import {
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

    const exported = await exportLiveSource();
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
});
