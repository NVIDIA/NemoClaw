// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import {
  parseNemoClawConfigDocumentName,
  parseNemoClawConfigDocumentUid,
} from "../../config/model";
import {
  buildExportConfig as buildDocument,
  exportedExplicitPolicy,
  SEARCH_API_DEFINITIONS,
  V1_IMAGE_REF_PLACEHOLDER,
} from "./export-document";
import type { VerifiedExportSource } from "./export-evidence";
import { exportMessaging } from "./export-messaging-document";
import { llamaCppInference } from "./export-llama-cpp-test-fixture";

/** Build the document with the source's own channel mapping, as the export action does. */
function buildExportConfig(
  source: VerifiedExportSource,
  identity: Parameters<typeof buildDocument>[1],
) {
  return buildDocument(source, identity, exportMessaging(source));
}

interface ShippedSearchProfile {
  credentials: { env_vars: string[]; auth_style: string; header_name: string }[];
  endpoints: {
    host: string;
    port: number;
    access?: string;
    rules?: { allow: { method: string; path: string } }[];
  }[];
}

function shippedSearchProfile(id: string): ShippedSearchProfile {
  return YAML.parse(
    readFileSync(
      new URL(`../../../../nemoclaw-blueprint/provider-profiles/${id}.yaml`, import.meta.url),
      "utf8",
    ),
  ) as ShippedSearchProfile;
}

/** OpenShell's REST access presets (`AccessPreset::methods`), which apply to every path. */
const ACCESS_PRESET_METHODS: Record<string, string[]> = {
  "read-only": ["GET", "HEAD", "OPTIONS"],
  "read-write": ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH"],
};

const digest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const firstUid = parseNemoClawConfigDocumentUid("018f47e2-9d93-7d15-9c41-3ecf70b2550f");
const secondUid = parseNemoClawConfigDocumentUid("018f47e2-9d93-7d15-9c41-3ecf70b25510");
const alphaDocumentName = parseNemoClawConfigDocumentName("alpha");
const workAgentsDocumentName = parseNemoClawConfigDocumentName("work-agents");
const policy = {
  version: 1,
  process: { run_as_user: "sandbox", run_as_group: "sandbox" },
  network_policies: {
    api: {
      name: "api",
      endpoints: [{ host: "api.example.com", port: 443 }],
      binaries: [{ path: "/usr/bin/openclaw" }],
    },
  },
  filesystem_policy: {
    include_workdir: false,
    read_only: ["/usr"],
    read_write: ["/sandbox"],
  },
};
const source = {
  sandboxName: "alpha",
  agent: "openclaw",
  runtime: {
    provider: "docker",
    imageRef: `nvcr.io/nvidia/nemoclaw@${digest}`,
  },
  gateway: { name: "nemoclaw", port: 8080 },
  inference: {
    provider: "openai-api",
    model: "gpt-5",
    api: "openai-responses",
    endpoint: "https://api.openai.com/v1",
    credentialEnv: "OPENAI_API_KEY",
  },
  policy,
} as unknown as VerifiedExportSource;

describe("export config builder", () => {
  it.each([true, false])(
    "omits the gateway credential marker %s without changing authored policy or source (#12138)",
    (providerCredentialed) => {
      const endpoint = {
        host: "api.tavily.com",
        port: 443,
        protocol: "rest",
        enforcement: "enforce",
        request_body_credential_rewrite: true,
        rules: [{ allow: { method: "POST", path: "/search" } }],
      };
      const original = {
        ...policy,
        network_policies: {
          api: {
            ...policy.network_policies.api,
            endpoints: [{ ...endpoint, provider_credentialed: providerCredentialed }],
          },
        },
      };
      const result = buildExportConfig(
        { ...source, policy: original as unknown as VerifiedExportSource["policy"] },
        { documentName: alphaDocumentName, documentUid: firstUid },
      );
      expect(result.spec.sandboxes.alpha?.network.policy.explicit.network_policies).toEqual({
        api: { ...policy.network_policies.api, endpoints: [endpoint] },
      });
      expect(original.network_policies.api.endpoints[0]?.provider_credentialed).toBe(
        providerCredentialed,
      );
    },
  );

  it.each([true, false])(
    "omits the gateway credential marker %s without changing authored controls or source policy (#12146)",
    (marker) => {
      const endpoint = {
        host: "api.example.com",
        port: 443,
        allow_uninspected_credentials: true,
      };
      const observedPolicy = {
        ...policy,
        network_policies: {
          api: {
            ...policy.network_policies.api,
            endpoints: [{ ...endpoint, provider_credentialed: marker }],
          },
          public: { endpoints: [{ host: "public.example.com", port: 443 }] },
          disabled: {},
        },
      };
      const before = structuredClone(observedPolicy);
      const result = buildExportConfig(
        { ...source, policy: observedPolicy as unknown as VerifiedExportSource["policy"] },
        { documentName: alphaDocumentName, documentUid: firstUid },
      );

      expect(result.spec.sandboxes.alpha?.network.policy.explicit.network_policies).toEqual({
        ...observedPolicy.network_policies,
        api: { ...observedPolicy.network_policies.api, endpoints: [endpoint] },
      });
      expect(observedPolicy).toEqual(before);
    },
  );

  it("leaves out the V0 image's filesystem, process and Landlock sections without changing source policy (#14580)", () => {
    const original = { ...policy, landlock: { compatibility: "strict" } };
    const before = structuredClone(original);
    const result = buildExportConfig(
      { ...source, policy: original as unknown as VerifiedExportSource["policy"] },
      { documentName: alphaDocumentName, documentUid: firstUid },
    );
    expect(result.spec.sandboxes.alpha?.network.policy.explicit).toEqual({
      version: 1,
      network_policies: policy.network_policies,
    });
    expect(original).toEqual(before);
  });

  // OpenShell rejects two endpoints of one entry for one host and port with different settings.
  it("leaves out a channel's endpoint when the entry keeps one for the same host, port, and path", () => {
    const kept = {
      host: "login.botframework.com",
      port: 443,
      request_body_credential_rewrite: true,
    };
    const added = { host: "login.microsoftonline.com", port: 443, path: "/tenant/**" };
    const exported = exportedExplicitPolicy(
      { network_policies: { teams: { endpoints: [kept] } } },
      new Set(),
      new Map([["teams", [added, { host: "login.botframework.com", port: 443 }]]]),
    );

    expect(exported.network_policies).toEqual({ teams: { endpoints: [kept, added] } });
  });

  it.each(["openclaw", "hermes"] as const)(
    "emits one singular %s agent for the v1alpha1 consumer (#12131)",
    (agent) => {
      const result = buildExportConfig(
        { ...source, agent, interfaces: undefined },
        { documentName: alphaDocumentName, documentUid: firstUid },
      );
      const sandbox = result.spec.sandboxes.alpha!;

      expect(sandbox).toHaveProperty("agent");
      expect(sandbox).not.toHaveProperty("agents");
    },
  );

  it("maps a verified source into one aggregate (#10938)", () => {
    const result = buildExportConfig(source, {
      documentName: workAgentsDocumentName,
      documentUid: firstUid,
    });

    expect(result.spec.sandboxes.alpha?.harness).not.toHaveProperty("observability");
    expect(result).toMatchObject({
      apiVersion: "nemoclaw.nvidia.com/v1alpha1",
      kind: "NemoClawConfig",
      metadata: { name: "work-agents", uid: firstUid },
      spec: {
        inferenceProviders: {
          "hosted-openai-api": {
            provider: "openai",
            api: "openai-responses",
            endpoint: "https://api.openai.com/v1",
            credential: { env: "OPENAI_API_KEY" },
          },
        },
        sandboxes: {
          alpha: {
            network: {
              policy: {
                // The V0 image's filesystem and process sections are left out (#14580).
                explicit: { version: 1, network_policies: policy.network_policies },
              },
            },
            harness: { kind: "nvidia.fabric.openclaw" },
            image: { ref: V1_IMAGE_REF_PLACEHOLDER },
            agent: {
              name: "primary",
              inference: {
                routes: [
                  {
                    name: "primary",
                    providerRef: "hosted-openai-api",
                    overrides: { model: "gpt-5" },
                  },
                ],
              },
            },
          },
        },
      },
    });
    expect(result.spec.sandboxes.alpha).not.toHaveProperty("name");
  });

  it("selects the managed Docker target with the source gateway port (#14696)", () => {
    const result = buildExportConfig(
      { ...source, gateway: { ...source.gateway, port: 18_081 } },
      { documentName: alphaDocumentName, documentUid: firstUid },
    );

    expect(result.spec.gateway).toEqual({
      management: "managed",
      target: { docker: { port: 18_081 } },
    });
  });

  it("emits Brave as an api integration that keeps v0's read-write access (#15388)", () => {
    const webSearch = {
      provider: "brave",
      agentRefs: ["primary"],
      credential: { env: "BRAVE_API_KEY" },
    } as const;
    const document = buildExportConfig(
      { ...source, webSearch },
      {
        documentName: alphaDocumentName,
        documentUid: firstUid,
      },
    );
    expect(document.spec.integrations).toEqual({
      "brave-search": {
        kind: "api",
        endpoints: ["https://api.search.brave.com"],
        credential: { env: "BRAVE_API_KEY" },
        sandboxEnv: "BRAVE_API_KEY",
        authStyle: "header",
        headerName: "X-Subscription-Token",
        // OpenShell's read-write preset on every path; DELETE stays denied.
        rules: ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH"].map((method) => ({
          allow: { method, path: "/**" },
        })),
      },
    });
    const sandbox = document.spec.sandboxes.alpha!;
    expect("agent" in sandbox).toBe(true);
    expect(sandbox.agent.integrationRefs).toEqual(["brave-search"]);
    expect(Object.keys(document.spec.inferenceProviders)).toHaveLength(1);
    expect(
      buildExportConfig(source, { documentName: alphaDocumentName, documentUid: firstUid }).spec,
    ).not.toHaveProperty("integrations");
    expect(sandbox).not.toHaveProperty("integrations");
  });

  it.each(["openclaw", "hermes"] as const)(
    "emits a Tavily api integration granted only to the exported %s agent (#12138, #15388)",
    (agent) => {
      const document = buildExportConfig(
        {
          ...source,
          agent,
          interfaces: undefined,
          webSearch: {
            provider: "tavily",
            agentRefs: ["primary"],
            credential: { env: "TAVILY_API_KEY" },
          },
        },
        { documentName: alphaDocumentName, documentUid: firstUid },
      );
      const sandbox = document.spec.sandboxes.alpha!;
      expect(sandbox.harness.kind).toBe(`nvidia.fabric.${agent}`);
      expect(sandbox).not.toHaveProperty("integrations");
      expect(document.spec.integrations).toEqual({
        "tavily-search": {
          kind: "api",
          endpoints: ["https://api.tavily.com"],
          credential: { env: "TAVILY_API_KEY" },
          sandboxEnv: "TAVILY_API_KEY",
          rules: [
            { allow: { method: "POST", path: "/search" } },
            { allow: { method: "POST", path: "/extract" } },
          ],
        },
      });
      expect(sandbox.agent.integrationRefs).toEqual(["tavily-search"]);
      expect(sandbox.agent.name).toBe("primary");
      expect(Object.keys(document.spec.inferenceProviders)).toHaveLength(1);
      expect(sandbox.agent.inference).toEqual(
        buildExportConfig(source, {
          documentName: alphaDocumentName,
          documentUid: firstUid,
        }).spec.sandboxes.alpha!.agent.inference,
      );
    },
  );

  it.each(["brave", "tavily"] as const)(
    "loads OpenClaw's %s plugin from a mounted volume the gateway allows (#15388)",
    (provider) => {
      const searchSource = {
        ...source,
        webSearch: {
          provider,
          agentRefs: ["primary"],
          credential: { env: provider === "brave" ? "BRAVE_API_KEY" : "TAVILY_API_KEY" },
        },
      } as const;
      const document = buildExportConfig(searchSource, {
        documentName: alphaDocumentName,
        documentUid: firstUid,
      });
      const sandbox = document.spec.sandboxes.alpha!;
      expect(sandbox.driverConfig).toEqual({
        docker: {
          mounts: [
            {
              type: "volume",
              source: `openclaw-plugins-${firstUid}`,
              target: "/sandbox/plugins",
              read_only: true,
            },
          ],
        },
      });
      // OpenShell admits a volume for one workspace, so another deployment needs its own volume.
      expect(
        buildExportConfig(searchSource, { documentName: alphaDocumentName, documentUid: secondUid })
          .spec.sandboxes.alpha!.driverConfig,
      ).toMatchObject({ docker: { mounts: [{ source: `openclaw-plugins-${secondUid}` }] } });
      expect(sandbox.harness.settings).toEqual({
        plugins: {
          external: {
            paths: [`/sandbox/plugins/${provider}`],
            entries: { [provider]: { enabled: true } },
          },
        },
      });
      expect(document.spec.gateway.config).toEqual({
        "openshell.drivers.docker": { allow_driver_config: true },
      });
    },
  );

  it.each([
    ["brave", "brave"],
    ["tavily", "tavily"],
    ["tavily", "tavily-hermes-v1"],
  ] as const)(
    "keeps the endpoint, key placement, and allowed requests of v0's %s profile %s (#15388)",
    (provider, profileId) => {
      const profile = shippedSearchProfile(profileId);
      const definition = SEARCH_API_DEFINITIONS[provider];
      expect(profile.credentials).toHaveLength(1);
      expect(profile.endpoints).toHaveLength(1);
      const credential = profile.credentials[0]!;
      const endpoint = profile.endpoints[0]!;
      expect(endpoint.port).toBe(443);
      expect(definition.endpoints).toEqual([`https://${endpoint.host}`]);
      expect(credential.env_vars).toEqual([definition.sandboxEnv]);
      expect("authStyle" in definition ? definition.authStyle : "bearer").toBe(
        credential.auth_style,
      );
      expect(
        ("headerName" in definition ? definition.headerName : "authorization").toLowerCase(),
      ).toBe(credential.header_name);
      const allowed =
        endpoint.rules ??
        ACCESS_PRESET_METHODS[endpoint.access ?? ""]!.map((method) => ({
          allow: { method, path: "/**" },
        }));
      expect(definition.rules).toEqual(allowed);
    },
  );

  it.each([
    {
      name: "Hermes search",
      changes: {
        agent: "hermes",
        interfaces: undefined,
        webSearch: {
          provider: "tavily",
          agentRefs: ["primary"],
          credential: { env: "TAVILY_API_KEY" },
        },
      },
    },
    { name: "an OpenClaw export without search", changes: {} },
  ] as const)("adds no plugin, mount, or gateway setting for $name (#15388)", ({ changes }) => {
    const document = buildExportConfig(
      { ...source, ...changes },
      { documentName: alphaDocumentName, documentUid: firstUid },
    );
    const sandbox = document.spec.sandboxes.alpha!;
    expect(sandbox).not.toHaveProperty("driverConfig");
    expect(sandbox.harness.settings?.plugins).toBeUndefined();
    expect(document.spec.gateway).not.toHaveProperty("config");
  });

  it("uses the supplied identity and keeps derived references deterministic (#10938)", () => {
    const first = buildExportConfig(source, {
      documentName: alphaDocumentName,
      documentUid: firstUid,
    });
    const second = buildExportConfig(source, {
      documentName: alphaDocumentName,
      documentUid: secondUid,
    });

    expect(second.metadata.uid).toBe(secondUid);
    expect(second.metadata.uid).not.toBe(first.metadata.uid);
    expect(second.spec).toEqual(first.spec);
    expect(Object.keys(second.spec.inferenceProviders)).toEqual(["hosted-openai-api"]);
    const sandbox = second.spec.sandboxes.alpha!;
    expect("agent" in sandbox).toBe(true);
    expect(sandbox.agent.inference.routes[0]?.providerRef).toBe("hosted-openai-api");
  });

  it("preserves the verified Hermes agent type (#11286)", () => {
    const result = buildExportConfig(
      { ...source, agent: "hermes", interfaces: undefined },
      {
        documentName: alphaDocumentName,
        documentUid: firstUid,
      },
    );

    expect(result.spec.sandboxes.alpha?.harness.kind).toBe("nvidia.fabric.hermes");
    expect(result.spec.sandboxes.alpha?.image).toEqual({ ref: V1_IMAGE_REF_PLACEHOLDER });
    expect(result.spec.sandboxes.alpha?.harness).not.toHaveProperty("observability");
    expect(result.spec.sandboxes.alpha?.network.policy.explicit).toEqual({
      version: 1,
      network_policies: policy.network_policies,
    });
  });

  it("binds verified Hermes API-key authentication to its inference provider (#11432)", () => {
    const result = buildExportConfig(
      {
        ...source,
        agent: "hermes",
        interfaces: undefined,
        auth: { method: "api-key" },
        inference: {
          provider: "hermes-provider",
          model: "moonshotai/kimi-k2.6",
          api: "openai-completions",
          endpoint: "https://inference-api.nousresearch.com/v1",
          credentialEnv: "NOUS_API_KEY",
        },
      },
      {
        documentName: alphaDocumentName,
        documentUid: firstUid,
      },
    );

    const sandbox = result.spec.sandboxes.alpha!;
    expect("agent" in sandbox).toBe(true);
    expect(sandbox.agent.auth).toEqual({
      method: "api-key",
    });
  });

  it("omits an absent hosted credential reference (#10938)", () => {
    const credentialless: VerifiedExportSource = {
      ...source,
      inference: { ...source.inference, credentialEnv: undefined },
    };

    expect(
      buildExportConfig(credentialless, {
        documentName: alphaDocumentName,
        documentUid: firstUid,
      }).spec.inferenceProviders["hosted-openai-api"],
    ).toEqual({
      provider: "openai",
      api: "openai-responses",
      endpoint: "https://api.openai.com/v1",
    });
  });

  it.each([
    { label: "default ports", daemonPort: 11_434, proxyPort: 11_435 },
    { label: "custom ports", daemonPort: 21_434, proxyPort: 21_435 },
  ])(
    "maps attached Ollama with $label into the accepted v1alpha1 shape (#12012)",
    ({ daemonPort, proxyPort }) => {
      const model = "qwen3.5:9b";
      const result = buildExportConfig(
        {
          ...source,
          inference: {
            provider: "ollama-local",
            model,
            api: "openai-completions",
            overrides: { contextWindow: 32_768, maxTokens: 4096 },
            serving: {
              backend: "ollama",
              daemon: { management: "external", hostPort: daemonPort },
              proxy: { management: "nemoclaw", hostPort: proxyPort },
              model: { servedName: model, digest },
            },
          },
        } as unknown as VerifiedExportSource,
        {
          documentName: alphaDocumentName,
          documentUid: firstUid,
        },
      );

      expect(result.spec.inferenceProviders).toEqual({
        local: { provider: "openai", api: "openai-completions", serviceRef: "ollama-auth" },
      });
      expect(result.spec.services).toEqual({
        "ollama-auth": {
          kind: "ollamaProxy",
          image: `REPLACE-ME@sha256:${"0".repeat(64)}`,
          endpoint: `http://172.30.154.1:${proxyPort}/v1`,
          upstream: {
            endpoint: `http://127.0.0.1:${daemonPort}/v1`,
            model: {
              name: model,
              digest: "a".repeat(64),
            },
          },
        },
      });
      expect(result.spec.inferenceProviders.local).not.toHaveProperty("credential");
      const sandbox = result.spec.sandboxes.alpha!;
      expect(sandbox.agent.inference.routes[0]).toEqual({
        name: "primary",
        providerRef: "local",
        // v1 overrides keep maxTokens; contextWindow has no home there.
        overrides: { model, maxTokens: 4096 },
      });
    },
  );

  it("maps fixed managed vLLM into a human-completable current-v1 service (#12012)", () => {
    const servedName = "nvidia-nemotron-3.5-lightning-30b-a3b-nvfp4";
    const result = buildExportConfig(
      {
        ...source,
        inference: {
          provider: "vllm-local",
          model: servedName,
          api: "openai-completions",
          serving: {
            backend: "vllm",
            catalogDigest: digest,
            profile: {
              id: "vllm.linux-amd64-nvidia.single.nemotron-3.5-lightning-30b-a3b-nvfp4",
              digest,
            },
            recipe: {
              id: "vllm.nemotron-3.5-lightning-30b-a3b-nvfp4.linux-amd64-single.v1",
              digest,
            },
            model: {
              id: "nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4",
              revision: "0dcd680e5585c791728c83342b311d0a0026dbeb",
              servedName,
            },
            runtime: { image: { ref: `vllm/vllm-openai@${digest}` } },
            hostPort: 18_000,
            hardware: {
              architecture: "amd64",
              minComputeCapability: 90,
              minGpuMemoryBytes: 96_000_000_000,
              minDriverMajor: 580,
            },
            container: { ipc: "host", sharedMemoryGiB: 32 },
            settings: {
              contextTokens: 65_536,
              maxSequences: 1,
              batchTokens: 4096,
              startupTimeoutSeconds: 1800,
              speculativeTokens: 0,
              mambaBackend: "flashinfer",
              enforceEager: false,
              toolParser: "qwen3_coder",
              reasoningParser: "nemotron_v3",
              gpuMemoryUtilization: 0.75,
            },
            unmappedArguments: [],
          },
        },
      } as unknown as VerifiedExportSource,
      { documentName: alphaDocumentName, documentUid: firstUid },
    );

    expect(result.spec.inferenceProviders).toEqual({
      "managed-vllm": { provider: "openai", api: "openai-completions", serviceRef: "vllm" },
    });
    expect(result.spec.services).toEqual({
      vllm: {
        kind: "vllm",
        authentication: "bearer",
        hardware: {
          architecture: "amd64",
          minComputeCapability: 90,
          minGpuMemoryBytes: 96_000_000_000,
          minDriverMajor: 580,
        },
        container: { ipc: "host", sharedMemoryGiB: 32 },
        image: `REPLACE-ME@sha256:${"0".repeat(64)}`,
        model: {
          repository: "nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4",
          revision: "0dcd680e5585c791728c83342b311d0a0026dbeb",
        },
        serving: {
          modelName: servedName,
          mambaBackend: "flashinfer",
          enforceEager: false,
          toolParser: "qwen3_coder",
          reasoningParser: "nemotron_v3",
          port: 18_000,
          contextTokens: 65_536,
          maxSequences: 1,
          batchTokens: 4096,
          speculativeTokens: 0,
          startupTimeoutSeconds: 1800,
        },
        memory: { gpuMemoryUtilization: 0.75 },
      },
    });
  });

  it("maps managed llama.cpp into a v1 llamaCpp service with the release image (#15307)", () => {
    const imageRef = `ghcr.io/nvidia/nemoclaw/v1/llama-cpp@sha256:${"c".repeat(64)}`;
    const result = buildExportConfig(
      { ...source, inference: llamaCppInference() } as unknown as VerifiedExportSource,
      { documentName: alphaDocumentName, documentUid: firstUid, llamaCppImageRef: imageRef },
    );

    expect(result.spec.inferenceProviders).toEqual({
      "managed-llama-cpp": {
        provider: "openai",
        api: "openai-completions",
        serviceRef: "llama-cpp",
      },
    });
    expect(result.spec.services).toEqual({
      "llama-cpp": {
        kind: "llamaCpp",
        authentication: "bearer",
        hardware: {
          architecture: "amd64",
          minComputeCapability: 120,
          minGpuMemoryBytes: 102_642_810_880,
          minDriverMajor: 580,
        },
        // Classic limits the container to 48 GiB of memory.
        container: { memoryLimitGiB: 48 },
        image: imageRef,
        model: {
          repository: "unsloth/Nemotron-3-Nano-30B-A3B-GGUF",
          revision: "9ad8b366c308f931b2a96b9306f0b41aef9cd405",
          file: "Nemotron-3-Nano-30B-A3B-UD-Q4_K_XL.gguf",
          sha256: "b".repeat(64),
          sizeBytes: 22_833_947_424,
        },
        serving: {
          modelName: "nvidia-nemotron-3-nano-30b-a3b",
          port: 8081,
          contextTokens: 131_072,
          batchTokens: 2048,
          microBatchTokens: 512,
          startupTimeoutSeconds: 1800,
        },
        // v1's smallest budget for this GGUF: 22,833,947,424 bytes plus 2 GiB, in whole GiB.
        memory: { gpuMemoryGiB: 24 },
      },
    });
    expect(result.spec.sandboxes.alpha!.agent.inference.routes[0]).toMatchObject({
      providerRef: "managed-llama-cpp",
    });
  });

  it("writes the GPU device that the verified source selects", () => {
    const result = buildExportConfig(
      {
        ...source,
        inference: llamaCppInference({}, { gpuDevices: ["0"] }),
      } as unknown as VerifiedExportSource,
      { documentName: alphaDocumentName, documentUid: firstUid },
    );
    expect(result.spec.services?.["llama-cpp"]).toMatchObject({
      container: { memoryLimitGiB: 48, gpuDevices: ["0"] },
    });
  });

  it("keeps a llama.cpp context within the v1 limit unchanged", () => {
    const result = buildExportConfig(
      {
        ...source,
        inference: llamaCppInference({ contextTokens: 32_768 }),
      } as unknown as VerifiedExportSource,
      { documentName: alphaDocumentName, documentUid: firstUid },
    );
    expect(result.spec.services?.["llama-cpp"]).toMatchObject({
      image: `REPLACE-ME@sha256:${"0".repeat(64)}`,
      serving: { contextTokens: 32_768 },
    });
  });
});
