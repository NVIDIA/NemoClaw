// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";

import { SHIPPED_MANAGED_IMAGE_AGENTS } from "./managed-image/contract";
import {
  MANAGED_STARTUP_COMPLETION_FILE,
  MANAGED_STARTUP_MERGED_CA_FILE,
  MANAGED_STARTUP_RUNTIME_ENV_FILE,
} from "./managed-startup/image-runtime";
import {
  MANAGED_STARTUP_SHARED_COMMIT_RECEIPT_DIRECTORY,
  MANAGED_STARTUP_SHARED_ROLLBACK_RECEIPT_DIRECTORY,
  MANAGED_STARTUP_SHARED_TRANSACTION_DIRECTORY,
} from "./managed-startup/shared-state-transaction";
import { prepareInitialSandboxCreatePolicy } from "./initial-policy";
import { dockerfileInstructions } from "./dockerfile-tool-disclosure-contract";
import { resolveTierPresets } from "../policy/tiers";
import { listPresets } from "../policy";
import {
  customNativeProvider,
  boundCustomNativeProfile,
} from "../inference/native-provider/custom";
import { nativeProviderLifecycle } from "../inference/native-provider";
import { assertOpenShellPolicyEndpointPins } from "../adapters/openshell/policy-boundary";

type PolicyRule = {
  allow?: {
    method?: string;
    path?: string;
  };
};

type PolicyEndpoint = {
  host?: string;
  port?: number;
  path?: string;
  access?: string;
  protocol?: string;
  enforcement?: string;
  tls?: string;
  allowed_ips?: string[];
  request_body_credential_rewrite?: boolean;
  credential_binding?: { provider?: string };
  rules?: PolicyRule[];
};

type PolicyEntry = {
  binaries?: Array<{ path?: string }>;
  endpoints?: PolicyEndpoint[];
};

type PolicyDocument = {
  filesystem_policy?: { read_only?: string[]; read_write?: string[] };
  network_policies?: Record<string, PolicyEntry>;
};

const cleanupFns: Array<() => boolean | undefined> = [];

afterEach(() => {
  for (const cleanup of cleanupFns.splice(0)) {
    cleanup();
  }
});

function repoPath(...segments: string[]): string {
  return path.join(import.meta.dirname, "..", "..", "..", ...segments);
}

function normalizeFilesystemPolicyPath(policyPath: string): string {
  return path.posix.normalize(policyPath).replace(/\/+$/, "") || "/";
}

function filesystemPolicyAncestors(policyPath: string): string[] {
  const segments = normalizeFilesystemPolicyPath(policyPath).split("/").filter(Boolean);
  return [
    "/",
    ...segments.slice(0, -1).map((_, index) => `/${segments.slice(0, index + 1).join("/")}`),
  ];
}

function readPreparedPolicy(prepared: {
  policyPath: string;
  cleanup?: () => boolean;
}): PolicyDocument {
  cleanupFns.push(() => prepared.cleanup?.());
  return YAML.parse(fs.readFileSync(prepared.policyPath, "utf-8")) as PolicyDocument;
}

describe("initial sandbox policy real preset merge", () => {
  it.each(["hermes", undefined])(
    "preserves Hermes NVIDIA access with a canonical custom endpoint and agent %s (#14013)",
    (agentName) => {
      const basePath = repoPath("agents", "hermes", "policy-additions.yaml");
      const base = YAML.parse(fs.readFileSync(basePath, "utf8")) as PolicyDocument;
      const definition = customNativeProvider({
        provider: "compatible-endpoint",
        endpointUrl: "https://integrate.api.nvidia.com/v1",
        api: "openai-completions",
        credentialEnv: "COMPATIBLE_API_KEY",
        allowedIps: ["8.8.8.8"],
      });
      const policy = readPreparedPolicy(
        prepareInitialSandboxCreatePolicy(basePath, [], {
          agentName,
          inferenceProvider: definition.providerName,
          nativeHostedProviderAttachment: {
            schemaVersion: 1,
            providerId: "hermes-custom-provider",
            profileId: definition.profileId,
            providerName: definition.providerName,
            endpointUrl: definition.endpointUrl,
            allowedIps: definition.allowedIps,
            custom: definition.custom,
          },
        }),
      );
      expect(policy.network_policies?.nvidia).toEqual(base.network_policies?.nvidia);
      expect(policy.network_policies?.native_hosted_inference?.endpoints).toContainEqual(
        expect.objectContaining({ host: "integrate.api.nvidia.com", allowed_ips: ["8.8.8.8"] }),
      );
    },
  );
  it.each(["openai-completions", "openai-responses"])(
    "creates a Balanced OpenClaw policy for a pinned NVIDIA-compatible %s endpoint (#14013)",
    (api) => {
      const definition = customNativeProvider({
        provider: "compatible-endpoint",
        endpointUrl: "https://integrate.api.nvidia.com/v1",
        api,
        credentialEnv: "COMPATIBLE_API_KEY",
        allowedIps: ["8.8.8.8"],
      });
      const prepared = prepareInitialSandboxCreatePolicy(
        repoPath("nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"),
        [],
        {
          agentName: "openclaw",
          policyTier: "balanced",
          inferenceProvider: definition.providerName,
          nativeHostedProviderAttachment: {
            schemaVersion: 1,
            providerId: "test-custom-provider",
            profileId: definition.profileId,
            providerName: definition.providerName,
            endpointUrl: definition.endpointUrl,
            allowedIps: definition.allowedIps,
            custom: definition.custom,
          },
        },
      );
      const policy = readPreparedPolicy(prepared);
      const document = fs.readFileSync(prepared.policyPath, "utf8");
      expect(() =>
        assertOpenShellPolicyEndpointPins(document, definition.endpoint, definition.allowedIps!),
      ).not.toThrow();
      // OpenShell projects this profile when sandbox creation attaches the provider.
      // The base policy must not retain a second copy after that provider is detached.
      expect(policy.network_policies).not.toHaveProperty("native_hosted_inference");
      const profile = YAML.parse(
        boundCustomNativeProfile(
          definition,
          nativeProviderLifecycle(definition).nativeProviderProfilePath(),
        ),
      );
      expect(profile.endpoints).toEqual([
        expect.objectContaining({
          host: "integrate.api.nvidia.com",
          allowed_ips: ["8.8.8.8"],
          port: 443,
          protocol: "rest",
          enforcement: "enforce",
          rules: [
            { allow: { method: "GET", path: "/v1/models" } },
            {
              allow: {
                method: "POST",
                path: api === "openai-responses" ? "/v1/responses" : "/v1/chat/completions",
              },
            },
          ],
        }),
      ]);
      expect(policy.network_policies).not.toHaveProperty("nvidia");
      expect(policy.network_policies).toHaveProperty("managed_inference");
    },
  );
  it.each(["openai", null, "nvidia-prod"])(
    "does not add native NVIDIA access without its selected attachment [%#] (#12822)",
    (inferenceProvider) => {
      const policy = readPreparedPolicy(
        prepareInitialSandboxCreatePolicy(
          repoPath("nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"),
          [],
          { agentName: "openclaw", inferenceProvider },
        ),
      );
      expect(policy.network_policies).not.toHaveProperty("native_nvidia_inference");
    },
  );
  it.each([
    { agent: "openclaw", path: ["nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"] },
    { agent: "hermes", path: ["agents", "hermes", "policy-additions.yaml"] },
    {
      agent: "langchain-deepagents-code",
      path: ["agents", "langchain-deepagents-code", "policy-additions.yaml"],
    },
    { agent: "pi", path: ["agents", "pi", "policy-additions.yaml"] },
    { agent: "nemocua", path: ["agents", "nemocua", "policy-additions.yaml"] },
  ])(
    "permits scoped native NVIDIA verification without optional presets for $agent (#12822)",
    ({ agent, path: policyPath }) => {
      const policy = readPreparedPolicy(
        prepareInitialSandboxCreatePolicy(repoPath(...policyPath), [], {
          agentName: agent,
          inferenceProvider: "nemoclaw-nvidia-prod-v1",
        }),
      );
      const curlRules = Object.values(policy.network_policies ?? {})
        .filter((entry) => entry.binaries?.some(({ path }) => path === "/usr/bin/curl"))
        .flatMap((entry) => entry.endpoints ?? [])
        .filter(({ host }) => host === "integrate.api.nvidia.com");
      expect(curlRules).toEqual([
        {
          host: "integrate.api.nvidia.com",
          port: 443,
          protocol: "rest",
          enforcement: "enforce",
          rules: [
            { allow: { method: "GET", path: "/v1/models" } },
            { allow: { method: "POST", path: "/v1/chat/completions" } },
          ],
        },
      ]);
      expect(policy.network_policies?.native_nvidia_inference?.binaries).toEqual([
        { path: "/usr/local/bin/node" },
        { path: "/usr/bin/node" },
        { path: "/opt/hermes/.venv/bin/python" },
        { path: "/opt/hermes/.venv/bin/python3" },
        { path: "/usr/bin/python3.13" },
        { path: "/opt/venv/bin/python3" },
        { path: "/usr/local/bin/curl" },
        { path: "/usr/bin/curl" },
      ]);
    },
  );
  const managedImagePolicyPathsByAgent = {
    openclaw: [["nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"]],
    hermes: [["agents", "hermes", "policy-additions.yaml"]],
    "langchain-deepagents-code": [["agents", "langchain-deepagents-code", "policy-additions.yaml"]],
  } as const satisfies Record<
    (typeof SHIPPED_MANAGED_IMAGE_AGENTS)[number],
    readonly (readonly string[])[]
  >;

  const managedImagePolicyCases = SHIPPED_MANAGED_IMAGE_AGENTS.flatMap((agent) =>
    managedImagePolicyPathsByAgent[agent].map((policyPath) => ({ path: policyPath, agent })),
  );
  const shippingPolicyCases = managedImagePolicyCases.filter(
    ({ agent }) => agent !== "langchain-deepagents-code",
  );
  const managedStartupExchangePaths = [
    MANAGED_STARTUP_MERGED_CA_FILE,
    MANAGED_STARTUP_RUNTIME_ENV_FILE,
    MANAGED_STARTUP_COMPLETION_FILE,
  ] as const;
  const protectedManagedStartupPaths = [
    MANAGED_STARTUP_SHARED_ROLLBACK_RECEIPT_DIRECTORY,
    MANAGED_STARTUP_SHARED_TRANSACTION_DIRECTORY,
    MANAGED_STARTUP_SHARED_COMMIT_RECEIPT_DIRECTORY,
  ] as const;
  it("covers the complete shipped managed startup trust policy matrix", () => {
    const policyIdentities = managedImagePolicyCases.map(
      ({ path: policyPath, agent }) => `${agent}:${policyPath.join("/")}`,
    );

    expect(Object.keys(managedImagePolicyPathsByAgent)).toEqual([...SHIPPED_MANAGED_IMAGE_AGENTS]);
    expect(policyIdentities).toHaveLength(3);
    expect(new Set(policyIdentities).size).toBe(policyIdentities.length);
    expect(managedStartupExchangePaths.map((exchangePath) => path.dirname(exchangePath))).toEqual([
      "/tmp",
      "/tmp",
      "/tmp",
    ]);
  });

  it.each([
    "/run/nemoclaw/managed-gateway-expected-exit",
    "/opt/nemo-relay/plugins/switchyard",
    "/opt/nemoclaw-hermes-config",
  ])("lets Hermes read the immutable runtime resource %s", (resource) => {
    const prepared = prepareInitialSandboxCreatePolicy(
      repoPath("agents", "hermes", "policy-additions.yaml"),
      [],
      { agentName: "hermes" },
    );
    const policy = readPreparedPolicy(prepared);

    expect(policy.filesystem_policy?.read_only).toContain(resource);
    expect(policy.filesystem_policy?.read_write).not.toContain(resource);
  });

  it.each(["startup", "coordinator", "sibling", "ownership"] as const)(
    "allows the OpenClaw restore %s path as read-only code",
    (role) => {
      const source = fs.readFileSync(repoPath("scripts", "nemoclaw-start.sh"), "utf8");
      const coordinator = source.match(
        /"\$node_bin" (\/\S+\/openclaw-legacy-migrations\.mts)/u,
      )?.[1];
      expect(coordinator).toBeDefined();
      const prepared = prepareInitialSandboxCreatePolicy(
        repoPath("nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"),
        [],
        { agentName: "openclaw" },
      );
      const policy = readPreparedPolicy(prepared);
      const installation = dockerfileInstructions(fs.readFileSync(repoPath("Dockerfile"), "utf8"))
        .find((instruction) =>
          instruction.text.startsWith("COPY scripts/lib/openclaw-legacy-migrations.mts "),
        )
        ?.text.split(/\s+/u);
      const directory = installation!.at(-1)!;
      const installed = {
        startup: coordinator!,
        coordinator: path.posix.join(directory, "openclaw-legacy-migrations.mts"),
        sibling: path.posix.join(directory, "openclaw-legacy-session-admission.mts"),
        ownership: path.posix.join(directory, "openclaw-gateway-owner.mts"),
      }[role];
      const ancestors = new Set([...filesystemPolicyAncestors(installed), installed]);
      expect(
        policy.filesystem_policy?.read_only?.some((grant) =>
          ancestors.has(normalizeFilesystemPolicyPath(grant)),
        ),
        `restore runtime cannot read ${installed}`,
      ).toBe(true);
      expect(
        policy.filesystem_policy?.read_write?.some((grant) =>
          ancestors.has(normalizeFilesystemPolicyPath(grant)),
        ),
        `restore runtime must not modify ${installed}`,
      ).toBe(false);
    },
  );

  it.each(managedImagePolicyCases)(
    "uses the existing sticky temporary exchange for $agent managed startup handoff (#11905)",
    (policyCase) => {
      const prepared = prepareInitialSandboxCreatePolicy(repoPath(...policyCase.path), [], {
        agentName: policyCase.agent,
      });
      const policy = readPreparedPolicy(prepared);

      expect(policy.filesystem_policy?.read_write, policyCase.path.join("/")).toContain("/tmp");
    },
  );

  it.each(
    managedImagePolicyCases.flatMap((policyCase) =>
      protectedManagedStartupPaths.map((protectedPath) => ({ policyCase, protectedPath })),
    ),
  )(
    "keeps $protectedPath inaccessible in $policyCase.agent policy $policyCase.path (#9357)",
    ({ policyCase, protectedPath }) => {
      const prepared = prepareInitialSandboxCreatePolicy(repoPath(...policyCase.path), [], {
        agentName: policyCase.agent,
      });
      const policy = readPreparedPolicy(prepared);
      const grantedPaths = [
        ...(policy.filesystem_policy?.read_only ?? []),
        ...(policy.filesystem_policy?.read_write ?? []),
      ].map(normalizeFilesystemPolicyPath);
      const exposingGrants = new Set([
        ...filesystemPolicyAncestors(protectedPath),
        normalizeFilesystemPolicyPath(protectedPath),
      ]);

      expect(
        grantedPaths.filter((candidate) => exposingGrants.has(candidate)),
        `${policyCase.path.join("/")} exposes ${protectedPath}`,
      ).toEqual([]);
    },
  );

  it.each([
    {
      path: ["nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"],
      agent: "openclaw",
    },
    { path: ["agents", "hermes", "policy-additions.yaml"], agent: "hermes" },
    {
      path: ["agents", "langchain-deepagents-code", "policy-additions.yaml"],
      agent: "langchain-deepagents-code",
    },
    { path: ["agents", "nemocua", "policy-additions.yaml"], agent: "nemocua" },
  ])(
    "keeps $agent on the provider-neutral inference.local route without host-native inference egress",
    ({ path: policyPath, agent }) => {
      const effective = readPreparedPolicy(
        prepareInitialSandboxCreatePolicy(repoPath(...policyPath), [], { agentName: agent }),
      );
      const endpoints = Object.values(effective.network_policies ?? {}).flatMap(
        (policy) => policy.endpoints ?? [],
      );

      expect(endpoints).toContainEqual(
        expect.objectContaining({ host: "inference.local", port: 443 }),
      );
      expect(
        endpoints.filter(
          (endpoint) =>
            endpoint.host === "host.openshell.internal" &&
            [8000, 8001, 8081, 11434, 11435].includes(endpoint.port ?? 0),
        ),
      ).toEqual([]);
    },
  );

  it("limits NemoCUA managed inference to the prepared image clients (#9649)", () => {
    const effective = readPreparedPolicy(
      prepareInitialSandboxCreatePolicy(
        repoPath("agents", "nemocua", "policy-additions.yaml"),
        [],
        { agentName: "nemocua" },
      ),
    );

    const managedInference = effective.network_policies?.managed_inference;

    expect(effective.filesystem_policy?.read_write).toContain("/tmp");
    expect(managedInference).toEqual({
      name: "managed_inference",
      endpoints: [
        {
          host: "inference.local",
          port: 443,
          protocol: "rest",
          enforcement: "enforce",
          rules: [
            { allow: { method: "POST", path: "/v1/chat/completions" } },
            { allow: { method: "POST", path: "/v1/responses" } },
            { allow: { method: "GET", path: "/v1/models" } },
            { allow: { method: "GET", path: "/v1/models/**" } },
          ],
        },
      ],
      binaries: [
        { path: "/usr/bin/python3" },
        { path: "/usr/local/bin/python3" },
        { path: "/usr/bin/curl" },
      ],
    });
    expect(managedInference?.endpoints?.[0]).not.toHaveProperty("access");
  });

  it("uses Hermes channel YAML when the Hermes base policy path implies the agent", () => {
    const prepared = prepareInitialSandboxCreatePolicy(
      repoPath("agents", "hermes", "policy-additions.yaml"),
      ["discord", "slack"],
      { sandboxName: "hermes-channel" },
    );
    const policy = readPreparedPolicy(prepared);

    expect(prepared.appliedPresets).toEqual(["discord", "slack"]);

    const slackBinaries =
      policy.network_policies?.slack?.binaries?.map((binary) => binary.path) ?? [];
    expect(slackBinaries).toEqual([
      "/usr/local/bin/hermes",
      "/usr/bin/python3*",
      "/usr/bin/python3.13",
      "/opt/hermes/.venv/bin/python3",
      "/opt/hermes/.venv/bin/python",
    ]);

    const discordBinaries =
      policy.network_policies?.discord?.binaries?.map((binary) => binary.path) ?? [];
    expect(discordBinaries).toEqual([
      "/opt/hermes/.venv/bin/python3",
      "/opt/hermes/.venv/bin/python",
      "/usr/bin/python3",
      "/usr/bin/python3.13",
    ]);
    expect(discordBinaries).not.toContain("/usr/bin/python3*");
    expect(discordBinaries).not.toContain("/usr/bin/node");

    const boundProviders =
      policy.network_policies?.discord?.endpoints
        ?.map((endpoint) => endpoint.credential_binding?.provider)
        .filter(Boolean) ?? [];
    expect(boundProviders).toEqual([
      "hermes-channel-discord-bridge",
      "hermes-channel-discord-bridge",
      "hermes-channel-discord-bridge",
    ]);

    const discordRules =
      policy.network_policies?.discord?.endpoints
        ?.find((endpoint) => endpoint.host === "discord.com")
        ?.rules?.map((rule) => rule.allow) ?? [];
    expect(discordRules).not.toContainEqual({ method: "PUT", path: "/**" });
    expect(discordRules).not.toContainEqual({ method: "PATCH", path: "/**" });
  });

  it("lets the OpenClaw Discord bot manage its own application commands (#7298)", () => {
    const prepared = prepareInitialSandboxCreatePolicy(
      repoPath("nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"),
      [],
      {
        agentName: "openclaw",
        additionalPresets: ["discord"],
        sandboxName: "openclaw-discord",
      },
    );
    const policy = readPreparedPolicy(prepared);

    const discordRules =
      policy.network_policies?.discord?.endpoints
        ?.find((endpoint) => endpoint.host === "discord.com")
        ?.rules?.map((rule) => rule.allow) ?? [];
    expect(discordRules).toContainEqual({
      method: "DELETE",
      path: "/api/v*/applications/*/commands/*",
    });
    expect(discordRules).toContainEqual({
      method: "DELETE",
      path: "/api/v*/channels/*/messages/*",
    });
    expect(discordRules).not.toContainEqual({
      method: "DELETE",
      path: "/**",
    });
    expect(discordRules).not.toContainEqual({
      method: "DELETE",
      path: "/api/v*/guilds/*",
    });
  });

  it("keeps create-time messaging presets unbound until the channel is configured (#10273)", () => {
    const prepared = prepareInitialSandboxCreatePolicy(
      repoPath("nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"),
      [],
      {
        agentName: "openclaw",
        additionalPresets: ["discord"],
        sandboxName: "discord-egress",
      },
    );
    const endpoints = readPreparedPolicy(prepared).network_policies?.discord?.endpoints ?? [];

    expect(endpoints.length).toBeGreaterThan(0);
    expect(endpoints.every((endpoint) => endpoint.credential_binding === undefined)).toBe(true);
  });

  it("grants Hermes DRM name discovery without GPU device access", () => {
    const policy = readPreparedPolicy(
      prepareInitialSandboxCreatePolicy(repoPath("agents", "hermes", "policy-additions.yaml"), [], {
        agentName: "hermes",
      }),
    );
    const readOnly = policy.filesystem_policy?.read_only ?? [];
    const readWrite = policy.filesystem_policy?.read_write ?? [];
    expect(readOnly).toContain("/sys/class/drm");
    expect([...readOnly, ...readWrite]).not.toEqual(expect.arrayContaining(["/dev/dri"]));
    expect(readWrite).not.toContain("/sys/class/drm");
  });

  it.each(shippingPolicyCases)(
    "prepares $agent policy $path with writable PTY devices but not their symlink",
    (policyCase) => {
      const prepared = prepareInitialSandboxCreatePolicy(repoPath(...policyCase.path), [], {
        agentName: policyCase.agent,
      });
      const policy = readPreparedPolicy(prepared);
      const readWrite = policy.filesystem_policy?.read_write ?? [];

      expect(readWrite, policyCase.path.join("/")).toContain("/dev/pts");
      expect(readWrite, policyCase.path.join("/")).not.toContain("/dev/ptmx");
    },
  );

  it.each(
    managedImagePolicyCases.flatMap((policyCase) =>
      ["/", "/var", "/var/lib", "/var/lib/dpkg"].map((writableAncestor) => ({
        policyCase,
        writableAncestor,
      })),
    ),
  )(
    "grants $policyCase.agent policy $policyCase.path read-only package access without writable $writableAncestor (#8467)",
    ({ policyCase, writableAncestor }) => {
      const prepared = prepareInitialSandboxCreatePolicy(repoPath(...policyCase.path), [], {
        agentName: policyCase.agent,
      });
      const policy = readPreparedPolicy(prepared);
      const readOnly = policy.filesystem_policy?.read_only ?? [];
      const readWrite = policy.filesystem_policy?.read_write ?? [];

      expect(readOnly, policyCase.path.join("/")).toContain("/var/lib/dpkg");
      expect(readWrite, policyCase.path.join("/")).not.toContain(writableAncestor);
    },
  );

  it.each(
    [
      {
        path: repoPath("nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"),
        agent: "openclaw",
      },
      { path: repoPath("agents", "hermes", "policy-additions.yaml"), agent: "hermes" },
    ].flatMap((policyCase) =>
      ["slack.com", "api.slack.com", "hooks.slack.com"].map((host) => ({ policyCase, host })),
    ),
  )(
    "replaces permissive Slack access with credential-bound channel policy for $policyCase.agent on $host",
    ({ policyCase, host }) => {
      const sandboxName = policyCase.agent === "openclaw" ? "oc-slack" : "hm-slack";
      const effective = readPreparedPolicy(
        prepareInitialSandboxCreatePolicy(policyCase.path, ["slack"], {
          agentName: policyCase.agent,
          sandboxName,
        }),
      );
      const slackEndpoints = effective.network_policies?.slack?.endpoints ?? [];
      const endpoints = slackEndpoints.filter((candidate) => candidate.host === host);
      expect(endpoints.length, `${policyCase.agent}:${host}`).toBeGreaterThan(0);
      expect(endpoints).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            protocol: "rest",
            request_body_credential_rewrite: true,
            credential_binding: {
              provider:
                host === "slack.com"
                  ? expect.stringMatching(new RegExp(`^${sandboxName}-slack-(?:app|bridge)$`, "u"))
                  : `${sandboxName}-slack-bridge`,
            },
          }),
        ]),
      );
      expect(endpoints).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ access: "full" })]),
      );
    },
  );

  it("materializes Hermes Discord credential bindings from the target sandbox name", () => {
    const sandboxName = "hermes-discord-e2e";
    const effective = readPreparedPolicy(
      prepareInitialSandboxCreatePolicy(
        repoPath("agents", "hermes", "policy-additions.yaml"),
        ["discord"],
        { agentName: "hermes", sandboxName },
      ),
    );
    const endpoints = effective.network_policies?.discord?.endpoints ?? [];
    const credentialEndpoints = endpoints.filter((endpoint) =>
      ["discord.com", "gateway.discord.gg", "*.discord.gg"].includes(endpoint.host ?? ""),
    );

    expect(credentialEndpoints.map((endpoint) => endpoint.host).sort()).toEqual([
      "*.discord.gg",
      "discord.com",
      "gateway.discord.gg",
    ]);
    expect(credentialEndpoints.map((endpoint) => endpoint.credential_binding?.provider)).toEqual([
      `${sandboxName}-discord-bridge`,
      `${sandboxName}-discord-bridge`,
      `${sandboxName}-discord-bridge`,
    ]);
    expect(JSON.stringify(effective)).not.toContain("{sandboxName}");
  });

  it.each(
    [
      {
        agent: "openclaw",
        path: ["nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"],
      },
      { agent: "hermes", path: ["agents", "hermes", "policy-additions.yaml"] },
    ].flatMap((policyCase) =>
      ["idc-3.weixin.qq.com", "idc-37.weixin.qq.com"].map((idcHost) => ({
        ...policyCase,
        idcHost,
      })),
    ),
  )(
    "includes only the captured exact WeChat IDC endpoint $idcHost at $agent creation (#10606)",
    ({ agent, idcHost, path: policyPath }) => {
      const sandboxName = `${agent}-wechat-idc`;
      const effective = readPreparedPolicy(
        prepareInitialSandboxCreatePolicy(repoPath(...policyPath), ["wechat"], {
          agentName: agent,
          sandboxName,
          messagingConfig: { WECHAT_BASE_URL: `https://${idcHost}` },
        }),
      );
      const endpoints = effective.network_policies?.wechat_bridge?.endpoints ?? [];
      const configured = endpoints.find((endpoint) => endpoint.host === idcHost);

      expect(configured).toMatchObject({
        host: idcHost,
        port: 443,
        protocol: "rest",
        enforcement: "enforce",
        credential_binding: { provider: `${sandboxName}-wechat-bridge` },
        rules: [
          { allow: { method: "GET", path: "/**" } },
          { allow: { method: "POST", path: "/**" } },
        ],
      });
      expect(endpoints.filter((endpoint) => endpoint.host?.startsWith("idc-"))).toHaveLength(1);
      expect(endpoints.map((endpoint) => endpoint.host)).not.toContain("*.weixin.qq.com");
    },
  );

  it("uses a more specific route for the Hermes Slack app credential binding (#10155)", () => {
    const sandboxName = "hermes-slack-e2e";
    const effective = readPreparedPolicy(
      prepareInitialSandboxCreatePolicy(
        repoPath("agents", "hermes", "policy-additions.yaml"),
        ["slack"],
        { agentName: "hermes", sandboxName },
      ),
    );
    const endpoints = effective.network_policies?.slack?.endpoints ?? [];
    const slackCom = endpoints.filter((endpoint) => endpoint.host === "slack.com");
    const websocketEndpoints = endpoints.filter((endpoint) =>
      ["wss-primary.slack.com", "wss-backup.slack.com"].includes(endpoint.host ?? ""),
    );

    expect(slackCom).toHaveLength(2);
    expect(
      slackCom.map((endpoint) => ({
        path: endpoint.path,
        provider: endpoint.credential_binding?.provider,
      })),
    ).toEqual([
      { path: "/api/apps.connections.open", provider: `${sandboxName}-slack-app` },
      { path: undefined, provider: `${sandboxName}-slack-bridge` },
    ]);
    expect(websocketEndpoints.map((endpoint) => endpoint.credential_binding?.provider)).toEqual([
      `${sandboxName}-slack-app`,
      `${sandboxName}-slack-app`,
    ]);
    expect(
      endpoints
        .filter((endpoint) => ["api.slack.com", "hooks.slack.com"].includes(endpoint.host ?? ""))
        .map((endpoint) => endpoint.credential_binding?.provider),
    ).toEqual([`${sandboxName}-slack-bridge`, `${sandboxName}-slack-bridge`]);
    expect(JSON.stringify(effective)).not.toContain("{sandboxName}");
  });

  it.each([
    ["missing", undefined],
    ["unsafe", "bad:provider"],
  ])(
    "rejects a Hermes Discord create policy with a %s target sandbox name",
    (_case, sandboxName) => {
      expect(() =>
        prepareInitialSandboxCreatePolicy(
          repoPath("agents", "hermes", "policy-additions.yaml"),
          ["discord"],
          { agentName: "hermes", sandboxName },
        ),
      ).toThrow("a valid sandbox name is required to materialize credential bindings");
    },
  );

  it.each(shippingPolicyCases.slice(0, 3).concat(shippingPolicyCases.slice(4)))(
    "keeps optional Claude hosts out of $agent create policy $path",
    (policyCase) => {
      const claudeHosts = new Set(["api.anthropic.com", "statsig.anthropic.com", "sentry.io"]);
      const effective = readPreparedPolicy(
        prepareInitialSandboxCreatePolicy(repoPath(...policyCase.path), [], {
          agentName: policyCase.agent,
        }),
      );
      const hosts = Object.values(effective.network_policies ?? {}).flatMap((policy) =>
        (policy.endpoints ?? [])
          .map((endpoint) => endpoint.host)
          .filter((host): host is string => typeof host === "string"),
      );
      expect(
        hosts.filter((host) => claudeHosts.has(host)),
        policyCase.path.join("/"),
      ).toEqual([]);
    },
  );

  it.each(["files.pythonhosted.org", "pypi.org"])(
    "prepares Hermes package access for %s with read-only runtime and verification identities",
    (host) => {
      const effective = readPreparedPolicy(
        prepareInitialSandboxCreatePolicy(
          repoPath("agents", "hermes", "policy-additions.yaml"),
          [],
          {
            agentName: "hermes",
          },
        ),
      );
      const pypi = effective.network_policies?.pypi;
      const binaryPaths = pypi?.binaries?.map((binary) => binary.path) ?? [];

      expect(binaryPaths).toEqual(
        expect.arrayContaining([
          "/usr/bin/curl",
          "/usr/local/bin/curl",
          "/usr/local/bin/pip3",
          "/usr/bin/python3*",
          "/opt/hermes/.venv/bin/python",
        ]),
      );
      expect((pypi?.endpoints ?? []).map((endpoint) => endpoint.host).sort()).toEqual([
        "files.pythonhosted.org",
        "pypi.org",
      ]);
      const endpoint = pypi?.endpoints?.find((candidate) => candidate.host === host);
      expect(endpoint).toMatchObject({ protocol: "rest" });
      expect((endpoint?.rules ?? []).map((rule) => rule.allow?.method)).toEqual(["GET"]);
    },
  );

  it("adds backend-neutral trace egress only to the requested DCode create policy", () => {
    const prepared = prepareInitialSandboxCreatePolicy(
      repoPath("agents", "langchain-deepagents-code", "policy-additions.yaml"),
      [],
      {
        agentName: "langchain-deepagents-code",
        additionalPresets: ["observability-otlp-local"],
      },
    );
    const effective = readPreparedPolicy(prepared);
    const observability = effective.network_policies?.["observability-otlp-local"];
    const endpoint = observability?.endpoints?.find(
      (candidate) => candidate.host === "host.openshell.internal" && candidate.port === 4318,
    );

    expect(prepared.appliedPresets).toContain("observability-otlp-local");
    expect(endpoint).not.toHaveProperty("allowed_ips");
  });

  it.each([
    {
      label: "restricted OpenClaw policy",
      path: ["nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"],
      agent: "openclaw",
    },
    {
      label: "Hermes policy additions",
      path: ["agents", "hermes", "policy-additions.yaml"],
      agent: "hermes",
    },
  ] as const)(
    "keeps shipping policy methods explicit and avoids deprecated REST TLS mode for $label",
    (policyCase) => {
      const effective = readPreparedPolicy(
        prepareInitialSandboxCreatePolicy(repoPath(...policyCase.path), [], {
          agentName: policyCase.agent,
        }),
      );
      for (const [policyName, policy] of Object.entries(effective.network_policies ?? {})) {
        const endpoints = policy.endpoints ?? [];
        for (const endpoint of endpoints) {
          expect(
            (endpoint.rules ?? []).map((rule) => rule.allow?.method),
            `${policyCase.path.join("/")}:${policyName}:${endpoint.host}`,
          ).not.toContain("*");
        }
        for (const endpoint of endpoints.filter(({ protocol }) => protocol === "rest")) {
          expect(endpoint.tls).not.toBe("terminate");
        }
      }
    },
  );

  function readDcodeTierPolicy(tier: string): PolicyDocument {
    const available = new Set(
      listPresets({ agent: "langchain-deepagents-code" }).map(({ name }) => name),
    );
    return readPreparedPolicy(
      prepareInitialSandboxCreatePolicy(
        repoPath("agents", "langchain-deepagents-code", "policy-additions.yaml"),
        [],
        {
          agentName: "langchain-deepagents-code",
          additionalPresets: resolveTierPresets(tier)
            .map(({ name }) => name)
            .filter((name) => available.has(name)),
        },
      ),
    );
  }

  it("keeps every raw GitHub route read-only in Balanced (#10380)", () => {
    const policies = readDcodeTierPolicy("balanced").network_policies ?? {};
    const rawEndpoints = Object.values(policies).flatMap(({ endpoints }) =>
      (endpoints ?? []).filter(({ host }) => host === "raw.githubusercontent.com"),
    );
    const readOnly = {
      host: "raw.githubusercontent.com",
      port: 443,
      protocol: "rest",
      enforcement: "enforce",
      rules: [
        { allow: { method: "GET", path: "/**" } },
        { allow: { method: "HEAD", path: "/**" } },
      ],
    };
    expect(rawEndpoints).toEqual([readOnly, readOnly]);
    expect(policies["brew-balanced"]?.binaries).toContainEqual({ path: "/usr/bin/curl" });
  });

  it("preserves unrestricted raw GitHub access through Homebrew in Open (#10380)", () => {
    const brew = readDcodeTierPolicy("open").network_policies?.brew;
    expect(brew?.binaries).toContainEqual({ path: "/usr/bin/curl" });
    expect(brew?.endpoints?.find(({ host }) => host === "raw.githubusercontent.com")).toEqual({
      host: "raw.githubusercontent.com",
      port: 443,
      access: "full",
    });
  });

  it("preserves Personal's broad web access without raw GitHub method rules (#10380)", () => {
    const policies = readDcodeTierPolicy("personal").network_policies ?? {};
    expect(
      Object.values(policies).flatMap(({ endpoints }) =>
        (endpoints ?? []).filter(({ host }) => host === "raw.githubusercontent.com"),
      ),
    ).toEqual([]);
    expect(policies.personal_open_internet).toMatchObject({
      endpoints: [{ ports: [80, 443] }],
      binaries: [{ path: "/**" }],
    });
    expect(policies.personal_open_internet.endpoints?.[0]).not.toHaveProperty("rules");
    expect(policies.personal_open_internet.endpoints?.[0]).not.toHaveProperty("protocol");
  });

  it("keeps the Restricted OpenClaw npm baseline inspected and GET-only (#8497)", () => {
    const baselinePath = repoPath("nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml");
    const reviewed = YAML.parse(fs.readFileSync(baselinePath, "utf-8")) as PolicyDocument;
    const effective = readPreparedPolicy(
      prepareInitialSandboxCreatePolicy(baselinePath, [], {
        agentName: "openclaw",
      }),
    );

    expect(effective.network_policies?.npm_registry).toEqual(
      reviewed.network_policies?.npm_registry,
    );
    const endpoint = effective.network_policies?.npm_registry?.endpoints?.[0];
    expect(endpoint).toMatchObject({ protocol: "rest", enforcement: "enforce" });
    expect(endpoint).not.toHaveProperty("access");
    expect(endpoint?.rules?.map((rule) => rule.allow)).toEqual([{ method: "GET", path: "/**" }]);
  });

  it("composes default OpenClaw package and pricing routes without v0.0.99 ambiguity (#8497)", () => {
    const effective = readPreparedPolicy(
      prepareInitialSandboxCreatePolicy(
        repoPath("nemoclaw-blueprint", "policies", "openclaw-sandbox.yaml"),
        [],
        {
          agentName: "openclaw",
          additionalPresets: ["npm", "brew", "openclaw-pricing"],
        },
      ),
    );
    const endpoint = (policyName: string, host: string): PolicyEndpoint => {
      const match = effective.network_policies?.[policyName]?.endpoints?.find(
        (candidate) => candidate.host === host,
      );
      expect(match, `${policyName}:${host}`).toBeDefined();
      return match ?? {};
    };
    const connectionMetadata = (candidate: PolicyEndpoint) => ({
      tls: candidate.tls ?? "auto",
      allowedIps: [...(candidate.allowed_ips ?? [])].sort(),
    });
    const requestMetadata = (candidate: PolicyEndpoint) => ({
      protocol: candidate.protocol ?? "",
      enforcement: candidate.enforcement ?? "audit",
    });

    const baselineNpm = endpoint("npm_registry", "registry.npmjs.org");
    const presetNpm = endpoint("npm_yarn", "registry.npmjs.org");
    expect(connectionMetadata(baselineNpm)).toEqual(connectionMetadata(presetNpm));
    expect(requestMetadata(baselineNpm)).toEqual(requestMetadata(presetNpm));
    expect(baselineNpm).toMatchObject({ access: "full", tls: "skip" });
    expect(baselineNpm).not.toHaveProperty("protocol");
    expect(baselineNpm).not.toHaveProperty("rules");
    expect(effective.network_policies?.npm_registry?.binaries).toEqual([
      { path: "/usr/local/bin/openclaw" },
    ]);

    const brewRaw = endpoint("brew", "raw.githubusercontent.com");
    const pricingRaw = endpoint("openclaw-pricing", "raw.githubusercontent.com");
    expect(connectionMetadata(brewRaw)).toEqual(connectionMetadata(pricingRaw));
    expect(brewRaw).not.toHaveProperty("protocol");
    expect(pricingRaw).toMatchObject({ protocol: "rest", enforcement: "enforce" });
    expect(effective.network_policies?.brew?.binaries).not.toEqual(
      expect.arrayContaining([{ path: "/usr/local/bin/node" }, { path: "/usr/bin/node" }]),
    );
  });
});
