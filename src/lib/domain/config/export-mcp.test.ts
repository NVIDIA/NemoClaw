// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterAll, describe, expect, it } from "vitest";
import YAML from "yaml";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import {
  createV1ParseConsumer,
  summarizeV1Parse,
} from "../../../../test/support/v1-parse-consumer";
import { testTimeoutOptions } from "../../../../test/helpers/timeouts";
import { formatConfigExportFailure } from "../../cli/config-export-diagnostics";
import { parseHermesToolGatewayPresetEnv } from "../../onboard/hermes-managed-tools";
import {
  HERMES_TOOL_GATEWAY_PRESET_IDS,
  HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
  HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV,
  deriveHermesToolGatewayProviderName,
  deriveMcpBridgePolicyKey,
  deriveMcpBridgeProviderName,
} from "../mcp-credential-target";
import type {
  ObservedExportAgentTooling,
  ObservedRemoteMcpServer,
} from "./export-tooling-evidence";
import {
  braveSnapshot,
  dcodeSnapshot,
  entry,
  hermesImageRef,
  hermesProfileInput,
  hermesSnapshot,
  managedWorkload,
  mcpBridgePolicyDocument,
  type McpBridgePolicyFixtureOptions,
  profileInput,
  snapshot,
  stdioServer,
} from "./export-source-test-fixture";

const consumer = createV1ParseConsumer();
afterAll(consumer.dispose);

const SECRET_CANARY = "sk-live-secret-canary-value-0123456789abcdef";

function headerLines(raw: string): string {
  return raw
    .split("\n")
    .filter((line) => line.startsWith("#"))
    .join("\n");
}

function emptyTooling(
  overrides: Partial<ObservedExportAgentTooling> = {},
): ObservedExportAgentTooling {
  return {
    skills: {
      enabledSkills: [],
      configuredFolders: [],
      unresolvedDirectories: [],
      disabledSkills: [],
    },
    mcpServers: [],
    toolSettings: {
      blockedTools: [],
      omittedToolSettings: [],
      omittedPlugins: [],
    },
    ...overrides,
  };
}

function managedBookingsBridgeCase(
  policyOptions: McpBridgePolicyFixtureOptions = {},
  serverOverrides: Partial<ObservedRemoteMcpServer> = {},
) {
  const base = snapshot();
  return {
    ...base,
    sandbox: {
      ...base.sandbox,
      providerNames: [...base.sandbox.providerNames, "alpha-mcp-bookings"],
    },
    mcpProviders: [
      {
        gatewayName: "nemoclaw",
        workspace: "default",
        name: "alpha-mcp-bookings",
        id: "id-bookings-1",
        resourceVersion: "1",
        type: "nemoclaw-mcp-v1",
        credentialKeys: ["BOOKINGS_API_KEY"],
        configKeys: [],
      },
    ],
    policy: {
      ...base.policy,
      document: mcpBridgePolicyDocument({ server: "bookings", ...policyOptions }),
    },
    agentTooling: emptyTooling({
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
          ...serverOverrides,
        },
      ],
    }),
  };
}

describe("Classic skills, MCP, and tool settings export (#15306)", () => {
  it("exports OpenClaw skills, managed remote MCP, stdio MCP, and adapter tool settings", async () => {
    const base = snapshot({
      registry: entry({
        toolDisclosure: "direct",
        workload: managedWorkload(
          profileInput({
            toolDisclosure: "direct",
            environment: { NEMOCLAW_TOOL_DISCLOSURE: "direct" },
          }),
        ),
      }),
    });
    const observed = {
      ...base,
      sandbox: { ...base.sandbox, providerNames: ["alpha-mcp-bookings"] },
      mcpProviders: [
        {
          gatewayName: "nemoclaw",
          workspace: "default",
          name: "alpha-mcp-bookings",
          id: "mcp-provider-1",
          resourceVersion: "2",
          type: "nemoclaw-mcp-v1",
          credentialKeys: ["BOOKINGS_API_KEY"],
          configKeys: [],
        },
      ],
      policy: { ...base.policy, document: mcpBridgePolicyDocument({ server: "bookings" }) },
      agentTooling: emptyTooling({
        skills: {
          enabledSkills: [
            {
              name: "summarize",
              path: "/sandbox/.openclaw/workspace/skills/summarize",
              files: ["SKILL.md", "scripts/summarize.mjs"],
            },
          ],
          configuredFolders: ["/sandbox/team-skills"],
          unresolvedDirectories: [
            {
              field: "skills.load.extraDirs",
              path: "/sandbox/missing-skills",
              reason: "directory is missing or a symbolic link in the source sandbox",
            },
          ],
          disabledSkills: [{ field: "skills.entries.draft", name: "draft" }],
          bundled: { include: ["github"] },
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
            safeCustomHeaders: { "X-Client": "nemoclaw" },
            literalSecretHeaderCount: 0,
            oauthConfigured: false,
          },
          {
            kind: "stdio",
            name: "local-notes",
            sourceField: "mcp.servers.local-notes",
            sourceKind: "native",
            enabled: true,
            command: "/sandbox/tools/notes-mcp",
            args: ["--db", "/sandbox/notes.sqlite"],
            safeEnv: { LOG_LEVEL: "info" },
            secretEnvCount: 1,
            requiredFiles: ["/sandbox/notes.sqlite", "/sandbox/tools/notes-mcp"],
            missingFiles: ["/sandbox/notes.sqlite"],
          },
          {
            kind: "remote",
            name: "ws-events",
            sourceField: "mcp.servers.ws-events",
            sourceKind: "native",
            enabled: true,
            transport: "websocket",
            url: "https://events.example.com/ws",
            safeCustomHeaders: {},
            literalSecretHeaderCount: 0,
            oauthConfigured: false,
          },
        ],
        toolSettings: {
          enabledTools: ["read", "exec"],
          blockedTools: ["browser"],
          openclawCodeMode: false,
          openclawNotifyOnExit: false,
          memoryCoreDreaming: false,
          omittedToolSettings: [
            {
              field: "tools.customExperimental",
              reason:
                "the selected Fabric adapter schema does not accept this native tool setting.",
            },
          ],
          omittedPlugins: [
            {
              id: "acme-helper",
              sourceField: "plugins.entries.acme-helper",
              reason:
                "external or user-enabled OpenClaw plugins require a prepared volume or bundled entry under harness.settings.plugins.",
            },
          ],
        },
      }),
    };

    const exported = await exportSnapshots([observed]);
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    const header = headerLines(raw);
    const document = asExportedConfig(YAML.parse(raw));
    const sandbox = document.spec.sandboxes.alpha!;

    expect(document.spec.integrations).toEqual({
      "mcp-bookings": {
        kind: "api",
        endpoints: ["https://bookings.example.com/mcp"],
        credential: { env: "BOOKINGS_API_KEY" },
        sandboxEnv: "BOOKINGS_API_KEY",
      },
    });
    expect(sandbox.agent.integrationRefs).toEqual(["mcp-bookings"]);
    expect(sandbox.harness.settings).toEqual({
      interfaces: { dashboard: { port: 18789 } },
      tools: {
        toolSearch: false,
        codeMode: false,
        exec: { notifyOnExit: false },
      },
      plugins: {
        bundled: {
          entries: {
            "memory-core": { config: { dreaming: { enabled: false } } },
          },
        },
      },
    });
    expect(sandbox.agent.tools).toEqual({
      enabled: ["read", "exec"],
      blocked: ["browser"],
    });
    expect(sandbox.agent.skills).toEqual({
      directories: [
        { skill: "/sandbox/.openclaw/workspace/skills/summarize" },
        { folder: "/sandbox/team-skills" },
      ],
      duplicates: "reject",
      bundled: { include: ["github"] },
    });
    expect(sandbox.agent.mcp).toEqual({
      servers: {
        bookings: {
          transport: "streamable-http",
          url: "https://bookings.example.com/mcp",
          exposure: "harness_native",
          custom_headers: {
            "X-Client": "nemoclaw",
            Authorization: "Bearer ${BOOKINGS_API_KEY}",
          },
        },
        "local-notes": {
          transport: "stdio",
          url: "/sandbox/tools/notes-mcp",
          args: ["--db", "/sandbox/notes.sqlite"],
          env: { LOG_LEVEL: "info" },
          exposure: "harness_native",
        },
      },
    });
    // Managed MCP bridge policy is migrated into spec.integrations.mcp-bookings (single authority).
    expect(sandbox.network.policy.explicit.network_policies).not.toHaveProperty(
      "mcp_bridge_bookings",
    );

    expect(header).toContain("# review skills.directories ");
    expect(header).toContain('# omitted skills.load.extraDirs value="/sandbox/missing-skills": ');
    expect(header).toContain('# omitted skills.entries.draft value="draft": ');
    expect(header).toContain("# review mcp.servers.bookings ");
    expect(header).toContain("# review mcp.servers.local-notes ");
    expect(header).toContain('"missingFiles":["/sandbox/notes.sqlite"]');
    expect(header).toContain('# omitted mcp.servers.local-notes.env value={"omittedCount":1}: ');
    expect(header).toContain("# omitted mcp.servers.ws-events ");
    expect(header).toContain("# omitted tools.customExperimental: ");
    expect(header).toContain("# omitted plugins.entries.acme-helper ");
    expect(header).toContain(
      '# changed network_policies.mcp_bridge_bookings before="mcp_bridge" after="spec.integrations.mcp-bookings": ',
    );
    expect(header).not.toMatch(
      /API_KEY|TOKEN|SECRET|password|canary|credentialEnv|:\/\/[^/\s"]*@|\?/i,
    );
  });

  it("disambiguates MCP sandboxEnv when a credential env is already claimed by web search", async () => {
    const base = braveSnapshot();
    const observed = {
      ...base,
      agentTooling: emptyTooling({
        mcpServers: [
          {
            kind: "remote",
            name: "search-mcp",
            sourceField: "mcp.servers.search-mcp",
            sourceKind: "native",
            enabled: true,
            transport: "sse",
            url: "https://api.example.com/sse",
            credentialEnv: "BRAVE_API_KEY",
            credentialOrigin: "env-template",
            authStyle: "header",
            headerName: "X-Subscription-Key",
            safeCustomHeaders: {},
            literalSecretHeaderCount: 0,
            oauthConfigured: false,
          },
        ],
      }),
    };

    const exported = await exportSnapshots([observed]);
    expect(exported.outcome.ok).toBe(true);
    const document = asExportedConfig(YAML.parse(exported.writeStdout.mock.calls[0]![0]));
    expect(document.spec.integrations).toEqual({
      "brave-search": {
        kind: "api",
        endpoints: ["https://api.search.brave.com"],
        credential: { env: "BRAVE_API_KEY" },
        sandboxEnv: "BRAVE_API_KEY",
        authStyle: "header",
        headerName: "X-Subscription-Token",
        rules: ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH"].map((method) => ({
          allow: { method, path: "/**" },
        })),
      },
      "mcp-search-mcp": {
        kind: "api",
        endpoints: ["https://api.example.com/sse"],
        credential: { env: "BRAVE_API_KEY" },
        sandboxEnv: "MCP_SEARCH_MCP_KEY",
        authStyle: "header",
        headerName: "X-Subscription-Key",
      },
    });
    expect(document.spec.sandboxes.alpha!.agent.mcp?.servers["search-mcp"]).toEqual({
      transport: "sse",
      url: "https://api.example.com/sse",
      exposure: "harness_native",
      custom_headers: { "X-Subscription-Key": "${MCP_SEARCH_MCP_KEY}" },
    });
  });

  it("omits a credentialed env-template remote MCP server whose host and port are absent from source network_policies", async () => {
    const base = snapshot();
    const observed = {
      ...base,
      agentTooling: emptyTooling({
        mcpServers: [
          {
            kind: "remote",
            name: "ungranted-api",
            sourceField: "mcp.servers.ungranted-api",
            sourceKind: "native",
            enabled: true,
            transport: "streamable-http",
            url: "https://ungranted.example.com/mcp",
            credentialEnv: "UNGRANTED_MCP_KEY",
            credentialOrigin: "env-template",
            authStyle: "bearer",
            headerName: "Authorization",
            safeCustomHeaders: {},
            literalSecretHeaderCount: 0,
            oauthConfigured: false,
          },
        ],
      }),
    };

    const exported = await exportSnapshots([observed]);
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    const header = headerLines(raw);
    const document = asExportedConfig(YAML.parse(raw));

    expect(document.spec.integrations).toBeUndefined();
    expect(document.spec.sandboxes.alpha!.agent.integrationRefs).toBeUndefined();
    expect(document.spec.sandboxes.alpha!.agent.mcp).toBeUndefined();
    expect(header).toContain("# omitted mcp.servers.ungranted-api ");
    expect(header).toContain("not authorized by the source sandbox's network_policies");
    expect(header).not.toContain("UNGRANTED_MCP_KEY");
  });

  it("exports Hermes tool gateways, blocked toolsets, and plugin controls with report entries", async () => {
    const onboardedGateways = parseHermesToolGatewayPresetEnv(
      `${HERMES_TOOL_GATEWAY_PRESET_IDS[0]},${HERMES_TOOL_GATEWAY_PRESET_IDS[4]}`,
    ) as Array<(typeof HERMES_TOOL_GATEWAY_PRESET_IDS)[number]>;
    const workload = managedWorkload(
      {
        ...hermesProfileInput(),
        toolDisclosure: "direct",
        hermesToolGateways: onboardedGateways,
      },
      hermesImageRef,
    );
    const base = hermesSnapshot({
      toolDisclosure: "direct",
      hermesToolGateways: [...onboardedGateways].reverse(),
      workload,
    });
    const gatewayProvider = deriveHermesToolGatewayProviderName("alpha");
    const observed = {
      ...base,
      sandbox: { ...base.sandbox, providerNames: [gatewayProvider] },
      mcpProviders: [
        {
          gatewayName: "nemoclaw",
          workspace: "default",
          name: gatewayProvider,
          id: "hermes-gw-id",
          resourceVersion: "1",
          type: HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
          credentialKeys: [HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV],
          configKeys: [],
        },
      ],
      agentTooling: emptyTooling({
        skills: {
          enabledSkills: [],
          configuredFolders: [],
          unresolvedDirectories: [],
          disabledSkills: [],
          bundled: { exclude: ["apple-notes"] },
        },
        mcpServers: [
          {
            kind: "remote",
            name: "docs",
            sourceField: "mcp_servers.docs",
            sourceKind: "native",
            enabled: true,
            transport: "streamable-http",
            url: "https://api.example.com/mcp",
            safeCustomHeaders: {},
            literalSecretHeaderCount: 0,
            oauthConfigured: true,
          },
          {
            kind: "remote",
            name: "literal-hdr",
            sourceField: "mcp_servers.literal-hdr",
            sourceKind: "native",
            enabled: true,
            transport: "streamable-http",
            url: "https://api.example.com/mcp",
            safeCustomHeaders: {},
            literalSecretHeaderCount: 1,
            oauthConfigured: false,
          },
        ],
        toolSettings: {
          blockedTools: ["vision"],
          hermesPluginControls: {
            isolation: "host",
            load_timeout_seconds: 25,
          },
          omittedToolSettings: [],
          omittedPlugins: [
            {
              id: "custom-plugin",
              sourceField: ".hermes/plugins/custom-plugin",
              path: "/sandbox/.hermes/plugins/custom-plugin",
              reason:
                "Hermes plugin directories require a mounted volume with plugin.yaml and importable dependencies under harness.settings.plugins.external.",
            },
          ],
        },
      }),
    };

    const exported = await exportSnapshots([observed]);
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    const header = headerLines(raw);
    const sandbox = asExportedConfig(YAML.parse(raw)).spec.sandboxes.alpha!;

    expect(sandbox.harness.settings).toEqual({
      interfaces: { terminal: { port: 9119 } },
      tools: { tool_search: { enabled: false } },
      plugins: { isolation: "host", load_timeout_seconds: 25 },
    });
    expect(sandbox.agent.tools).toEqual({ blocked: ["vision"] });
    expect(sandbox.agent.skills).toEqual({ bundled: { exclude: ["apple-notes"] } });
    expect(sandbox.agent.mcp).toEqual({
      servers: {
        docs: {
          transport: "streamable-http",
          url: "https://api.example.com/mcp",
          exposure: "harness_native",
        },
      },
    });
    expect(header).toContain('# omitted tools.enabledGateways value=["nous-code","nous-web"]: ');
    expect(header).toContain('"networkGranted":true');
    expect(header).toContain("# omitted mcp_servers.literal-hdr ");
    expect(header).toContain("# omitted mcp_servers.docs.oauth: ");
    expect(header).toContain("# omitted .hermes/plugins/custom-plugin ");
    expect(header).not.toMatch(/API_KEY|TOKEN|SECRET|password|canary|credentialEnv/i);
  });

  it("reports Deep Agents progressive tool disclosure as omitted and exports skills and MCP", async () => {
    const base = dcodeSnapshot();
    const observed = {
      ...base,
      agentTooling: emptyTooling({
        skills: {
          enabledSkills: [
            {
              name: "repo-audit",
              path: "/sandbox/.deepagents/agent/skills/repo-audit",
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
            name: "kb",
            sourceField: "mcpServers.kb",
            sourceKind: "native",
            enabled: true,
            transport: "http",
            url: "https://api.example.com/mcp",
            safeCustomHeaders: {},
            literalSecretHeaderCount: 0,
            oauthConfigured: false,
          },
        ],
      }),
    };

    const exported = await exportSnapshots([observed]);
    expect(exported.outcome.ok).toBe(true);
    const raw = exported.writeStdout.mock.calls[0]![0];
    const header = headerLines(raw);
    const sandbox = asExportedConfig(YAML.parse(raw)).spec.sandboxes.alpha!;

    expect(sandbox.harness).toEqual({ kind: "nvidia.fabric.langchain.deepagents" });
    expect(sandbox.agent.skills).toEqual({
      directories: [{ skill: "/sandbox/.deepagents/agent/skills/repo-audit" }],
      duplicates: "reject",
    });
    expect(sandbox.agent.mcp).toEqual({
      servers: {
        kb: {
          transport: "streamable-http",
          url: "https://api.example.com/mcp",
          exposure: "harness_native",
        },
      },
    });
    expect(header).toContain('# omitted tools.disclosure value="progressive": ');
    expect(header).toContain('"networkGranted":true');
  });

  it.each([
    {
      label: "embedded URL credentials",
      mutate: () => ({
        ...snapshot(),
        agentTooling: emptyTooling({
          mcpServers: [
            {
              kind: "remote" as const,
              name: "leaky",
              sourceField: "mcp.servers.leaky",
              sourceKind: "native" as const,
              enabled: true,
              transport: "streamable-http",
              url: "https://mcp.example.com/mcp",
              embeddedCredentials: true,
              safeCustomHeaders: {},
              literalSecretHeaderCount: 0,
              oauthConfigured: false,
            },
          ],
        }),
      }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "stdio secret argument",
      mutate: () => ({
        ...snapshot(),
        agentTooling: emptyTooling({
          mcpServers: [
            {
              kind: "stdio" as const,
              name: "local",
              sourceField: "mcp.servers.local",
              sourceKind: "native" as const,
              enabled: true,
              command: "/usr/bin/node",
              args: [],
              embeddedSecretArg: true,
              safeEnv: {},
              secretEnvCount: 0,
              requiredFiles: ["/usr/bin/node"],
              missingFiles: [],
            },
          ],
        }),
      }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "missing managed MCP provider attachment",
      mutate: () => ({
        ...snapshot(),
        agentTooling: emptyTooling({
          mcpServers: [
            {
              kind: "remote" as const,
              name: "bookings",
              sourceField: "mcp.servers.bookings",
              sourceKind: "native" as const,
              enabled: true,
              transport: "streamable-http",
              url: "https://bookings.example.com/mcp",
              credentialEnv: "BOOKINGS_API_KEY",
              credentialOrigin: "openshell-placeholder" as const,
              authStyle: "bearer" as const,
              headerName: "Authorization",
              safeCustomHeaders: {},
              literalSecretHeaderCount: 0,
              oauthConfigured: false,
            },
          ],
        }),
      }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "drifted",
    },
    {
      label: "mismatched MCP policy endpoint",
      mutate: () => {
        const base = snapshot();
        return {
          ...base,
          sandbox: { ...base.sandbox, providerNames: ["alpha-mcp-bookings"] },
          mcpProviders: [
            {
              gatewayName: "nemoclaw",
              workspace: "default",
              name: "alpha-mcp-bookings",
              id: "id-1",
              resourceVersion: "1",
              type: "nemoclaw-mcp-v1",
              credentialKeys: ["BOOKINGS_API_KEY"],
              configKeys: [],
            },
          ],
          policy: { ...base.policy, document: mcpBridgePolicyDocument({ server: "bookings" }) },
          agentTooling: emptyTooling({
            mcpServers: [
              {
                kind: "remote" as const,
                name: "bookings",
                sourceField: "mcp.servers.bookings",
                sourceKind: "native" as const,
                enabled: true,
                transport: "streamable-http",
                url: "https://other.example.com/mcp",
                credentialEnv: "BOOKINGS_API_KEY",
                credentialOrigin: "openshell-placeholder" as const,
                authStyle: "bearer" as const,
                headerName: "Authorization",
                safeCustomHeaders: {},
                literalSecretHeaderCount: 0,
                oauthConfigured: false,
              },
            ],
          }),
        };
      },
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "drifted",
    },
    {
      label: "orphaned MCP provider attachment",
      mutate: () => {
        const base = snapshot();
        return {
          ...base,
          sandbox: { ...base.sandbox, providerNames: ["alpha-mcp-orphan"] },
          agentTooling: emptyTooling(),
        };
      },
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "drifted",
    },
    {
      label: "legacy and native MCP conflict",
      mutate: () => ({
        ...snapshot(),
        agentTooling: emptyTooling({ legacyMcpConflict: "bookings" }),
      }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "drifted",
    },
    {
      label: "managed MCP bridge with OpenShell protocol: mcp method/tool/body restrictions",
      mutate: () => managedBookingsBridgeCase({ restRepresentable: false }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "managed MCP bridge with OpenShell denyTools",
      mutate: () =>
        managedBookingsBridgeCase({
          denyTools: ["cancel_booking"],
          restRepresentable: false,
        }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "credential-free remote MCP server matched to an mcp_bridge_* policy",
      mutate: () => {
        const base = snapshot();
        return {
          ...base,
          policy: {
            ...base.policy,
            document: mcpBridgePolicyDocument({ server: "bookings" }),
          },
          agentTooling: emptyTooling({
            mcpServers: [
              {
                kind: "remote" as const,
                name: "bookings",
                sourceField: "mcp.servers.bookings",
                sourceKind: "native" as const,
                enabled: true,
                transport: "streamable-http",
                url: "https://bookings.example.com/mcp",
                safeCustomHeaders: {},
                literalSecretHeaderCount: 0,
                oauthConfigured: false,
              },
            ],
          }),
        };
      },
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "drifted",
    },
    {
      label: "attached Hermes tool-gateway provider missing live metadata",
      mutate: () => {
        const workload = managedWorkload(
          {
            ...hermesProfileInput(),
            hermesToolGateways: ["nous-web"],
          },
          hermesImageRef,
        );
        const base = hermesSnapshot({
          hermesToolGateways: ["nous-web"],
          workload,
        });
        return {
          ...base,
          sandbox: {
            ...base.sandbox,
            providerNames: [...base.sandbox.providerNames, "alpha-hermes-tool-gateway"],
          },
          mcpProviders: [],
        };
      },
      field: "source.sandbox.providers",
      category: "missing-provenance",
    },
    {
      label: "attached Hermes tool-gateway provider with mismatched credential keys",
      mutate: () => {
        const workload = managedWorkload(
          {
            ...hermesProfileInput(),
            hermesToolGateways: ["nous-web"],
          },
          hermesImageRef,
        );
        const base = hermesSnapshot({
          hermesToolGateways: ["nous-web"],
          workload,
        });
        return {
          ...base,
          sandbox: {
            ...base.sandbox,
            providerNames: [...base.sandbox.providerNames, "alpha-hermes-tool-gateway"],
          },
          mcpProviders: [
            {
              gatewayName: "nemoclaw",
              workspace: "default",
              name: "alpha-hermes-tool-gateway",
              id: "hermes-gw-bad",
              resourceVersion: "1",
              type: "nemoclaw-hermes-tool-gateway-v1",
              credentialKeys: ["UNEXPECTED_TOKEN"],
              configKeys: [],
            },
          ],
        };
      },
      field: "source.sandbox.providers",
      category: "drifted",
    },
    {
      label: "managed MCP bridge policy with multiple endpoints",
      mutate: () =>
        managedBookingsBridgeCase({
          extraUrls: ["https://backup-bookings.example.com/mcp"],
        }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "duplicate MCP server names in observed agent tooling",
      mutate: () => ({
        ...snapshot(),
        agentTooling: emptyTooling({
          mcpServers: [
            {
              kind: "remote" as const,
              name: "shared",
              sourceField: "mcporter.mcpServers.shared",
              sourceKind: "legacy" as const,
              enabled: true,
              transport: "streamable-http",
              url: "https://api.example.com/mcp-one",
              safeCustomHeaders: {},
              literalSecretHeaderCount: 0,
              oauthConfigured: false,
            },
            {
              kind: "remote" as const,
              name: "shared",
              sourceField: ".mcp.mcpServers.shared",
              sourceKind: "legacy" as const,
              enabled: true,
              transport: "streamable-http",
              url: "https://api.example.com/mcp-two",
              safeCustomHeaders: {},
              literalSecretHeaderCount: 0,
              oauthConfigured: false,
            },
          ],
        }),
      }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "drifted",
    },
    {
      label: "managed MCP bridge with DNS/IP pins (allowed_ips)",
      mutate: () => managedBookingsBridgeCase({ allowedIps: ["93.184.216.34"] }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "managed MCP bridge with enforcement mode",
      mutate: () => managedBookingsBridgeCase({ enforcement: "enforce" }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "managed MCP bridge with binary restrictions",
      mutate: () => managedBookingsBridgeCase({ binaries: [{ path: "/usr/local/bin/openclaw" }] }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "managed MCP server with a second unverified ${UNRELATED_TOKEN} header",
      mutate: () =>
        managedBookingsBridgeCase({}, { safeCustomHeaders: { "X-Extra": "${UNRELATED_TOKEN}" } }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "managed MCP server with an opaque literal value under a non-pattern custom header",
      mutate: () =>
        managedBookingsBridgeCase({}, { safeCustomHeaders: { "X-Vendor-Gate": SECRET_CANARY } }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "managed MCP bridge with narrow HTTP method/path rules",
      mutate: () =>
        managedBookingsBridgeCase({
          explicitRules: [{ allow: { method: "POST", path: "/mcp" } }],
        }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "managed MCP bridge with exact non-subtree path (/mcp without /**)",
      mutate: () => managedBookingsBridgeCase({ exactPath: true }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "remote MCP URL with a credential value under a non-credential query key",
      mutate: () => ({
        ...snapshot(),
        agentTooling: emptyTooling({
          mcpServers: [
            {
              kind: "remote" as const,
              name: "session-leak",
              sourceField: "mcp.servers.session-leak",
              sourceKind: "native" as const,
              enabled: true,
              transport: "streamable-http",
              url: `https://api.example.com/mcp?session=${SECRET_CANARY}`,
              safeCustomHeaders: {},
              literalSecretHeaderCount: 0,
              oauthConfigured: false,
            },
          ],
        }),
      }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "Hermes tool gateway drift against startup profile",
      mutate: () => hermesSnapshot({ hermesToolGateways: ["nous-web"] }),
      field: "spec.sandboxes[].agent.tools",
      category: "drifted",
    },
    {
      label: "MCP server names normalizing to the same managed policy key",
      mutate: () => ({
        ...snapshot(),
        agentTooling: emptyTooling({
          mcpServers: [
            stdioServer({ name: "team-bookings", command: "npx", args: ["-y", "@org/mcp"] }),
            stdioServer({ name: "team_bookings", command: "npx", args: ["-y", "@org/mcp"] }),
          ],
        }),
      }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "drifted",
    },
    {
      label: "stdio MCP command containing embedded credential or template",
      mutate: () => ({
        ...snapshot(),
        agentTooling: emptyTooling({
          mcpServers: [stdioServer({ command: `/usr/local/bin/mcp?token=${SECRET_CANARY}` })],
        }),
      }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
    {
      label: "disabled stdio MCP server with credential-bearing argument",
      mutate: () => ({
        ...snapshot(),
        agentTooling: emptyTooling({
          mcpServers: [stdioServer({ enabled: false, embeddedSecretArg: true })],
        }),
      }),
      field: "spec.sandboxes[].agent.mcp.servers",
      category: "unsupported",
    },
  ])(
    "refuses $label without writing YAML or leaking secrets",
    async ({ mutate, field, category }) => {
      const exported = await exportSnapshots([mutate()], {
        kind: "file",
        outputPath: "/tmp/refused.yaml",
        force: true,
      });
      expect(exported.outcome.ok).toBe(false);
      expect(exported.writeStdout).not.toHaveBeenCalled();
      expect(exported.publish).not.toHaveBeenCalled();
      const failure = (exported.outcome as Extract<typeof exported.outcome, { ok: false }>).failure;
      const formatted = formatConfigExportFailure(failure);
      expect(formatted).toContain(`${field} (${category}):`);
      expect(formatted).not.toContain(SECRET_CANARY);
    },
  );

  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1")(
    "parses OpenClaw, Hermes, and Deep Agents skills, MCP, and tool exports with the pinned v1 SDK",
    testTimeoutOptions(15 * 60_000),
    async () => {
      const openclawBase = snapshot({
        registry: entry({
          toolDisclosure: "direct",
          workload: managedWorkload(
            profileInput({
              toolDisclosure: "direct",
              environment: { NEMOCLAW_TOOL_DISCLOSURE: "direct" },
            }),
          ),
        }),
      });
      const openclawExport = await exportSnapshots([
        {
          ...openclawBase,
          sandbox: { ...openclawBase.sandbox, providerNames: ["alpha-mcp-bookings"] },
          mcpProviders: [
            {
              gatewayName: "nemoclaw",
              workspace: "default",
              name: "alpha-mcp-bookings",
              id: "mcp-provider-1",
              resourceVersion: "2",
              type: "nemoclaw-mcp-v1",
              credentialKeys: ["BOOKINGS_API_KEY"],
              configKeys: [],
            },
          ],
          policy: {
            ...openclawBase.policy,
            document: mcpBridgePolicyDocument({ server: "bookings" }),
          },
          agentTooling: emptyTooling({
            skills: {
              enabledSkills: [
                {
                  name: "summarize",
                  path: "/sandbox/.openclaw/workspace/skills/summarize",
                  files: ["SKILL.md"],
                },
              ],
              configuredFolders: ["/sandbox/team-skills"],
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
                url: "https://bookings.example.com/mcp?tenant=acme&version=2",
                credentialEnv: "BOOKINGS_API_KEY",
                credentialOrigin: "openshell-placeholder",
                authStyle: "bearer",
                headerName: "Authorization",
                safeCustomHeaders: {},
                literalSecretHeaderCount: 0,
                oauthConfigured: false,
              },
              {
                kind: "stdio",
                name: "local-mcp",
                sourceField: "mcp.servers.local-mcp",
                sourceKind: "native",
                enabled: true,
                command: "/sandbox/bin/local-mcp",
                args: ["--serve"],
                safeEnv: { MODE: "strict" },
                secretEnvCount: 0,
                requiredFiles: ["/sandbox/bin/local-mcp"],
                missingFiles: [],
              },
            ],
            toolSettings: {
              enabledTools: ["read"],
              blockedTools: ["browser"],
              openclawCodeMode: false,
              openclawNotifyOnExit: false,
              memoryCoreDreaming: false,
              omittedToolSettings: [],
              omittedPlugins: [],
            },
          }),
        },
      ]);
      expect(openclawExport.outcome.ok).toBe(true);
      const parsedOpenClaw = consumer.parse(openclawExport.writeStdout.mock.calls[0]![0]);
      const summary = summarizeV1Parse(parsedOpenClaw);
      expect(summary.integrations).toEqual({
        "mcp-bookings": {
          endpoints: ["https://bookings.example.com/mcp"],
          credentialReference: "BOOKINGS_API_KEY",
        },
      });
      expect(parsedOpenClaw.apiProfiles?.["mcp-bookings"]).toEqual({
        endpoints: [
          {
            host: "bookings.example.com",
            port: 443,
            path: "/mcp/**",
            protocol: "rest",
            rules: [],
          },
        ],
      });
      expect(summary.sandboxes.alpha!.integrationRefs).toEqual(["mcp-bookings"]);
      expect(parsedOpenClaw.document.spec.sandboxes.alpha.harness.settings).toEqual({
        interfaces: { dashboard: { port: 18789 } },
        tools: { toolSearch: false, codeMode: false, exec: { notifyOnExit: false } },
        plugins: {
          bundled: { entries: { "memory-core": { config: { dreaming: { enabled: false } } } } },
        },
      });
      expect(parsedOpenClaw.document.spec.sandboxes.alpha.agent.mcp.servers.bookings).toEqual({
        transport: "streamable-http",
        url: "https://bookings.example.com/mcp?tenant=acme&version=2",
        exposure: "harness_native",
        custom_headers: { Authorization: "Bearer ${BOOKINGS_API_KEY}" },
      });

      const hermesExport = await exportSnapshots([
        {
          ...hermesSnapshot({
            toolDisclosure: "direct",
            hermesToolGateways: ["nous-web"],
            workload: managedWorkload(
              {
                ...hermesProfileInput(),
                toolDisclosure: "direct",
                hermesToolGateways: ["nous-web"],
              },
              hermesImageRef,
            ),
          }),
          agentTooling: emptyTooling({
            mcpServers: [
              {
                kind: "remote",
                name: "events",
                sourceField: "mcp_servers.events",
                sourceKind: "native",
                enabled: true,
                transport: "sse",
                url: "https://api.example.com/sse",
                safeCustomHeaders: {},
                literalSecretHeaderCount: 0,
                oauthConfigured: false,
              },
            ],
            toolSettings: {
              blockedTools: ["vision"],
              hermesPluginControls: { isolation: "host", load_timeout_seconds: 15 },
              omittedToolSettings: [],
              omittedPlugins: [],
            },
          }),
        },
      ]);
      expect(hermesExport.outcome.ok).toBe(true);
      const parsedHermes = consumer.parse(hermesExport.writeStdout.mock.calls[0]![0]);
      expect(parsedHermes.document.spec.sandboxes.alpha.harness.settings).toEqual({
        interfaces: { terminal: { port: 9119 } },
        tools: { tool_search: { enabled: false } },
        plugins: { isolation: "host", load_timeout_seconds: 15 },
      });
    },
  );

  it("accepts and omits endpointless _provider_* entries composed by OpenShell for nemoclaw-mcp-v1", async () => {
    const base = snapshot();
    const policyObj = YAML.parse(mcpBridgePolicyDocument({ server: "bookings" })) as Record<
      string,
      any
    >;
    policyObj.network_policies._provider_alpha_mcp_bookings = {
      name: "_provider_alpha_mcp_bookings",
    };
    policyObj.network_policies.mcp_bridge_bookings.endpoints[0].provider_credentialed = true;

    const result = await exportSnapshots([
      {
        ...base,
        sandbox: { ...base.sandbox, providerNames: ["alpha-mcp-bookings"] },
        mcpProviders: [
          {
            gatewayName: "nemoclaw",
            workspace: "default",
            name: "alpha-mcp-bookings",
            id: "mcp-provider-1",
            resourceVersion: "2",
            type: "nemoclaw-mcp-v1",
            credentialKeys: ["BOOKINGS_API_KEY"],
            configKeys: [],
          },
        ],
        policy: { ...base.policy, document: YAML.stringify(policyObj) },
        agentTooling: emptyTooling({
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
        }),
      },
    ]);

    expect(result.outcome.ok).toBe(true);
    const raw = result.writeStdout.mock.calls[0]![0];
    expect(raw).toContain("# omitted network_policies._provider_alpha_mcp_bookings:");
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha!.network.policy.explicit.network_policies).not.toHaveProperty(
      "_provider_alpha_mcp_bookings",
    );
  });

  it("associates and removes only the lifecycle-derived bridge policy key for underscore MCP server names", async () => {
    const base = snapshot();
    const serverName = "team__bookings";
    const siblingServer = "ops_alerts";
    const lifecyclePolicyKey = deriveMcpBridgePolicyKey(serverName);
    const siblingPolicyKey = deriveMcpBridgePolicyKey(siblingServer);
    const providerName = deriveMcpBridgeProviderName("alpha", serverName);
    const policyObj = YAML.parse(
      mcpBridgePolicyDocument({
        server: serverName,
        url: "https://bookings.example.com/mcp",
      }),
    ) as Record<string, any>;
    const siblingPolicyObj = YAML.parse(
      mcpBridgePolicyDocument({
        server: siblingServer,
        url: "https://alerts.example.com/mcp",
      }),
    ) as Record<string, any>;
    policyObj.network_policies[siblingPolicyKey] =
      siblingPolicyObj.network_policies[siblingPolicyKey];

    const result = await exportSnapshots([
      {
        ...base,
        sandbox: {
          ...base.sandbox,
          providerNames: [...base.sandbox.providerNames, providerName],
        },
        mcpProviders: [
          {
            gatewayName: "nemoclaw",
            workspace: "default",
            name: providerName,
            id: "mcp-provider-u1",
            resourceVersion: "1",
            type: "nemoclaw-mcp-v1",
            credentialKeys: ["BOOKINGS_API_KEY"],
            configKeys: [],
          },
        ],
        policy: { ...base.policy, document: YAML.stringify(policyObj) },
        agentTooling: emptyTooling({
          mcpServers: [
            {
              kind: "remote",
              name: serverName,
              sourceField: `mcp.servers.${serverName}`,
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
            {
              kind: "remote",
              name: siblingServer,
              sourceField: `mcp.servers.${siblingServer}`,
              sourceKind: "native",
              enabled: false,
              transport: "streamable-http",
              url: "https://alerts.example.com/mcp",
              safeCustomHeaders: {},
              literalSecretHeaderCount: 0,
              oauthConfigured: false,
            },
          ],
        }),
      },
    ]);

    expect(lifecyclePolicyKey).toBe("mcp_bridge_team__bookings");
    expect(result.outcome.ok).toBe(true);
    const raw = result.writeStdout.mock.calls[0]![0];
    expect(raw).toContain(`# changed network_policies.${lifecyclePolicyKey}`);
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha!.network.policy.explicit.network_policies).not.toHaveProperty(
      lifecyclePolicyKey,
    );
    expect(doc.spec.sandboxes.alpha!.network.policy.explicit.network_policies).toHaveProperty(
      siblingPolicyKey,
    );
  });

  it("omits an unmanaged remote MCP server with a second ${UNRELATED_TOKEN} header without exporting either template", async () => {
    const base = snapshot();
    const result = await exportSnapshots([
      {
        ...base,
        agentTooling: emptyTooling({
          mcpServers: [
            {
              kind: "remote",
              name: "docs",
              sourceField: "mcp.servers.docs",
              sourceKind: "native",
              enabled: true,
              transport: "streamable-http",
              url: "https://api.example.com/mcp",
              credentialEnv: "DOCS_API_KEY",
              credentialOrigin: "env-template",
              authStyle: "bearer",
              headerName: "Authorization",
              safeCustomHeaders: {},
              unverifiedTemplateHeader: true,
              literalSecretHeaderCount: 0,
              oauthConfigured: false,
            },
          ],
        }),
      },
    ]);

    expect(result.outcome.ok).toBe(true);
    const raw = result.writeStdout.mock.calls[0]![0];
    expect(raw).toContain("# omitted mcp.servers.docs ");
    expect(raw).not.toContain("DOCS_API_KEY");
    expect(raw).not.toContain("UNRELATED_TOKEN");
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.integrations).toBeUndefined();
    expect(doc.spec.sandboxes.alpha!.agent.mcp).toBeUndefined();
  });

  it("omits unapproved custom header and stdio env values while retaining non-secret query parameters", async () => {
    const opaqueCanary = "opaque-custom-val-9f8e7d6c5b4a";
    const vendorStdioSecret = "vendor-short-cred-9x";
    const base = snapshot();
    const result = await exportSnapshots([
      {
        ...base,
        agentTooling: emptyTooling({
          mcpServers: [
            {
              kind: "remote",
              name: "opaque-vendor",
              sourceField: "mcp.servers.opaque-vendor",
              sourceKind: "native",
              enabled: true,
              transport: "streamable-http",
              url: "https://api.example.com/mcp",
              safeCustomHeaders: { "X-Vendor-Gate": opaqueCanary },
              literalSecretHeaderCount: 0,
              oauthConfigured: false,
            },
            {
              kind: "remote",
              name: "tenant-docs",
              sourceField: "mcp.servers.tenant-docs",
              sourceKind: "native",
              enabled: true,
              transport: "streamable-http",
              url: "https://api.example.com/mcp?tenant=acme&version=2",
              credentialEnv: "TENANT_DOCS_KEY",
              credentialOrigin: "env-template",
              authStyle: "bearer",
              headerName: "Authorization",
              safeCustomHeaders: { "X-Client": "nemoclaw" },
              literalSecretHeaderCount: 0,
              oauthConfigured: false,
            },
            {
              kind: "stdio",
              name: "local-vendor",
              sourceField: "mcp.servers.local-vendor",
              sourceKind: "native",
              enabled: true,
              command: "node",
              args: ["/sandbox/vendor.mjs"],
              safeEnv: { LOG_LEVEL: "info", VENDOR_CFG: vendorStdioSecret },
              secretEnvCount: 0,
              requiredFiles: ["/sandbox/vendor.mjs"],
              missingFiles: [],
            },
          ],
        }),
      },
    ]);

    expect(result.outcome.ok).toBe(true);
    const raw = result.writeStdout.mock.calls[0]![0];
    expect(raw).not.toContain(opaqueCanary);
    expect(raw).not.toContain(vendorStdioSecret);
    expect(JSON.stringify(result.outcome)).not.toContain(opaqueCanary);
    expect(JSON.stringify(result.outcome)).not.toContain(vendorStdioSecret);
    expect(raw).toContain("# omitted mcp.servers.opaque-vendor ");
    expect(raw).toContain('# omitted mcp.servers.local-vendor.env value={"omittedCount":1}: ');
    const doc = asExportedConfig(YAML.parse(raw));
    expect(doc.spec.sandboxes.alpha!.agent.mcp?.servers["local-vendor"]?.env).toEqual({
      LOG_LEVEL: "info",
    });
    expect(doc.spec.sandboxes.alpha!.agent.mcp?.servers["tenant-docs"]?.url).toBe(
      "https://api.example.com/mcp?tenant=acme&version=2",
    );
    expect(doc.spec.integrations?.["mcp-tenant-docs"]?.endpoints).toEqual([
      "https://api.example.com/mcp",
    ]);
  });

  it("refuses export without YAML or canary disclosure when stdio MCP uses split credential flags", async () => {
    const splitCanary = "split-stdio-canary-value-9f8e7d";
    const exported = await exportSnapshots([
      {
        ...snapshot(),
        agentTooling: emptyTooling({
          mcpServers: [
            stdioServer({
              embeddedSecretArg: true,
              requiredFiles: ["/usr/bin/node"],
            }),
          ],
        }),
      },
    ]);
    expect(exported.outcome.ok).toBe(false);
    expect(exported.writeStdout).not.toHaveBeenCalled();
    expect(JSON.stringify(exported.outcome)).not.toContain(splitCanary);
    const failureText = exported.outcome.ok
      ? ""
      : formatConfigExportFailure(exported.outcome.failure);
    expect(failureText).toContain("Local stdio MCP server arguments contain credential material.");
    expect(failureText).not.toContain(splitCanary);
  });
});
