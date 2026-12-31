// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import {
  MCP_BRIDGE_ALLOWED_METHODS,
  buildMcpBridgePolicyKey,
} from "../../actions/sandbox/mcp-bridge-policy-render";
import { buildMcpBridgeProviderName } from "../../actions/sandbox/mcp-bridge-validation";
import { formatConfigExportFailure } from "../../cli/config-export-diagnostics";
import { mcpBridgeProviderType } from "../mcp-credential-target";
import { V1_CONFIGURING_MCP_SERVERS_URL } from "./export-omissions";
import {
  dcodeSnapshot,
  emptyObservedTooling,
  hermesSnapshot,
  snapshot,
} from "./export-source-test-fixture";
import { messagingSnapshot } from "./export-messaging-test-fixture";
import type { ObservedExportMcpBridge } from "./export-tooling-evidence";

const GITHUB_URL = "https://api.githubcopilot.com/mcp/";
const GITHUB_ENV = "GITHUB_MCP_TOKEN";

function mcpPolicyDocument(
  baseDocument: string,
  server: string,
  providerName: string,
  url: string,
  overrides: {
    readonly allowedIps?: readonly string[];
    readonly maxBodyBytes?: number;
    readonly denyTools?: readonly string[];
    readonly path?: string;
  } = {},
): string {
  const parsed = YAML.parse(baseDocument) as { network_policies: Record<string, unknown> };
  const parsedUrl = new URL(url);
  const key = buildMcpBridgePolicyKey(server);
  parsed.network_policies[key] = {
    name: key,
    endpoints: [
      {
        host: parsedUrl.hostname,
        port: Number(parsedUrl.port || 443),
        path: overrides.path ?? (parsedUrl.pathname || "/"),
        protocol: "mcp",
        enforcement: "enforce",
        ...(overrides.allowedIps ? { allowed_ips: [...overrides.allowedIps] } : {}),
        credential_binding: { provider: providerName },
        mcp: {
          ...(overrides.maxBodyBytes === undefined
            ? {}
            : { max_body_bytes: overrides.maxBodyBytes }),
          strict_tool_names: true,
          allow_all_known_mcp_methods: false,
        },
        rules: MCP_BRIDGE_ALLOWED_METHODS.map((method) => ({ allow: { method } })),
        ...(overrides.denyTools?.length
          ? { deny_rules: overrides.denyTools.map((tool) => ({ method: "tools/call", tool })) }
          : {}),
      },
    ],
    binaries: [{ path: "/usr/local/bin/openclaw" }],
  };
  return YAML.stringify(parsed);
}

function mcpBridge(
  server = "github",
  overrides: Partial<ObservedExportMcpBridge> = {},
): ObservedExportMcpBridge {
  return {
    server,
    integrationName: server,
    url: GITHUB_URL,
    credentialEnv: GITHUB_ENV,
    providerName: buildMcpBridgeProviderName("alpha", server),
    providerId: "mcp-provider-1",
    policyKey: buildMcpBridgePolicyKey(server),
    allowedMethods: [...MCP_BRIDGE_ALLOWED_METHODS],
    hasAllowedIps: true,
    hasMaxBodyBytes: true,
    denyTools: [],
    ...overrides,
  };
}

function mcpProvider(server = "github", credentialEnv = GITHUB_ENV) {
  return {
    gatewayName: "nemoclaw",
    workspace: "default",
    name: buildMcpBridgeProviderName("alpha", server),
    id: "mcp-provider-1",
    resourceVersion: "1",
    type: mcpBridgeProviderType(credentialEnv),
    credentialKeys: [credentialEnv],
    configKeys: [],
  };
}

function managedMcpSnapshot(
  agent: "openclaw" | "hermes",
  bridge: ObservedExportMcpBridge = mcpBridge(),
  policyOverrides: Parameters<typeof mcpPolicyDocument>[4] = {
    allowedIps: ["140.82.114.6"],
    maxBodyBytes: 131_072,
  },
) {
  const base = agent === "hermes" ? hermesSnapshot() : snapshot();
  return {
    ...base,
    sandbox: {
      ...base.sandbox,
      providerNames: [...base.sandbox.providerNames, bridge.providerName],
    },
    mcpProviders: [mcpProvider(bridge.server, bridge.credentialEnv)],
    policy: {
      ...base.policy,
      document: mcpPolicyDocument(
        base.policy.document,
        bridge.server,
        bridge.providerName,
        bridge.url,
        policyOverrides,
      ),
    },
    agentTooling: {
      ...emptyObservedTooling(),
      mcp: { bridges: [bridge], omitted: [] },
    },
  };
}

describe("config export MCP servers (#15306)", () => {
  it.each(["openclaw", "hermes"] as const)(
    "exports mcp add server on %s to kind: api mcp.rules, drops mcp_bridge_* rule, and reports allowed_ips and max_body_bytes as changed",
    async (agent) => {
      const exported = await exportSnapshots([managedMcpSnapshot(agent)]);

      expect(exported.outcome.ok).toBe(true);
      const raw = exported.writeStdout.mock.calls[0]![0];
      const parsed = YAML.parse(raw) as {
        spec: {
          integrations: Record<string, unknown>;
          sandboxes: Record<
            string,
            {
              agent: { integrationRefs: string[]; mcp: { servers: Record<string, unknown> } };
              network: { policy: { explicit: { network_policies: Record<string, unknown> } } };
            }
          >;
        };
      };

      expect(parsed.spec.integrations).toEqual({
        github: {
          kind: "api",
          endpoints: [GITHUB_URL],
          credential: { env: GITHUB_ENV },
          sandboxEnv: GITHUB_ENV,
          mcp: {
            rules: MCP_BRIDGE_ALLOWED_METHODS.map((method) => ({ allow: { method } })),
          },
        },
      });
      expect(parsed.spec.sandboxes.alpha?.agent.integrationRefs).toEqual(["github"]);
      expect(parsed.spec.sandboxes.alpha?.agent.mcp).toEqual({
        servers: {
          github: {
            transport: "streamable-http",
            url: GITHUB_URL,
            exposure: "harness_native",
            custom_headers: { Authorization: `Bearer \${${GITHUB_ENV}}` },
          },
        },
      });
      expect(
        parsed.spec.sandboxes.alpha?.network.policy.explicit.network_policies,
      ).not.toHaveProperty("mcp_bridge_github");
      expect(raw).toContain(
        "# changed network_policies.mcp_bridge_github.endpoints[0].allowed_ips",
      );
      expect(raw).toContain(
        "# changed network_policies.mcp_bridge_github.endpoints[0].mcp.max_body_bytes",
      );
    },
  );

  it.each([
    {
      label: "--deny-tool",
      bridge: mcpBridge("restricted", { denyTools: ["delete_repo"] }),
      policyOverrides: { allowedIps: ["140.82.114.6"], denyTools: ["delete_repo"] },
      expectedReason: "--deny-tool",
    },
    {
      label: "--trusted-private-host",
      bridge: mcpBridge("private", { trustedPrivateHost: "mcp.corp.internal" }),
      policyOverrides: { allowedIps: ["10.0.0.8"] },
      expectedReason: "--trusted-private-host",
    },
  ])(
    "omits managed MCP servers that use $label, drops their bridge rule, and keeps the rest of the export valid",
    async ({ bridge, policyOverrides, expectedReason }) => {
      const exported = await exportSnapshots([
        managedMcpSnapshot("openclaw", bridge, policyOverrides),
      ]);

      expect(exported.outcome.ok).toBe(true);
      const raw = exported.writeStdout.mock.calls[0]![0];
      const parsed = YAML.parse(raw) as {
        spec: {
          integrations?: Record<string, unknown>;
          sandboxes: {
            alpha: {
              agent: { mcp?: unknown };
              network: { policy: { explicit: { network_policies: Record<string, unknown> } } };
            };
          };
        };
      };
      expect(parsed.spec.integrations).toBeUndefined();
      expect(parsed.spec.sandboxes.alpha.agent.mcp).toBeUndefined();
      expect(
        parsed.spec.sandboxes.alpha.network.policy.explicit.network_policies,
      ).not.toHaveProperty(bridge.policyKey);
      expect(raw).toContain(`# omitted mcp.servers.${bridge.server}`);
      expect(raw).toContain(expectedReason);
      expect(raw).toContain(V1_CONFIGURING_MCP_SERVERS_URL);
    },
  );

  it("omits hand-added remote, stdio, OAuth, legacy mcporter, and Deep Agents MCP servers with docs link", async () => {
    const baseOpenClaw = snapshot();
    const openClawExport = await exportSnapshots([
      {
        ...baseOpenClaw,
        agentTooling: {
          ...emptyObservedTooling(),
          configuredMcpServers: [{ server: "local-stdio", sourceField: "mcp.servers.local-stdio" }],
          mcp: {
            bridges: [],
            omitted: [
              {
                server: "docs",
                sourceField: "mcp.servers.docs",
                reason: `not managed by \`nemoclaw <sandbox> mcp add\`; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`,
              },
              {
                server: "oauth-svc",
                sourceField: "mcp.servers.oauth-svc",
                reason: `not managed by \`nemoclaw <sandbox> mcp add\`; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`,
              },
              {
                server: "legacy-box",
                sourceField: "mcporter.mcpServers.legacy-box",
                reason: `legacy MCP entry is not carried over; configure manually per ${V1_CONFIGURING_MCP_SERVERS_URL}.`,
              },
            ],
          },
        },
      },
    ]);
    expect(openClawExport.outcome.ok).toBe(true);
    const openClawRaw = openClawExport.writeStdout.mock.calls[0]![0];
    expect(openClawRaw).toContain(`# omitted mcp.servers.docs`);
    expect(openClawRaw).toContain(`# omitted mcp.servers.local-stdio`);
    expect(openClawRaw).toContain(`# omitted mcp.servers.oauth-svc`);
    expect(openClawRaw).toContain(`# omitted mcporter.mcpServers.legacy-box`);
    expect(openClawRaw).toContain(V1_CONFIGURING_MCP_SERVERS_URL);

    const dcodeBase = dcodeSnapshot();
    const dcodeBridge = mcpBridge("github");
    const dcodeExport = await exportSnapshots([
      {
        ...dcodeBase,
        sandbox: {
          ...dcodeBase.sandbox,
          providerNames: [...dcodeBase.sandbox.providerNames, dcodeBridge.providerName],
        },
        mcpProviders: [mcpProvider(dcodeBridge.server, dcodeBridge.credentialEnv)],
        policy: {
          ...dcodeBase.policy,
          document: mcpPolicyDocument(
            dcodeBase.policy.document,
            dcodeBridge.server,
            dcodeBridge.providerName,
            dcodeBridge.url,
          ),
        },
        agentTooling: {
          ...emptyObservedTooling(),
          mcp: { bridges: [dcodeBridge], omitted: [] },
        },
      },
    ]);
    expect(dcodeExport.outcome.ok).toBe(true);
    const dcodeRaw = dcodeExport.writeStdout.mock.calls[0]![0];
    expect(dcodeRaw).toContain(`# omitted mcp.servers.github`);
    expect(dcodeRaw).toContain(V1_CONFIGURING_MCP_SERVERS_URL);
  });

  it("refuses drifted bridge state and integration name collisions without writing YAML", async () => {
    const conflictSource = managedMcpSnapshot(
      "openclaw",
      mcpBridge("github", { policyConflict: "Agent URL differs from live policy endpoint." }),
    );
    const conflictResult = await exportSnapshots([conflictSource]);
    expect(conflictResult.outcome.ok).toBe(false);
    expect(conflictResult.writeStdout).not.toHaveBeenCalled();
    expect(
      formatConfigExportFailure(
        conflictResult.outcome.ok ? (null as never) : conflictResult.outcome.failure,
      ),
    ).toContain("drifted");

    const discordBase = messagingSnapshot("openclaw", [{ id: "discord" }]);
    const collidingBridge = mcpBridge("discord");
    const collisionResult = await exportSnapshots([
      {
        ...discordBase,
        sandbox: {
          ...discordBase.sandbox,
          providerNames: [...discordBase.sandbox.providerNames, collidingBridge.providerName],
        },
        mcpProviders: [mcpProvider("discord", GITHUB_ENV)],
        policy: {
          ...discordBase.policy,
          document: mcpPolicyDocument(
            discordBase.policy.document,
            "discord",
            collidingBridge.providerName,
            collidingBridge.url,
          ),
        },
        agentTooling: {
          ...emptyObservedTooling(),
          mcp: { bridges: [collidingBridge], omitted: [] },
        },
      },
    ]);
    expect(collisionResult.outcome.ok).toBe(false);
    expect(collisionResult.writeStdout).not.toHaveBeenCalled();
    expect(
      formatConfigExportFailure(
        collisionResult.outcome.ok ? (null as never) : collisionResult.outcome.failure,
      ),
    ).toContain("ambiguous");
  });
});
