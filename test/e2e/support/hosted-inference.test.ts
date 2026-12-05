// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { loadPortableInferenceDescriptor } from "../../../src/lib/onboard/experimental/portable-inference-descriptor.ts";
import { resolveRequestedProviderSelection } from "../../../src/lib/onboard/provider-selection.ts";
import { createPortableOnboardEnvironmentScope } from "../../../src/lib/onboard/session-bootstrap.ts";
import { buildAvailabilityProbeEnv } from "../fixtures/availability-env.ts";
import { ProviderClient, trustedProviderEndpoint } from "../fixtures/clients/provider.ts";
import {
  saveRequestsAndClose,
  startFakeOpenAiCompatibleServer,
} from "../fixtures/fake-openai-compatible.ts";
import {
  buildHostedInferenceModelsProbe,
  hostedInferenceCredentialReferencePattern,
  requireHostedInferenceConfig,
  stagePortableHostedInferenceDescriptor,
} from "../fixtures/hosted-inference.ts";
import { evidenceDigest } from "../lib/fake-openai-evidence.mts";
import { startTestProgress } from "../fixtures/progress.ts";
import type {
  ShellProbeResult,
  ShellProbeRunOptions,
  TrustedShellCommand,
} from "../fixtures/shell-probe.ts";

const COMPAT_HELPER = path.join(
  import.meta.dirname,
  "..",
  "..",
  "e2e",
  "lib",
  "ci-compatible-inference.sh",
);

function readPrivateFileSnapshot(filePath: string): { contents: string; metadata: fs.Stats } {
  const descriptor = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const metadata = fs.fstatSync(descriptor);
    const contents = fs.readFileSync(descriptor, "utf8");
    return { contents, metadata };
  } finally {
    fs.closeSync(descriptor);
  }
}

function secrets(values: Record<string, string | undefined>) {
  return {
    required: (name: string) => {
      const value = values[name];
      if (!value) throw new Error(`missing ${name}`);
      return value;
    },
  };
}

type ProbeRunOptions = {
  env?: Record<string, string>;
  curlExitCode?: number;
  curlStatus?: string;
};

function runHostedProbe(options: ProbeRunOptions = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hosted-probe-"));
  const callsPath = path.join(tmpDir, "curl.calls");
  const curlPath = path.join(tmpDir, "curl");
  const scriptPath = path.join(tmpDir, "run-probe.sh");
  const curlExitCode = options.curlExitCode ?? 0;
  const curlStatus = options.curlStatus ?? "404";

  fs.writeFileSync(
    curlPath,
    `#!/bin/sh
for arg in "$@"; do
  printf 'ARG:%s\n' "$arg" >> ${JSON.stringify(callsPath)}
done
printf %s ${JSON.stringify(curlStatus)}
exit ${curlExitCode}
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash
set -euo pipefail
. ${JSON.stringify(COMPAT_HELPER)}
nemoclaw_e2e_probe_hosted_inference
`,
    { mode: 0o755 },
  );

  const result = spawnSync("bash", [scriptPath], {
    encoding: "utf-8",
    env: {
      ...process.env,
      PATH: `${tmpDir}:${process.env.PATH ?? ""}`,
      NVIDIA_INFERENCE_API_KEY: "hosted-compatible-key",
      ...options.env,
    },
  });
  const calls = fs.existsSync(callsPath) ? fs.readFileSync(callsPath, "utf-8") : "";
  fs.rmSync(tmpDir, { recursive: true, force: true });
  return { result, calls };
}

function parseKeyValueLines(stdout: string): Record<string, string> {
  return Object.fromEntries(
    stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const match = line.match(/^([^=]*)=(.*)$/s);
        return match
          ? [match[1], match[2]]
          : (() => {
              throw new Error(`Expected key=value line, got: ${line}`);
            })();
      }),
  );
}

function shellResult(command: TrustedShellCommand): ShellProbeResult {
  return {
    artifacts: { result: "", stderr: "", stdout: "" },
    command: [command.command, ...command.args],
    exitCode: 0,
    signal: null,
    stderr: "",
    stdout: "204",
    timedOut: false,
  };
}

function providerClientWithCalls(
  calls: Array<{ command: TrustedShellCommand; options?: ShellProbeRunOptions }>,
) {
  return new ProviderClient({
    run: async (command, options) => {
      calls.push({ command, options });
      return shellResult(command);
    },
  });
}

function runCompatibleConfigure(env: Record<string, string> = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-compatible-config-"));
  const scriptPath = path.join(tmpDir, "configure.sh");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash
set -euo pipefail
. ${JSON.stringify(COMPAT_HELPER)}
if nemoclaw_e2e_using_compatible_inference; then
  printf 'using=1\n'
else
  printf 'using=0\n'
fi
nemoclaw_e2e_configure_compatible_inference
printf 'provider=%s\n' "\${NEMOCLAW_PROVIDER:-}"
printf 'endpoint=%s\n' "\${NEMOCLAW_ENDPOINT_URL:-}"
printf 'model=%s\n' "\${NEMOCLAW_MODEL:-}"
printf 'compatModel=%s\n' "\${NEMOCLAW_COMPAT_MODEL:-}"
printf 'preferredApi=%s\n' "\${NEMOCLAW_PREFERRED_API:-}"
printf 'compatibleKey=%s\n' "\${COMPATIBLE_API_KEY:-}"
printf 'route=%s\n' "$(nemoclaw_e2e_expected_route_provider)"
printf 'modelFn=%s\n' "$(nemoclaw_e2e_hosted_inference_model)"
`,
    { mode: 0o755 },
  );

  const result = spawnSync("bash", [scriptPath], {
    encoding: "utf-8",
    env: {
      HOME: process.env.HOME ?? "",
      PATH: process.env.PATH ?? "",
      NVIDIA_INFERENCE_API_KEY: "hosted-compatible-key",
      ...env,
    },
  });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  return { result, values: parseKeyValueLines(result.stdout) };
}

describe("hosted inference E2E config", () => {
  it.each(["E2E_ACCESS_TOKEN", "ENTRA_ACCESS_TOKEN"])(
    "accepts OpenShell references bound to %s",
    (credentialKey) => {
      const pattern = hostedInferenceCredentialReferencePattern(credentialKey);
      const stableRevision = `s${"a".repeat(64)}`;

      expect(`openshell:resolve:env:${credentialKey}`).toMatch(pattern);
      expect(`openshell:resolve:env:v42_${credentialKey}`).toMatch(pattern);
      expect(`openshell:resolve:env:${stableRevision}_${credentialKey}`).toMatch(pattern);
      expect(`openshell:resolve:env:v123456789012345678901_${credentialKey}`).not.toMatch(pattern);
      expect(`openshell:resolve:env:s${"a".repeat(63)}_${credentialKey}`).not.toMatch(pattern);
      expect(`openshell:resolve:env:s${"a".repeat(65)}_${credentialKey}`).not.toMatch(pattern);
      expect(`openshell:resolve:env:s${"A".repeat(64)}_${credentialKey}`).not.toMatch(pattern);
      expect(`openshell:resolve:env:${stableRevision}_OTHER_ACCESS_TOKEN`).not.toMatch(pattern);
      expect(`openshell:resolve:env:${stableRevision}_${credentialKey}suffix`).not.toMatch(pattern);
      expect("e2e-runtime-identity-access-token-v2").not.toMatch(pattern);
    },
  );

  it("rejects an invalid credential environment name", () => {
    expect(() => hostedInferenceCredentialReferencePattern("E2E-ACCESS-TOKEN")).toThrow(
      /invalid hosted inference credential environment name/u,
    );
  });

  it("uses the public NVIDIA route for preinstalled Launchable onboarding", () => {
    const cfg = requireHostedInferenceConfig(
      secrets({ NVIDIA_INFERENCE_API_KEY: "nvapi-launchable-test" }),
      {
        NEMOCLAW_MODEL: "nvidia/launchable-model",
        NEMOCLAW_ENDPOINT_URL: "https://inference-api.nvidia.com/v1",
      },
      { provider: "build" },
    );

    expect(cfg.provider).toBe("build");
    expect(cfg.providerName).toBe("nvidia-prod");
    expect(cfg.credentialEnv).toBe("NVIDIA_INFERENCE_API_KEY");
    expect(cfg.endpointUrl).toBe("https://integrate.api.nvidia.com/v1");
    expect(cfg.model).toBe("nvidia/launchable-model");
    expect(cfg.env).toEqual({
      NEMOCLAW_PROVIDER: "build",
      NEMOCLAW_MODEL: "nvidia/launchable-model",
      NVIDIA_INFERENCE_API_KEY: "nvapi-launchable-test",
    });
  });

  it("rejects an Inference Hub credential for the public NVIDIA route", () => {
    expect(() =>
      requireHostedInferenceConfig(
        secrets({ NVIDIA_INFERENCE_API_KEY: "sk-inference-hub-test" }),
        {},
        { provider: "build" },
      ),
    ).toThrow("Invalid NVIDIA API key. Must start with nvapi-");
  });

  it("uses NVIDIA_INFERENCE_API_KEY as the hosted compatible endpoint source secret", () => {
    const cfg = requireHostedInferenceConfig(
      secrets({ NVIDIA_INFERENCE_API_KEY: "repo-hosted-key" }),
      {},
    );

    expect(cfg.sourceSecretName).toBe("NVIDIA_INFERENCE_API_KEY");
    expect(cfg.provider).toBe("custom");
    expect(cfg.providerName).toBe("compatible-endpoint");
    expect(cfg.credentialEnv).toBe("COMPATIBLE_API_KEY");
    expect(cfg.env.COMPATIBLE_API_KEY).toBe("repo-hosted-key");
  });

  it("does not require an nvapi-prefixed source secret", () => {
    const cfg = requireHostedInferenceConfig(
      secrets({
        NVIDIA_INFERENCE_API_KEY: "sk-compatible-key",
      }),
      {},
    );

    expect(cfg.apiKey).toBe("sk-compatible-key");
    expect(cfg.credentialEnv).toBe("COMPATIBLE_API_KEY");
  });

  it("stages the Portable NVIDIA inference descriptor before provider selection or network activity (#9200)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-portable-hosted-"));
    const filePath = path.join(directory, "portable-inference.json");
    const now = Date.parse("2026-08-20T16:00:00Z");
    const resolverCalls: string[] = [];
    const config = requireHostedInferenceConfig(
      secrets({ NVIDIA_INFERENCE_API_KEY: "portable-hosted-key" }),
      {
        NEMOCLAW_ENDPOINT_URL: "https://inference.example.test/v1",
        NEMOCLAW_MODEL: "nvidia/provider-model",
      },
    );

    try {
      const staged = stagePortableHostedInferenceDescriptor(config, {
        filePath,
        now: () => now,
      });
      const stagedSnapshot = readPrivateFileSnapshot(filePath);
      const metadata = stagedSnapshot.metadata;
      expect(resolverCalls).toEqual([]);
      expect(metadata.isFile()).toBe(true);
      expect(metadata.isSymbolicLink()).toBe(false);
      expect(metadata.mode & 0o777).toBe(0o600);
      expect(metadata.nlink).toBe(1);
      expect(JSON.parse(stagedSnapshot.contents)).toMatchObject({
        schemaVersion: 1,
        baseUrl: config.endpointUrl,
        model: config.model,
      });

      const conflicting = { ...config, model: "ollama/model" };
      expect(() =>
        stagePortableHostedInferenceDescriptor(conflicting, {
          filePath,
          now: () => now,
        }),
      ).toThrow(/already exists.*refusing to replace/u);
      expect(JSON.parse(readPrivateFileSnapshot(filePath).contents)).toMatchObject({
        baseUrl: config.endpointUrl,
        model: config.model,
      });
      const temporaryPath = path.join(directory, ".portable-inference.json.tmp");
      fs.writeFileSync(temporaryPath, "foreign temporary marker", {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      expect(() =>
        stagePortableHostedInferenceDescriptor(conflicting, {
          filePath,
          now: () => now,
        }),
      ).toThrow(/EEXIST/u);
      expect(readPrivateFileSnapshot(temporaryPath).contents).toBe("foreign temporary marker");
      fs.unlinkSync(temporaryPath);

      const descriptor = await loadPortableInferenceDescriptor({
        filePath,
        now: () => now,
        resolveEndpointHost: async (hostname) => {
          resolverCalls.push(hostname);
          return [{ address: "93.184.216.34", family: 4 }];
        },
      });
      expect(resolverCalls).toEqual(["inference.example.test"]);
      expect(descriptor).not.toBeNull();

      const selectorEnv: NodeJS.ProcessEnv = {
        NEMOCLAW_PROVIDER: "install-ollama",
        NEMOCLAW_MODEL: "nvidia/provider-model",
      };
      const environmentScope = createPortableOnboardEnvironmentScope(selectorEnv, {
        schemaVersion: descriptor!.schemaVersion,
        baseUrl: descriptor!.baseUrl,
        model: descriptor!.model,
        expiresAt: descriptor!.expiresAt,
      });
      const selection = resolveRequestedProviderSelection({
        options: [
          { key: "custom", label: "Compatible endpoint" },
          { key: "anthropicCompatible", label: "Anthropic-compatible endpoint" },
          { key: "openrouter", label: "OpenRouter" },
          { key: "install-ollama", label: "Install Ollama" },
        ],
        requestedProvider: selectorEnv.NEMOCLAW_PROVIDER ?? null,
        sandboxName: "portable-launch",
        remoteProviderConfig: {},
        isWsl: false,
        isWindowsHostOllama: false,
        windowsHostOllamaSupported: false,
        hermesProviderAvailable: false,
        ollamaRunning: false,
        readRecordedProvider: () => null,
        readRecordedNimContainer: () => null,
        readRecordedModel: () => null,
      });

      expect(selectorEnv.NEMOCLAW_PROVIDER).toBe("custom");
      expect(selectorEnv.NEMOCLAW_MODEL).toBe(config.model);
      expect(selectorEnv.NEMOCLAW_ENDPOINT_URL).toBe(config.endpointUrl);
      expect(selection.kind).toBe("selected");
      expect(selection.kind === "selected" ? selection.selected.key : null).toBe("custom");
      expect(config.providerName).toBe("compatible-endpoint");
      expect(config.providerName).not.toBe("compatible-anthropic-endpoint");
      expect(config.providerName).not.toBe("openrouter-api");
      expect(selection.kind === "selected" ? selection.selected.key : null).not.toBe(
        "anthropicCompatible",
      );
      expect(selection.kind === "selected" ? selection.selected.key : null).not.toBe("openrouter");
      expect(selection.kind === "selected" ? selection.selected.key : null).not.toBe(
        "install-ollama",
      );
      expect(fs.existsSync(filePath)).toBe(false);
      expect(() => staged.dispose()).not.toThrow();
      environmentScope.restore();
    } finally {
      fs.rmSync(directory, { force: true, recursive: true });
    }
  });

  it("preserves the staging failure when owned-file rollback also fails (#9200)", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-portable-hosted-"));
    const filePath = path.join(directory, "portable-inference.json");
    const temporaryPath = path.join(directory, ".portable-inference.json.tmp");
    const config = requireHostedInferenceConfig(
      secrets({ NVIDIA_INFERENCE_API_KEY: "portable-hosted-key" }),
      {
        NEMOCLAW_ENDPOINT_URL: "https://inference.example.test/v1",
        NEMOCLAW_MODEL: "nvidia/provider-model",
      },
    );
    const realUnlinkSync = fs.unlinkSync.bind(fs);
    const unlinkSync = vi
      .spyOn(fs, "unlinkSync")
      .mockImplementationOnce((target) => {
        expect(target).toBe(temporaryPath);
        realUnlinkSync(target);
        throw new Error("original staging failure");
      })
      .mockImplementationOnce((target) => {
        expect(target).toBe(filePath);
        throw new Error("rollback cleanup failure");
      });

    try {
      expect(() =>
        stagePortableHostedInferenceDescriptor(config, {
          filePath,
          now: () => Date.parse("2026-08-20T16:00:00Z"),
        }),
      ).toThrow("original staging failure");
      expect(fs.existsSync(filePath)).toBe(true);
      expect(unlinkSync).toHaveBeenCalledTimes(2);
    } finally {
      unlinkSync.mockRestore();
      fs.rmSync(directory, { force: true, recursive: true });
    }
  });

  it("passes hosted authorization to curl on stdin without exposing the key in arguments", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hosted-models-probe-"));
    const argsPath = path.join(directory, "curl.args");
    const stdinPath = path.join(directory, "curl.stdin");
    fs.writeFileSync(
      path.join(directory, "curl"),
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" > ${JSON.stringify(argsPath)}
cat > ${JSON.stringify(stdinPath)}
printf '{"data":[]}'
`,
      { mode: 0o755 },
    );

    const apiKey = "hosted-models-secret";
    const probe = buildHostedInferenceModelsProbe(apiKey, "https://inference-api.nvidia.com/v1");
    try {
      const result = spawnSync(probe.command, probe.args, {
        encoding: "utf8",
        env: {
          ...process.env,
          ...probe.env,
          PATH: `${directory}:${process.env.PATH ?? ""}`,
        },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('{"data":[]}');
      expect([probe.command, ...probe.args].join(" ")).not.toContain(apiKey);
      expect(fs.readFileSync(argsPath, "utf8")).toContain("--header\n@-\n");
      expect(fs.readFileSync(argsPath, "utf8")).not.toContain(apiKey);
      expect(fs.readFileSync(stdinPath, "utf8")).toBe(`Authorization: Bearer ${apiKey}\n`);
    } finally {
      fs.rmSync(directory, { force: true, recursive: true });
    }
  });

  it("preserves the hosted-compatible mode flag without passing source secrets by default", () => {
    const env = buildAvailabilityProbeEnv({
      HOME: "/tmp/home",
      PATH: "/usr/bin",
      BUILDX_BUILDER: "external-builder",
      CONTAINERS_CONF: "/tmp/native-podman-containers.conf",
      CONTAINERS_STORAGE_CONF: "/tmp/native-podman-storage.conf",
      NEMOCLAW_E2E_USE_HOSTED_INFERENCE: "1",
      NEMOCLAW_OPENSHELL_CHANNEL: "dev",
      NVIDIA_INFERENCE_API_KEY: "repo-hosted-key",
      RANDOM_NON_SECRET: "not-allowlisted",
    });

    expect(env.NEMOCLAW_E2E_USE_HOSTED_INFERENCE).toBe("1");
    expect(env.NEMOCLAW_OPENSHELL_CHANNEL).toBe("dev");
    expect(env.CONTAINERS_CONF).toBe("/tmp/native-podman-containers.conf");
    expect(env.CONTAINERS_STORAGE_CONF).toBe("/tmp/native-podman-storage.conf");
    expect(env).not.toHaveProperty("NVIDIA_INFERENCE_API_KEY");
    expect(env).not.toHaveProperty("RANDOM_NON_SECRET");
    expect(env).not.toHaveProperty("BUILDX_BUILDER");
  });

  it("builds provider reachability probes only from trusted endpoints", async () => {
    const calls: Array<{ command: TrustedShellCommand; options?: ShellProbeRunOptions }> = [];
    const provider = providerClientWithCalls(calls);

    const result = await provider.probeReachability(
      trustedProviderEndpoint("https://inference-api.nvidia.com/v1", {
        allowedHosts: ["inference-api.nvidia.com"],
      }),
      { artifactName: "probe" },
    );

    expect(result.stdout).toBe("204");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command.command).toBe("curl");
    expect(calls[0]?.command.args).toEqual([
      "-sS",
      "--connect-timeout",
      "10",
      "--max-time",
      "20",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      "https://inference-api.nvidia.com/v1",
    ]);
  });

  it("uses a lightweight compatible reachability probe without API or auth requests", () => {
    const { result, calls } = runHostedProbe({
      env: {
        NEMOCLAW_E2E_USE_HOSTED_INFERENCE: "1",
        NEMOCLAW_ENDPOINT_URL: "https://inference-api.nvidia.com/v1",
      },
    });

    expect(result.status).toBe(0);
    expect(calls).toContain("ARG:https://inference-api.nvidia.com/v1");
    expect(calls).not.toContain("chat/completions");
    expect(calls).not.toContain("/models");
    expect(calls).not.toContain("Authorization");
    expect(calls).not.toContain("Bearer");
  });

  it("uses a lightweight nvapi reachability probe without /models or auth", () => {
    const { result, calls } = runHostedProbe({
      env: {
        NVIDIA_INFERENCE_API_KEY: "nvapi-test-key",
        NEMOCLAW_E2E_USE_HOSTED_INFERENCE: "",
        NEMOCLAW_PROVIDER: "cloud",
      },
    });

    expect(result.status).toBe(0);
    expect(calls).toContain("ARG:https://inference-api.nvidia.com/v1");
    expect(calls).not.toContain("/models");
    expect(calls).not.toContain("Authorization");
    expect(calls).not.toContain("Bearer");
  });

  it("fails hosted reachability when curl returns HTTP status 000", () => {
    const { result } = runHostedProbe({ curlStatus: "000" });

    expect(result.status).not.toBe(0);
  });

  it("fails hosted reachability when curl exits nonzero", () => {
    const { result } = runHostedProbe({ curlExitCode: 7, curlStatus: "" });

    expect(result.status).not.toBe(0);
  });

  it("configures the custom provider route for inference-api.nvidia.com", () => {
    const cfg = requireHostedInferenceConfig(
      secrets({ NVIDIA_INFERENCE_API_KEY: "repo-hosted-key" }),
      { NEMOCLAW_MODEL: "nvidia/custom-model" },
    );

    expect(cfg.env).toMatchObject({
      NEMOCLAW_E2E_USE_HOSTED_INFERENCE: "1",
      NEMOCLAW_PROVIDER: "custom",
      NEMOCLAW_ENDPOINT_URL: "https://inference-api.nvidia.com/v1",
      NEMOCLAW_MODEL: "nvidia/custom-model",
      NEMOCLAW_COMPAT_MODEL: "nvidia/custom-model",
      NEMOCLAW_PREFERRED_API: "openai-completions",
      NVIDIA_INFERENCE_API_KEY: "repo-hosted-key",
      COMPATIBLE_API_KEY: "repo-hosted-key",
    });
  });

  it("preserves hosted Inference Hub model IDs and model precedence", () => {
    const defaultCfg = requireHostedInferenceConfig(
      secrets({ NVIDIA_INFERENCE_API_KEY: "repo-hosted-key" }),
      {},
    );
    const compatModelCfg = requireHostedInferenceConfig(
      secrets({ NVIDIA_INFERENCE_API_KEY: "repo-hosted-key" }),
      { NEMOCLAW_COMPAT_MODEL: "nvidia/nvidia/custom-compatible-model" },
    );
    const explicitModelCfg = requireHostedInferenceConfig(
      secrets({ NVIDIA_INFERENCE_API_KEY: "repo-hosted-key" }),
      {
        NEMOCLAW_COMPAT_MODEL: "nvidia/nvidia/custom-compatible-model",
        NEMOCLAW_MODEL: "nvidia/nvidia/explicit-model",
      },
      { model: "nvidia/nvidia/option-model" },
    );

    expect(defaultCfg.model).toBe("nvidia/nvidia/nemotron-3-ultra");
    expect(defaultCfg.model).not.toContain("nvidia/nvidia/nvidia/");
    expect(compatModelCfg.model).toBe("nvidia/nvidia/custom-compatible-model");
    expect(explicitModelCfg.model).toBe("nvidia/nvidia/explicit-model");
  });

  it("stages hosted-compatible shell env without requiring an nvapi key", () => {
    const { result, values } = runCompatibleConfigure({
      NVIDIA_INFERENCE_API_KEY: "sk-compatible-hosted-key",
      NEMOCLAW_E2E_USE_HOSTED_INFERENCE: "1",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(values).toMatchObject({
      using: "1",
      provider: "custom",
      endpoint: "https://inference-api.nvidia.com/v1",
      model: "nvidia/nvidia/nemotron-3-ultra",
      compatModel: "nvidia/nvidia/nemotron-3-ultra",
      preferredApi: "openai-completions",
      compatibleKey: "sk-compatible-hosted-key",
      route: "compatible-endpoint",
      modelFn: "nvidia/nvidia/nemotron-3-ultra",
    });
  });

  it("leaves public NVIDIA shell mode unstaged for nvapi keys", () => {
    const { result, values } = runCompatibleConfigure({
      NVIDIA_INFERENCE_API_KEY: "nvapi-public-key",
      NEMOCLAW_PROVIDER: "cloud",
      NEMOCLAW_MODEL: "nvidia/public-model",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(values).toMatchObject({
      using: "0",
      provider: "cloud",
      model: "nvidia/public-model",
      compatModel: "",
      preferredApi: "",
      compatibleKey: "",
      route: "nvidia-prod",
      modelFn: "nvidia/public-model",
    });
  });

  it.each([
    [false, undefined, 401],
    [true, undefined, 200],
    [false, "Bearer dummy", 200],
    [true, "Bearer dummy", 200],
    [false, "Bearer wrong", 401],
    [true, "Bearer wrong", 401],
  ] as const)(
    "validates optional bearer authentication (%s, %s)",
    async (allowMissingAuth, authorization, status) => {
      const progress = startTestProgress(
        "optional local authentication",
        ["serve compatible API", "validate authentication"],
        {
          logLine: () => {},
        },
      );
      const fake = await startFakeOpenAiCompatibleServer({
        apiKey: "dummy",
        model: "local-model",
        requireAuth: true,
        allowMissingAuth,
        progress,
      });
      try {
        const response = await fetch(`${fake.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(authorization === undefined ? {} : { Authorization: authorization }),
          },
          body: JSON.stringify({
            model: "local-model",
            messages: [{ role: "user", content: "ping" }],
          }),
        });
        expect(response.status).toBe(status);
        await response.text();
      } finally {
        await fake.close();
        progress.stop();
      }
    },
  );

  it.each([
    {
      failure: "receipt read",
      prepare: fs.unlinkSync,
      message: "Cannot read fixture request history",
      writes: 0,
    },
    { failure: "artifact write", prepare: () => {}, message: "artifact write failed", writes: 1 },
  ])(
    "closes the endpoint and reports a failed $failure during evidence cleanup",
    async ({ prepare, message, writes }) => {
      const progress = startTestProgress("fixture cleanup", ["serve endpoint", "save receipts"], {
        logLine: () => {},
      });
      const fake = await startFakeOpenAiCompatibleServer({ progress });
      const writeJson = vi.fn().mockRejectedValue(new Error("artifact write failed"));
      try {
        prepare(fake.requestsFile);
        await expect(saveRequestsAndClose(fake, { writeJson }, "requests.json")).rejects.toThrow(
          message,
        );
        expect(writeJson).toHaveBeenCalledTimes(writes);
        expect(fs.existsSync(path.dirname(fake.requestsFile))).toBe(false);
      } finally {
        await fake.close();
        progress.stop();
      }
    },
  );

  it.each([
    { model: "switched-model", expected: "switched-model" },
    { model: "unconfigured-example-model", expected: undefined },
  ])("records only configured evidence for a request to $model", async ({ model, expected }) => {
    const progress = startTestProgress("fixture evidence", ["serve endpoint", "record requests"], {
      logLine: () => {},
    });
    const fake = await startFakeOpenAiCompatibleServer({
      receiptModels: ["switched-model"],
      progress,
    });
    try {
      const models = await fetch(fake.baseUrl + "/models");
      expect(await models.json()).toEqual({
        object: "list",
        data: [{ id: "test-model", object: "model" }],
      });
      const turnId = "a1b2c3d4".repeat(4);
      const response = await fetch(fake.baseUrl + "/chat/completions", {
        method: "POST",
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: `hermes-turn-${turnId}` }],
        }),
      });
      await response.text();
      expect(response.status).toBe(200);
      const arrivals = fake.postArrivals();
      expect(arrivals).toMatchObject([{ method: "POST", path: "/v1/chat/completions" }]);
      expect(arrivals[0]!.model).toBe(expected);
      const evidence =
        fs.readFileSync(fake.requestsFile, "utf8") + fs.readFileSync(fake.logFile, "utf8");
      expect(evidence).not.toContain("unconfigured-example-model");
      expect(evidence).not.toContain(new URL(fake.baseUrl).host);
      expect(evidence).not.toContain(turnId);
    } finally {
      await fake.close();
      progress.stop();
    }
  });

  it("serves fake OpenAI-compatible chat and responses contracts", async () => {
    const progressLines: string[] = [];
    const progress = startTestProgress(
      "fake compatible server support",
      ["serve compatible API", "verify compatible API"],
      { logLine: (line) => progressLines.push(line) },
    );
    const fake = await startFakeOpenAiCompatibleServer({
      apiKey: "fake-compatible-key",
      chatContent: "CHAT_OK",
      forbiddenMarkers: ["FORBIDDEN_REQUEST_MARKER"],
      model: "nvidia/nvidia/fake-model",
      progress,
      publicHost: "localhost",
      requestCanaryMarker: "EXPECTED_REQUEST_CANARY",
      requireAuth: true,
      responseText: "RESP_OK",
      toolCallOnCanary: {
        name: "sessions_spawn",
        arguments: '{"task":"Reply with PONG"}',
      },
    });

    try {
      const models = await fetch(`${fake.baseUrl}/models`);
      expect(models.status).toBe(200);
      expect(await models.json()).toMatchObject({
        data: [{ id: "nvidia/nvidia/fake-model" }],
      });

      const unauthenticatedChat = await fetch(`${fake.baseUrl}/chat/completions`, {
        body: JSON.stringify({
          messages: [{ content: "FORBIDDEN_REQUEST_MARKER", role: "user" }],
          model: "nvidia/nvidia/fake-model",
        }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      expect(unauthenticatedChat.status).toBe(401);

      const rejected = fake.requests().filter(({ method }) => method === "POST");
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).not.toHaveProperty("model");

      const unknown = await fetch(`${fake.baseUrl}/unknown`, { method: "POST", body: "{}" });
      expect(unknown.status).toBe(404);
      const oversized = await fetch(`${fake.baseUrl}/responses`, {
        method: "POST",
        headers: { Authorization: "Bearer fake-compatible-key" },
        body: Buffer.alloc(1024 * 1024 + 1),
      });
      expect(oversized.status).toBe(413);

      const chat = await fetch(`${fake.baseUrl}/chat/completions`, {
        body: JSON.stringify({
          messages: [{ content: "ping EXPECTED_REQUEST_CANARY", role: "user" }],
          model: "nvidia/nvidia/fake-model",
        }),
        headers: {
          Authorization: "Bearer fake-compatible-key",
          "Content-Type": "application/json",
        },
        method: "POST",
      });
      expect(chat.status).toBe(200);
      expect(await chat.json()).toMatchObject({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              tool_calls: [
                {
                  function: {
                    name: "sessions_spawn",
                    arguments: '{"task":"Reply with PONG"}',
                  },
                },
              ],
            },
          },
        ],
      });

      const toolReply = await fetch(`${fake.baseUrl}/chat/completions`, {
        body: JSON.stringify({
          messages: [
            { content: "PRIVATE_TOOL_RESULT_BODY FORBIDDEN_REQUEST_MARKER", role: "tool" },
          ],
          model: "nvidia/nvidia/fake-model",
        }),
        headers: {
          Authorization: "Bearer fake-compatible-key",
          "Content-Type": "application/json",
        },
        method: "POST",
      });
      expect(toolReply.status).toBe(200);
      expect(await toolReply.json()).toMatchObject({
        choices: [{ message: { content: "CHAT_OK" } }],
      });

      const responses = await fetch(`${fake.baseUrl}/responses`, {
        body: JSON.stringify({ input: "ping", model: "nvidia/nvidia/fake-model", stream: true }),
        headers: {
          Authorization: "Bearer fake-compatible-key",
          "Content-Type": "application/json",
        },
        method: "POST",
      });
      expect(responses.status).toBe(200);
      const responsesText = await responses.text();
      expect(responsesText).toContain("event: response.output_text.delta");
      expect(responsesText).toContain('data: {"delta":"RESP_OK"}');

      const requests = fake.requests();
      expect(requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ method: "GET", path: "/v1/models" }),
          expect.objectContaining({
            auth: "missing",
            rejectedStatus: 401,
            bodyBytes: 0,
            forbiddenMarkerMatches: 0,
            path: "/v1/chat/completions",
          }),
          expect.objectContaining({
            auth: "ok",
            forbiddenMarkerMatches: 0,
            hostDigest: evidenceDigest(new URL(fake.baseUrl).host),
            model: "nvidia/nvidia/fake-model",
            path: "/v1/chat/completions",
            requestCanaryPresent: true,
            stream: false,
          }),
          expect.objectContaining({
            auth: "ok",
            authorizationSent: true,
            model: "nvidia/nvidia/fake-model",
            path: "/v1/chat/completions",
            forbiddenMarkerMatches: 1,
            toolResultPresent: true,
          }),
          expect.objectContaining({ auth: "ok", path: "/v1/responses", stream: true }),
        ]),
      );
      expect(
        requests.reduce((total, request) => total + (request.forbiddenMarkerMatches ?? 0), 0),
      ).toBe(1);
      expect(JSON.stringify(requests)).not.toContain("FORBIDDEN_REQUEST_MARKER");
      expect(JSON.stringify(requests)).not.toContain("EXPECTED_REQUEST_CANARY");
      expect(JSON.stringify(requests)).not.toContain("fake-compatible-key");
      expect(JSON.stringify(requests)).not.toContain("PRIVATE_TOOL_RESULT_BODY");
    } finally {
      await fake.close();
    }
    expect(progressLines).toEqual(
      expect.arrayContaining([
        expect.stringContaining("event: fake OpenAI-compatible server started"),
        expect.stringContaining("event: fake OpenAI-compatible server stopped"),
      ]),
    );
  });
});
