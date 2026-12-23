// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { expect } from "vitest";
import YAML from "yaml";
import {
  HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
  HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV,
  deriveHermesToolGatewayProviderName,
  deriveMcpBridgePolicyKey,
  deriveMcpBridgeProviderName,
} from "../mcp-credential-target";
import type { ObservedExportAgentTooling, ObservedStdioMcpServer } from "./export-tooling-evidence";
import { verifyExportSource } from "./verify-export-source";
import { resolveManagedStartupInferenceRoute } from "../../inference/gateway/route-contract";
import { fingerprintOpenShellSandboxId } from "../sandbox/openshell-identity";
import {
  buildManagedStartupProfile,
  type ManagedStartupProfileBuilderInput,
} from "../../onboard/managed-startup/profile-builder";
import type { SandboxEntry, SandboxWorkloadReceipt } from "../../state/registry/types";
import type {
  CanonicalExportPolicy,
  ObservedExportSnapshot,
  QualifiedExportSnapshot,
} from "./export-evidence";

export const sandboxId = "018f47e2-9d93-7d15-9c41-3ecf70b2550f";
export const fingerprint = fingerprintOpenShellSandboxId(sandboxId)!;
export const endpoint = "https://api.openai.com/v1";
export const imageRef = "ghcr.io/nvidia/nemoclaw/openclaw-sandbox@sha256:" + "a".repeat(64);
export const hermesImageRef = "ghcr.io/nvidia/nemoclaw/hermes-sandbox@sha256:" + "c".repeat(64);
export const dcodeImageRef =
  "ghcr.io/nvidia/nemoclaw/langchain-deepagents-code-sandbox@sha256:" + "d".repeat(64);
export const policy =
  "version: 1\nprocess:\n  run_as_user: sandbox\n  run_as_group: sandbox\nnetwork_policies:\n  api:\n    name: api\n    endpoints: [{host: api.example.com, port: 443}]\n    binaries: [{path: /usr/bin/curl}]\nfilesystem_policy:\n  include_workdir: false\n  read_only: [/usr]\n  read_write: [/sandbox]\n";
export const canonicalPolicy = {
  filesystem_policy: { include_workdir: false, read_only: ["/usr"], read_write: ["/sandbox"] },
  network_policies: {
    api: {
      binaries: [{ path: "/usr/bin/curl" }],
      endpoints: [{ host: "api.example.com", port: 443 }],
      name: "api",
    },
  },
  process: { run_as_group: "sandbox", run_as_user: "sandbox" },
  version: 1,
} as unknown as CanonicalExportPolicy;
export function profileInput(
  overrides: Partial<ManagedStartupProfileBuilderInput> = {},
): ManagedStartupProfileBuilderInput {
  return {
    agent: "openclaw",
    inference: {
      routeProvider: "openai",
      upstreamProvider: "openai-api",
      model: "gpt-5",
      routedBaseUrl: "https://inference.local/v1",
      upstreamEndpointUrl: null,
      api: "openai-responses",
      primaryModelRef: "openai/gpt-5",
      compatibility: {},
    },
    dashboard: {
      agent: "openclaw",
      mode: "loopback",
      url: "http://127.0.0.1:18789",
      port: 18_789,
      bindAddress: "127.0.0.1",
      wslExposure: false,
    },
    webSearch: null,
    toolDisclosure: "progressive",
    hermesToolGateways: [],
    messagingPlan: null,
    dcodeAutoApprovalMode: null,
    observabilityEnabled: null,
    environment: {},
    corporateCa: null,
    ...overrides,
  };
}

export function hermesProfileInput(): ManagedStartupProfileBuilderInput {
  return {
    ...profileInput(),
    agent: "hermes",
    inference: {
      ...profileInput().inference!,
      primaryModelRef: null,
      compatibility: null,
    },
    dashboard: {
      agent: "hermes",
      mode: "disabled",
      url: "http://127.0.0.1:18789",
      browserUrl: "http://127.0.0.1:18789",
      publicPort: null,
      internalPort: null,
      tuiEnabled: false,
    },
  };
}

export function dcodeProfileInput(
  overrides: Partial<ManagedStartupProfileBuilderInput> = {},
): ManagedStartupProfileBuilderInput {
  const route = resolveManagedStartupInferenceRoute(
    "langchain-deepagents-code",
    "openai-api",
    "gpt-5",
    "openai-completions",
    false,
  );
  return {
    ...profileInput(),
    agent: "langchain-deepagents-code",
    inference: {
      routeProvider: route.providerKey,
      upstreamProvider: "openai-api",
      model: "gpt-5",
      routedBaseUrl: route.inferenceBaseUrl,
      upstreamEndpointUrl: endpoint,
      api: "openai-completions",
      primaryModelRef: null,
      compatibility: null,
    },
    dashboard: { agent: "langchain-deepagents-code", mode: "disabled" },
    dcodeAutoApprovalMode: "disabled",
    observabilityEnabled: false,
    ...overrides,
  };
}

export function managedWorkload(
  input = profileInput(),
  reference = imageRef,
): Extract<SandboxWorkloadReceipt, { kind: "managed-image" }> {
  const built = buildManagedStartupProfile(input);
  return {
    schemaVersion: 1,
    kind: "managed-image",
    reference,
    platform: "linux/amd64",
    release: "v1.0.0",
    sourceRevision: "b".repeat(40),
    sourceCohort: "ghrun-1-1",
    capabilityContractVersion: 1,
    startupProfileContractVersion: 1,
    encodedProfile: built.encodedProfile,
    startupProfileSha256: built.startupProfileSha256,
    ...(built.corporateCaB64 === undefined ? {} : { corporateCaB64: built.corporateCaB64 }),
    credentialProxyReplayRequired: false,
    shared: true,
  };
}

export function entry(overrides: Partial<SandboxEntry> = {}): SandboxEntry {
  return {
    name: "alpha",
    agent: "openclaw",
    openshellDriver: "docker",
    lifecycleGeneration: "generation-1",
    lifecycleLiveIdentityFingerprint: fingerprint,
    gatewayName: "nemoclaw",
    gatewayPort: 8080,
    provider: "openai-api",
    model: "gpt-5",
    preferredInferenceApi: "openai-responses",
    endpointUrl: endpoint,
    credentialEnv: "OPENAI_API_KEY",
    imageTag: imageRef,
    workload: managedWorkload(),
    ...overrides,
  };
}

function hostedInference(): ObservedExportSnapshot["inference"] {
  return {
    topology: "hosted",
    provider: "openai-api",
    model: "gpt-5",
    api: "openai-responses",
    endpoint,
    endpointEvidence: {
      endpoint,
      provider: {
        gatewayName: "nemoclaw",
        workspace: "default",
        name: "openai-api",
        id: "provider-id",
        resourceVersion: "8",
      },
      source: { kind: "provider-config", key: "OPENAI_BASE_URL" },
    },
    credentialEnv: "OPENAI_API_KEY",
  };
}

export function snapshot(overrides: Partial<ObservedExportSnapshot> = {}): ObservedExportSnapshot {
  return {
    kind: "observed",
    sandboxName: "alpha",
    registry: entry(),
    sandbox: {
      sandboxId,
      fingerprint,
      resourceVersion: "7",
      workspace: "default",
      imageRef,
      providerNames: [],
      policyVersion: 3,
    },
    gateway: {
      name: "nemoclaw",
      port: 8080,
      management: "nemoclaw",
      stateRootOwned: true,
    },
    inference: hostedInference(),
    policy: {
      sandboxId,
      revision: "3",
      document: policy,
    },
    configuration: {
      sandboxId,
      workspace: "default",
      revision: 3,
      policyHash: "a".repeat(64),
      configRevision: "1",
      providerEnvRevision: "2",
      policySource: "sandbox",
      globalPolicyVersion: 0,
    },
    ...overrides,
  };
}

export function geminiSnapshot(): ObservedExportSnapshot {
  const base = snapshot();
  const endpoint = "https://generativelanguage.googleapis.com/v1beta/openai/";
  const model = "gemini-3.6-flash";
  const route = resolveManagedStartupInferenceRoute(
    "openclaw",
    "gemini-api",
    model,
    "openai-completions",
  );
  return {
    ...base,
    registry: entry({
      provider: "gemini-api",
      model,
      preferredInferenceApi: "openai-completions",
      endpointUrl: endpoint,
      credentialEnv: "GEMINI_API_KEY",
      workload: managedWorkload(
        profileInput({
          inference: {
            routeProvider: route.providerKey,
            upstreamProvider: "gemini-api",
            model,
            routedBaseUrl: route.inferenceBaseUrl,
            upstreamEndpointUrl: null,
            api: "openai-completions",
            primaryModelRef: route.primaryModelRef,
            compatibility: route.inferenceCompat ?? {},
          },
        }),
      ),
    }),
    inference: {
      ...base.inference,
      provider: "gemini-api",
      model,
      api: "openai-completions",
      endpoint,
      credentialEnv: "GEMINI_API_KEY",
      endpointEvidence: {
        endpoint,
        provider: {
          gatewayName: "nemoclaw",
          workspace: "default",
          name: "gemini-api",
          id: "gemini-provider-id",
          resourceVersion: "8",
        },
        source: { kind: "provider-config", key: "OPENAI_BASE_URL" },
      },
    },
  };
}

export function braveSnapshot(): ObservedExportSnapshot {
  const value = snapshot();
  return {
    ...value,
    registry: entry({
      webSearchEnabled: true,
      webSearchProvider: "brave",
      workload: managedWorkload(
        profileInput({ webSearch: { fetchEnabled: true, provider: "brave" } }),
      ),
    }),
    sandbox: { ...value.sandbox, providerNames: ["alpha-brave-search"] },
    webSearchProvider: {
      gatewayName: "nemoclaw",
      workspace: "default",
      name: "alpha-brave-search",
      id: "brave-provider-id",
      resourceVersion: "4",
      type: "brave",
      profileWorkspace: "default",
      profile: { id: "brave", source: "user", scope: "workspace", resourceVersion: "4" },
      credentialKeys: ["BRAVE_API_KEY"],
      configKeys: [],
    },
  };
}

export function hermesSnapshot(
  registryOverrides: Partial<SandboxEntry> = {},
): ObservedExportSnapshot {
  const workload = managedWorkload(hermesProfileInput(), hermesImageRef);
  return snapshot({
    registry: entry({
      agent: "hermes",
      imageTag: hermesImageRef,
      workload,
      hermesApiPort: 8642,
      ...registryOverrides,
    }),
    sandbox: { ...snapshot().sandbox, imageRef: hermesImageRef },
  });
}

export function tavilySnapshot(agent: "openclaw" | "hermes" = "openclaw"): ObservedExportSnapshot {
  const value = agent === "hermes" ? hermesSnapshot() : snapshot();
  const input = agent === "hermes" ? hermesProfileInput() : profileInput();
  const profileId = agent === "hermes" ? "tavily-hermes-v1" : "tavily";
  return {
    ...value,
    registry: {
      ...value.registry,
      webSearchEnabled: true,
      webSearchProvider: "tavily",
      workload: managedWorkload(
        { ...input, webSearch: { fetchEnabled: true, provider: "tavily" } },
        agent === "hermes" ? hermesImageRef : imageRef,
      ),
    },
    sandbox: { ...value.sandbox, providerNames: ["alpha-tavily-search"] },
    webSearchProvider: {
      gatewayName: "nemoclaw",
      workspace: "default",
      name: "alpha-tavily-search",
      id: "tavily-provider-id",
      resourceVersion: "4",
      type: profileId,
      profileWorkspace: "default",
      profile: { id: profileId, source: "user", scope: "workspace", resourceVersion: "4" },
      credentialKeys: ["TAVILY_API_KEY"],
      configKeys: [],
    },
  };
}

export function dcodeSnapshot(
  registryOverrides: Partial<SandboxEntry> = {},
): ObservedExportSnapshot {
  const base = snapshot();
  const workload = managedWorkload(dcodeProfileInput(), dcodeImageRef);
  return snapshot({
    registry: entry({
      agent: "langchain-deepagents-code",
      preferredInferenceApi: "openai-completions",
      imageTag: dcodeImageRef,
      workload,
      dcodeAutoApprovalMode: "disabled",
      observabilityEnabled: false,
      toolDisclosure: "progressive",
      webSearchEnabled: false,
      webSearchProvider: null,
      ...registryOverrides,
    }),
    sandbox: { ...base.sandbox, imageRef: dcodeImageRef },
    inference: {
      ...base.inference,
      api: "openai-completions",
      endpointEvidence: {
        ...base.inference.endpointEvidence!,
        source: { kind: "provider-config", key: "OPENAI_BASE_URL" },
      },
    },
  });
}

export function verify(
  value: ObservedExportSnapshot,
  requestedSandboxName = "alpha",
  policyRepresentable = true,
) {
  const identity = { sandboxId: value.policy.sandboxId, revision: value.policy.revision };
  const qualified = {
    ...value,
    policy: policyRepresentable
      ? { ...identity, kind: "verified", canonical: canonicalPolicy }
      : { ...identity, kind: "not-representable" },
  } as QualifiedExportSnapshot;
  return verifyExportSource(requestedSandboxName, qualified);
}

export function changeRetainedProfile(
  observed: ObservedExportSnapshot,
  change: (profile: Record<string, Record<string, unknown>>) => void,
) {
  const workload = observed.registry.workload as Extract<
    SandboxWorkloadReceipt,
    { kind: "managed-image" }
  >;
  expect(workload?.kind).toBe("managed-image");
  const value = JSON.parse(Buffer.from(workload.encodedProfile, "base64url").toString("utf8"));
  change(value);
  const serialized = JSON.stringify(value);
  const encodedProfile = Buffer.from(serialized).toString("base64url");
  return {
    ...observed,
    registry: {
      ...observed.registry,
      workload: {
        ...workload,
        encodedProfile,
        startupProfileSha256: createHash("sha256").update(encodedProfile).digest("hex"),
      },
    },
  };
}

const nousEndpoint = "https://inference-api.nousresearch.com/v1";
const hermesAuthModel = "moonshotai/kimi-k2.6";

export function hermesManagedAuthSnapshot(
  registryOverrides: Partial<SandboxEntry> = {},
): ObservedExportSnapshot {
  const api =
    registryOverrides.preferredInferenceApi === "anthropic-messages"
      ? "anthropic-messages"
      : "openai-completions";
  const endpointUrl = registryOverrides.endpointUrl ?? nousEndpoint;
  const workload = managedWorkload(
    {
      ...hermesProfileInput(),
      inference: {
        routeProvider: "inference",
        upstreamProvider: "hermes-provider",
        model: hermesAuthModel,
        routedBaseUrl: "https://inference.local/v1",
        upstreamEndpointUrl: null,
        api,
        primaryModelRef: null,
        compatibility: null,
      },
    },
    hermesImageRef,
  );
  const value = hermesSnapshot({
    provider: "hermes-provider",
    model: hermesAuthModel,
    preferredInferenceApi: api,
    endpointUrl,
    credentialEnv: "NOUS_API_KEY",
    hermesAuthMethod: "api_key",
    workload,
    ...registryOverrides,
  });
  return {
    ...value,
    inference: {
      topology: "hosted",
      provider: "hermes-provider",
      model: hermesAuthModel,
      api,
      endpoint: endpointUrl,
      endpointEvidence: {
        endpoint: endpointUrl,
        provider: {
          gatewayName: "nemoclaw",
          workspace: "default",
          name: "hermes-provider",
          id: "hermes-provider-id",
          resourceVersion: "9",
        },
        source: {
          kind: "provider-config",
          key: api === "anthropic-messages" ? "ANTHROPIC_BASE_URL" : "OPENAI_BASE_URL",
        },
      },
      credentialEnv: "NOUS_API_KEY",
    },
  };
}

export const tunedEnvironment = {
  NEMOCLAW_CONTEXT_WINDOW: "65536",
  NEMOCLAW_MAX_TOKENS: "8192",
  NEMOCLAW_REASONING: "true",
  NEMOCLAW_REASONING_EFFORT: "high",
  NEMOCLAW_AGENT_TIMEOUT: "900",
  NEMOCLAW_AGENT_HEARTBEAT_EVERY: "30m",
};

export function tunedSnapshot(environment: NodeJS.ProcessEnv = tunedEnvironment) {
  return snapshot({
    registry: entry({ workload: managedWorkload(profileInput({ environment })) }),
  });
}

export function compatibleSnapshot(
  environment: NodeJS.ProcessEnv,
  registryOverrides: Partial<SandboxEntry>,
) {
  const base = profileInput({ environment });
  const route = resolveManagedStartupInferenceRoute(
    "openclaw",
    "compatible-endpoint",
    "gpt-5",
    "openai-completions",
    false,
  );
  const input = {
    ...base,
    inference: {
      ...base.inference!,
      routeProvider: route.providerKey,
      upstreamProvider: "compatible-endpoint",
      api: "openai-completions" as const,
      routedBaseUrl: route.inferenceBaseUrl,
      primaryModelRef: route.primaryModelRef,
      compatibility: route.inferenceCompat ?? {},
    },
  };
  const observed = snapshot();
  return snapshot({
    registry: entry({
      provider: "compatible-endpoint",
      preferredInferenceApi: "openai-completions",
      workload: managedWorkload(input),
      ...registryOverrides,
    }),
    inference: {
      ...observed.inference!,
      provider: "compatible-endpoint",
      api: "openai-completions",
      endpointEvidence: {
        ...observed.inference!.endpointEvidence!,
        provider: {
          ...observed.inference!.endpointEvidence!.provider,
          name: "compatible-endpoint",
        },
      },
    },
  });
}

export function proxySnapshot(
  environment = { NEMOCLAW_PROXY_HOST: "proxy.internal", NEMOCLAW_PROXY_PORT: "3129" },
) {
  return {
    ...snapshot(),
    registry: { ...entry(), workload: managedWorkload(profileInput({ environment })) },
  } satisfies ObservedExportSnapshot;
}

export type ToolingAgent = "openclaw" | "hermes" | "langchain-deepagents-code";

export interface McpBridgePolicyFixtureOptions {
  readonly sandboxName?: string;
  readonly server?: string;
  readonly url?: string;
  readonly extraUrls?: readonly string[];
  readonly extraApiHosts?: readonly string[];
  readonly includeProviderPolicy?: boolean;
  readonly denyTools?: readonly string[];
  readonly allowedIps?: readonly string[];
  readonly enforcement?: string;
  readonly binaries?: ReadonlyArray<{ readonly path: string }>;
  readonly explicitRules?: ReadonlyArray<{
    readonly allow: { readonly method: string; readonly path: string };
  }>;
  readonly exactPath?: boolean;
  readonly restRepresentable?: boolean;
}

function buildRestBridgeFixtureEndpoint(
  parsedUrl: URL,
  providerName: string,
  resolved: Required<
    Omit<
      McpBridgePolicyFixtureOptions,
      "enforcement" | "allowedIps" | "binaries" | "explicitRules" | "exactPath"
    >
  > &
    Pick<
      McpBridgePolicyFixtureOptions,
      "enforcement" | "allowedIps" | "explicitRules" | "exactPath"
    >,
): Record<string, unknown> {
  const subtreePath = `${parsedUrl.pathname.replace(/\/+$/gu, "")}/**`;
  return {
    host: parsedUrl.hostname,
    port: 443,
    path: resolved.explicitRules || resolved.exactPath ? parsedUrl.pathname : subtreePath,
    protocol: "rest",
    credential_binding: { provider: providerName },
    ...(resolved.explicitRules
      ? { rules: resolved.explicitRules.map((rule) => ({ allow: { ...rule.allow } })) }
      : { access: "full" }),
    ...(resolved.enforcement ? { enforcement: resolved.enforcement } : {}),
    ...(resolved.allowedIps ? { allowed_ips: [...resolved.allowedIps] } : {}),
    ...(resolved.denyTools.length > 0
      ? { deny_rules: resolved.denyTools.map((tool) => ({ method: "tools/call", tool })) }
      : {}),
  };
}

function buildMcpBridgeFixtureEndpoint(
  targetUrl: string,
  providerName: string,
  resolved: Required<
    Omit<
      McpBridgePolicyFixtureOptions,
      "enforcement" | "allowedIps" | "binaries" | "explicitRules" | "exactPath"
    >
  > &
    Pick<
      McpBridgePolicyFixtureOptions,
      "enforcement" | "allowedIps" | "explicitRules" | "exactPath"
    >,
): Record<string, unknown> {
  const parsedUrl = new URL(targetUrl);
  if (resolved.restRepresentable) {
    return buildRestBridgeFixtureEndpoint(parsedUrl, providerName, resolved);
  }
  return {
    host: parsedUrl.hostname,
    port: 443,
    path: parsedUrl.pathname,
    protocol: "mcp",
    enforcement: resolved.enforcement ?? "enforce",
    allowed_ips: [...(resolved.allowedIps ?? ["93.184.216.34"])],
    credential_binding: { provider: providerName },
    mcp: {
      max_body_bytes: 131_072,
      strict_tool_names: true,
      allow_all_known_mcp_methods: false,
    },
    rules: [
      { allow: { method: "initialize" } },
      { allow: { method: "tools/list" } },
      { allow: { method: "tools/call" } },
    ],
    ...(resolved.denyTools.length > 0
      ? { deny_rules: resolved.denyTools.map((tool) => ({ method: "tools/call", tool })) }
      : {}),
  };
}

const DEFAULT_MCP_BRIDGE_FIXTURE = {
  sandboxName: "alpha",
  server: "bookings",
  url: "https://bookings.example.com/mcp",
  extraUrls: [] as readonly string[],
  extraApiHosts: [] as readonly string[],
  includeProviderPolicy: false,
  denyTools: [] as readonly string[],
  restRepresentable: true,
};

function defaultBridgeBinaries(
  options: McpBridgePolicyFixtureOptions,
): ReadonlyArray<{ readonly path: string }> {
  if (options.binaries !== undefined) return options.binaries;
  if (options.restRepresentable === false) {
    return [{ path: "/usr/local/bin/openclaw" }, { path: "/usr/local/bin/node" }];
  }
  return [{ path: "/**" }];
}

export function mcpBridgePolicyDocument(options: McpBridgePolicyFixtureOptions = {}): string {
  const resolved = { ...DEFAULT_MCP_BRIDGE_FIXTURE, ...options };
  const parsed = YAML.parse(policy) as {
    network_policies: Record<string, Record<string, unknown>> & {
      api: { endpoints: Array<{ host: string; port: number }> };
    };
  };
  for (const host of resolved.extraApiHosts) {
    parsed.network_policies.api.endpoints.push({ host, port: 443 });
  }
  if (resolved.includeProviderPolicy) {
    const providerPolicy = `_provider_${resolved.sandboxName}_mcp_${resolved.server}`;
    parsed.network_policies[providerPolicy] = { name: providerPolicy };
  }
  const providerName = deriveMcpBridgeProviderName(resolved.sandboxName, resolved.server);
  const policyKey = deriveMcpBridgePolicyKey(resolved.server);
  const binaries = defaultBridgeBinaries(options);
  parsed.network_policies[policyKey] = {
    name: policyKey,
    endpoints: [resolved.url, ...resolved.extraUrls].map((target) =>
      buildMcpBridgeFixtureEndpoint(target, providerName, resolved),
    ),
    binaries: binaries.map((entryItem) => ({ path: entryItem.path })),
  };
  return YAML.stringify(parsed);
}

const TOOLING_FIXTURE_MCP_SERVER = "bookings";
const TOOLING_FIXTURE_MCP_URL = "https://api.githubcopilot.com/mcp";
const TOOLING_FIXTURE_MCP_ENV = "BOOKINGS_API_KEY";
const TOOLING_FIXTURE_STDIO_SERVER = "local-notes";
const TOOLING_FIXTURE_MISSING_STDIO_SCRIPT = "/sandbox/missing-notes.mjs";

export function emptyObservedTooling(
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

function toolingBridgePolicy(sandboxName: string): string {
  return mcpBridgePolicyDocument({
    sandboxName,
    server: TOOLING_FIXTURE_MCP_SERVER,
    url: TOOLING_FIXTURE_MCP_URL,
    extraApiHosts: ["alerts.example.com", "openclaw.ai"],
    includeProviderPolicy: true,
  });
}

function fixtureManagedBookingsServer(sourceField: string) {
  return {
    kind: "remote" as const,
    name: TOOLING_FIXTURE_MCP_SERVER,
    sourceField,
    sourceKind: "native" as const,
    enabled: true,
    transport: "streamable-http",
    url: TOOLING_FIXTURE_MCP_URL,
    embeddedCredentials: false,
    credentialEnv: TOOLING_FIXTURE_MCP_ENV,
    credentialOrigin: "openshell-placeholder" as const,
    authStyle: "bearer" as const,
    headerName: "Authorization",
    safeCustomHeaders: {},
    literalSecretHeaderCount: 0,
    oauthConfigured: false,
  };
}

function fixtureBookingsProvider(id: string, resourceVersion: string) {
  return {
    gatewayName: "nemoclaw",
    workspace: "default",
    name: "alpha-mcp-bookings",
    id,
    resourceVersion,
    type: "nemoclaw-mcp-v1",
    credentialKeys: [TOOLING_FIXTURE_MCP_ENV],
    configKeys: [],
  };
}

function openClawToolingMcpServers(): ObservedExportAgentTooling["mcpServers"] {
  return [
    fixtureManagedBookingsServer(`mcp.servers.${TOOLING_FIXTURE_MCP_SERVER}`),
    {
      kind: "remote",
      name: "alerts",
      sourceField: "mcp.servers.alerts",
      sourceKind: "native",
      enabled: true,
      transport: "sse",
      url: "https://alerts.example.com/sse",
      embeddedCredentials: false,
      credentialEnv: TOOLING_FIXTURE_MCP_ENV,
      credentialOrigin: "env-template",
      authStyle: "header",
      headerName: "X-Api-Key",
      safeCustomHeaders: { "X-Client": "nemoclaw" },
      literalSecretHeaderCount: 0,
      oauthConfigured: false,
    },
    {
      kind: "stdio",
      name: TOOLING_FIXTURE_STDIO_SERVER,
      sourceField: `mcp.servers.${TOOLING_FIXTURE_STDIO_SERVER}`,
      sourceKind: "native",
      enabled: true,
      command: "node",
      args: [TOOLING_FIXTURE_MISSING_STDIO_SCRIPT],
      embeddedSecretArg: false,
      safeEnv: { LOG_LEVEL: "info" },
      secretEnvCount: 0,
      requiredFiles: [TOOLING_FIXTURE_MISSING_STDIO_SCRIPT],
      missingFiles: [TOOLING_FIXTURE_MISSING_STDIO_SCRIPT],
    },
  ];
}

function openClawToolingEvidence(): ObservedExportAgentTooling {
  return emptyObservedTooling({
    skills: {
      enabledSkills: [
        {
          name: "openclaw-skill-cli-fixture",
          path: "/sandbox/.openclaw/workspace/skills/openclaw-skill-cli-fixture",
          files: ["SKILL.md"],
        },
      ],
      configuredFolders: [],
      unresolvedDirectories: [],
      disabledSkills: [],
      bundled: { include: ["github"] },
    },
    mcpServers: openClawToolingMcpServers(),
    toolSettings: {
      enabledTools: ["read_file"],
      blockedTools: ["web_fetch"],
      openclawCodeMode: true,
      openclawNotifyOnExit: false,
      memoryCoreDreaming: true,
      omittedToolSettings: [],
      omittedPlugins: [
        {
          id: "custom-ext",
          sourceField: "plugins.entries.custom-ext",
          reason: "External OpenClaw plugins require manual volume migration.",
        },
      ],
    },
  });
}

function openClawToolingSnapshot() {
  const base = snapshot({
    registry: entry({
      toolDisclosure: "progressive",
      workload: managedWorkload(profileInput({ toolDisclosure: "progressive" })),
    }),
  });
  return {
    ...base,
    sandbox: {
      ...base.sandbox,
      providerNames: [...base.sandbox.providerNames, "alpha-mcp-bookings"],
    },
    mcpProviders: [fixtureBookingsProvider("mcp-provider-1", "2")],
    policy: { ...base.policy, document: toolingBridgePolicy("alpha") },
    agentTooling: openClawToolingEvidence(),
  };
}

function hermesToolingEvidence(): ObservedExportAgentTooling {
  return emptyObservedTooling({
    skills: {
      enabledSkills: [
        {
          name: "user-audit",
          path: "/sandbox/.hermes/skills/user-audit",
          files: ["SKILL.md"],
        },
      ],
      configuredFolders: [],
      unresolvedDirectories: [],
      disabledSkills: [],
      bundled: { exclude: ["bundled-core"] },
    },
    mcpServers: [fixtureManagedBookingsServer(`mcp_servers.${TOOLING_FIXTURE_MCP_SERVER}`)],
    toolSettings: {
      blockedTools: ["terminal"],
      hermesPluginControls: { auto_apply: false },
      omittedToolSettings: [],
      omittedPlugins: [],
    },
  });
}

function hermesToolingSnapshot() {
  const gatewayProvider = deriveHermesToolGatewayProviderName("alpha");
  const base = hermesSnapshot({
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
  });
  return {
    ...base,
    sandbox: {
      ...base.sandbox,
      providerNames: [...base.sandbox.providerNames, "alpha-mcp-bookings", gatewayProvider],
    },
    mcpProviders: [
      fixtureBookingsProvider("mcp-provider-2", "3"),
      {
        gatewayName: "nemoclaw",
        workspace: "default",
        name: gatewayProvider,
        id: "hermes-gw-1",
        resourceVersion: "1",
        type: HERMES_TOOL_GATEWAY_PROVIDER_PROFILE_TYPE,
        credentialKeys: [HERMES_TOOL_GATEWAY_REFRESH_CREDENTIAL_ENV],
        configKeys: [],
      },
    ],
    policy: { ...base.policy, document: toolingBridgePolicy("alpha") },
    agentTooling: hermesToolingEvidence(),
  };
}

function dcodeToolingSnapshot() {
  const base = dcodeSnapshot();
  return {
    ...base,
    sandbox: {
      ...base.sandbox,
      providerNames: [...base.sandbox.providerNames, "alpha-mcp-bookings"],
    },
    mcpProviders: [fixtureBookingsProvider("mcp-provider-3", "4")],
    policy: { ...base.policy, document: toolingBridgePolicy("alpha") },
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
      mcpServers: [fixtureManagedBookingsServer(`mcpServers.${TOOLING_FIXTURE_MCP_SERVER}`)],
      toolSettings: {
        blockedTools: [],
        omittedToolSettings: [],
        omittedPlugins: [],
      },
    }),
  };
}

export function stdioServer(
  overrides: Partial<ObservedStdioMcpServer> = {},
): ObservedStdioMcpServer {
  const name = overrides.name ?? "localCli";
  return {
    kind: "stdio" as const,
    name,
    sourceField: `mcp.servers.${name}`,
    sourceKind: "native" as const,
    enabled: true,
    command: "/usr/bin/node",
    args: [] as string[],
    safeEnv: {} as Record<string, string>,
    secretEnvCount: 0,
    requiredFiles: [] as string[],
    missingFiles: [] as string[],
    ...overrides,
  };
}

export function toolingSnapshot(agent: ToolingAgent) {
  if (agent === "openclaw") return openClawToolingSnapshot();
  if (agent === "hermes") return hermesToolingSnapshot();
  return dcodeToolingSnapshot();
}
