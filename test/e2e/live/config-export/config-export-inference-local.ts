// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EXPORTED_VLLM_PROFILE_ID } from "../../../../src/lib/config/model.ts";
import type { V1Alpha1OllamaProxyService } from "../../../../src/lib/config/v1alpha1-export.ts";
import { cleanupLocalModelRuntimes } from "../../../../src/lib/inference/local-model-profile/cleanup.ts";
import { HOST_LOCAL_VLLM_CONTAINER_NAME } from "../../../../src/lib/inference/serving/vllm-host-local-lifecycle.ts";
import { loadManagedVllmApiKey } from "../../../../src/lib/inference/vllm-api-key.ts";
import { execTimeout, testTimeout } from "../../../helpers/timeouts.ts";
import { resultText } from "../../fixtures/clients/index.ts";
import { parseConfigExport } from "./config-export-validation.ts";
import { expect, test } from "../../fixtures/e2e-test.ts";
import {
  CLI,
  cleanupGpu,
  cleanupOllama,
  createGpuPrivateHome,
  ensureOllama,
  env,
  ollamaProxyTokenFile,
  readTokenFileChecked,
  REPO_ROOT,
  SANDBOX_NAME,
  startAttachedOllama,
  trackGpuGatewayCleanup,
  waitForAttachedOllama,
} from "../gpu-e2e-helpers.ts";

const TIMEOUT_MS = testTimeout(75 * 60_000);
const VLLM_EXPORT_TIMEOUT_MS = testTimeout(90 * 60_000);

function vllmExportEnv(): NodeJS.ProcessEnv {
  return env({
    NEMOCLAW_AGENT: "openclaw",
    NEMOCLAW_MODEL: "",
    NEMOCLAW_PROVIDER: "",
    NEMOCLAW_SANDBOX_GPU: "0",
    NEMOCLAW_SANDBOX_GPU_DEVICE: "",
    NEMOCLAW_SERVING_PRESET: "",
    NEMOCLAW_VLLM_EXTRA_ARGS_JSON: "",
    NEMOCLAW_VLLM_MODEL: "",
    NEMOCLAW_VLLM_PORT: "18000",
    NEMOCLAW_WEB_SEARCH_PROVIDER: "none",
  });
}

/** The Ollama daemon context window that Classic Hermes onboarding records and requires. */
const HERMES_OLLAMA_CONTEXT_FLOOR = 64_000;
const UPSTREAM_REVIEW = /^# review services\.ollama-auth\.upstream value=(\{[^\n]*?\}): /mu;

export function registerLocalInferenceExportCases(): void {
  // Runs before the OpenClaw case, which moves the Ollama service to port 11439.
  test(
    "Hermes exports attached Ollama with the context window onboarding recorded (#15307)",
    {
      timeout: TIMEOUT_MS,
      meta: {
        e2ePhases: [
          "prepare the Hermes Ollama export host",
          "onboard Hermes on Ollama without sandbox GPU",
          "export the Hermes Ollama configuration",
        ],
      },
    },
    async ({ artifacts, cleanup, host, lifecycle, progress, runtimeProvider, sandbox }) => {
      await artifacts.target.declare({
        id: "gpu-e2e",
        boundary:
          "native Linux Docker + host Ollama at the Hermes context floor + NemoClaw proxy + managed Hermes + SDK configuration export",
        credentialBoundary:
          "The existing proxy owner authenticates observation; exported inference providers omit credentials and internal endpoints.",
      });
      // The SDK rejects gateway state below a world-writable ancestor such as /tmp.
      const directory = createGpuPrivateHome(os.homedir());
      const exportEnv = env({
        HOME: directory,
        NEMOCLAW_AGENT: "hermes",
        NEMOCLAW_SANDBOX_GPU: "0",
        NEMOCLAW_SANDBOX_GPU_DEVICE: "",
        NEMOCLAW_WEB_SEARCH_PROVIDER: "none",
      });
      const modelName = exportEnv.NEMOCLAW_MODEL!;
      trackGpuGatewayCleanup(
        cleanup,
        host,
        lifecycle,
        exportEnv,
        "hermes-export-cleanup-gateway",
        () => fs.rmSync(directory, { recursive: true, force: true }),
      );
      cleanup.trackDisposable(
        "stop Ollama processes after Hermes export qualification",
        async () => {
          const result = await cleanupOllama(host, "hermes-export-cleanup-ollama-processes");
          expect(result.exitCode, resultText(result)).toBe(0);
        },
      );
      await cleanupGpu(host, lifecycle, sandbox, exportEnv);
      await runtimeProvider.requireAvailable({
        artifactName: "hermes-export-runtime-info",
        scenarioLabel: "Hermes attached Ollama export",
      });
      await ensureOllama(host);
      const preparedModel = await host.command(
        "bash",
        [
          "-c",
          `set -e
sudo -n systemctl start ollama.service
curl -q --noproxy '*' -fsS --max-time 2 --retry 20 --retry-connrefused --retry-delay 1 --retry-max-time 60 http://127.0.0.1:11434/api/tags
exec ollama pull "$1"`,
          "prepare-model",
          modelName,
        ],
        {
          artifactName: "hermes-export-prepare-model",
          env: env({ OLLAMA_HOST: "127.0.0.1:11434" }),
          timeoutMs: execTimeout(20 * 60000),
        },
      );
      expect(preparedModel.exitCode, resultText(preparedModel)).toBe(0);
      cleanup.trackDisposable("delete the Hermes export sandbox", () =>
        sandbox.cleanupSandbox(SANDBOX_NAME, {
          artifactName: "hermes-export-cleanup-openshell",
          env: exportEnv,
          timeoutMs: 60000,
        }),
      );
      cleanup.trackSandbox(host, SANDBOX_NAME, {
        artifactName: "hermes-export-cleanup-sandbox",
        env: exportEnv,
        timeoutMs: 120000,
      });
      progress.phase("onboard Hermes on Ollama without sandbox GPU");
      const onboard = await host.command(
        "node",
        [CLI, "onboard", "--fresh", "--non-interactive", "--yes-i-accept-third-party-software"],
        {
          artifactName: "hermes-export-onboard-ollama",
          cwd: REPO_ROOT,
          env: exportEnv,
          timeoutMs: execTimeout(30 * 60000),
        },
      );
      expect(onboard.exitCode, resultText(onboard)).toBe(0);
      progress.phase("export the Hermes Ollama configuration");
      const tags = await host.command(
        "curl",
        ["-q", "--noproxy", "*", "-fsS", "--max-time", "5", "http://127.0.0.1:11434/api/tags"],
        { artifactName: "hermes-export-model-identity", env: exportEnv, timeoutMs: 10000 },
      );
      const model = (
        JSON.parse(tags.stdout) as { models: Array<{ name: string; digest: string }> }
      ).models.find(({ name }) => name === modelName);
      const outputPath = path.join(directory, "hermes-ollama.yaml");
      const exported = await host.command(
        "node",
        [CLI, "config", "export", SANDBOX_NAME, "--output", outputPath, "--json"],
        { artifactName: "hermes-export-ollama", cwd: REPO_ROOT, env: exportEnv, timeoutMs: 60000 },
      );
      expect(exported.exitCode, resultText(exported)).toBe(0);
      const yaml = fs.readFileSync(outputPath, "utf8");
      const document = parseConfigExport(yaml);
      expect(Object.values(document.spec.sandboxes).map(({ harness }) => harness.kind)).toEqual([
        "nvidia.fabric.hermes",
      ]);
      const service = document.spec.services?.["ollama-auth"] as
        | V1Alpha1OllamaProxyService
        | undefined;
      expect(service?.upstream.model).toEqual({
        name: modelName,
        digest: model!.digest.replace(/^sha256:/u, ""),
      });
      const upstreamReview = JSON.parse(UPSTREAM_REVIEW.exec(yaml)?.[1] ?? "null") as {
        contextWindow?: number;
      } | null;
      expect(upstreamReview?.contextWindow).toBeGreaterThanOrEqual(HERMES_OLLAMA_CONTEXT_FLOOR);
      const proxyToken = readTokenFileChecked(ollamaProxyTokenFile(directory)).token;
      artifacts.addRedactionValues([proxyToken]);
      expect(
        yaml.includes(proxyToken) || /credential|NEMOCLAW_|openshell:resolve:env/u.test(yaml),
      ).toBe(false);
      await artifacts.writeText("hermes-ollama-config-export.yaml", yaml);
    },
  );

  test(
    "OpenClaw exports attached Ollama through a named proxy service (#11435, #11977, #12012)",
    {
      timeout: TIMEOUT_MS,
      meta: {
        e2ePhases: [
          "prepare the Ollama export host",
          "onboard OpenClaw without sandbox GPU",
          "attach the export daemon",
          "export the attached Ollama configuration",
        ],
      },
    },
    async ({ artifacts, cleanup, host, lifecycle, progress, runtimeProvider, sandbox }) => {
      await artifacts.target.declare({
        id: "gpu-e2e",
        boundary:
          "native Linux Docker + attached Ollama daemon + NemoClaw proxy + managed OpenClaw + SDK configuration export",
        credentialBoundary:
          "The existing proxy owner authenticates observation; exported inference providers omit credentials and internal endpoints.",
      });
      // The SDK rejects gateway state below a world-writable ancestor such as /tmp.
      const directory = createGpuPrivateHome(os.homedir());
      const exportEnv = env({
        HOME: directory,
        NEMOCLAW_AGENT: "openclaw",
        NEMOCLAW_SANDBOX_GPU: "0",
        NEMOCLAW_SANDBOX_GPU_DEVICE: "",
        NEMOCLAW_OLLAMA_PORT: "11439",
        NEMOCLAW_MODEL: "qwen2.5:0.5b",
        NEMOCLAW_WEB_SEARCH_PROVIDER: "none",
        OLLAMA_HOST: "127.0.0.1:11439",
        OLLAMA_CONTEXT_LENGTH: "32768",
      });
      trackGpuGatewayCleanup(cleanup, host, lifecycle, exportEnv, "export-cleanup-gateway", () =>
        fs.rmSync(directory, { recursive: true, force: true }),
      );
      let daemonOwner: ReturnType<typeof startAttachedOllama> | undefined;
      cleanup.trackDisposable("stop Ollama processes after export qualification", async () => {
        const result = await cleanupOllama(host, "export-cleanup-ollama-processes");
        expect(result.exitCode, resultText(result)).toBe(0);
      });
      cleanup.trackDisposable("stop the fixture-owned Ollama daemon", () =>
        daemonOwner?.terminate(),
      );
      await cleanupGpu(host, lifecycle, sandbox, exportEnv);
      await runtimeProvider.requireAvailable({
        artifactName: "export-runtime-info",
        scenarioLabel: "attached Ollama export",
      });
      await ensureOllama(host);
      await cleanupOllama(host, "export-stop-default-ollama");
      const preparedModel = await host.command(
        "bash",
        [
          "-c",
          `set -e
sudo -n systemctl start ollama.service
curl -q --noproxy '*' -fsS --max-time 2 --retry 20 --retry-connrefused --retry-delay 1 --retry-max-time 60 http://127.0.0.1:11434/api/tags
exec ollama pull qwen2.5:0.5b`,
        ],
        {
          artifactName: "export-prepare-installed-model",
          env: env({ OLLAMA_HOST: "127.0.0.1:11434" }),
          timeoutMs: execTimeout(20 * 60000),
        },
      );
      expect(preparedModel.exitCode, resultText(preparedModel)).toBe(0);
      cleanup.trackDisposable("delete the export sandbox", () =>
        sandbox.cleanupSandbox(SANDBOX_NAME, {
          artifactName: "export-cleanup-openshell",
          env: exportEnv,
          timeoutMs: 60000,
        }),
      );
      cleanup.trackSandbox(host, SANDBOX_NAME, {
        artifactName: "export-cleanup-sandbox",
        env: exportEnv,
        timeoutMs: 120000,
      });
      progress.phase("onboard OpenClaw without sandbox GPU");
      const onboard = await host.command(
        "node",
        [CLI, "onboard", "--fresh", "--non-interactive", "--yes-i-accept-third-party-software"],
        {
          artifactName: "export-onboard-ollama",
          cwd: REPO_ROOT,
          env: exportEnv,
          timeoutMs: execTimeout(20 * 60000),
        },
      );
      expect(onboard.exitCode, resultText(onboard)).toBe(0);
      progress.phase("attach the export daemon");
      // Onboarding restarts the installer service on the same port; stop it before the child binds.
      const stoppedService = await host.command(
        "sudo",
        ["-n", "systemctl", "stop", "ollama.service"],
        {
          artifactName: "export-stop-competing-service",
          env: exportEnv,
          timeoutMs: 60000,
        },
      );

      expect(stoppedService.exitCode, resultText(stoppedService)).toBe(0);
      daemonOwner = startAttachedOllama(progress, exportEnv);
      await waitForAttachedOllama(host, exportEnv);
      await host.command("ollama", ["pull", "qwen2.5:0.5b"], {
        artifactName: "export-prepare-attached-model",
        env: exportEnv,
        timeoutMs: execTimeout(20 * 60000),
      });
      const tags = await host.command(
        "curl",
        ["-q", "--noproxy", "*", "-fsS", "--max-time", "5", "http://127.0.0.1:11439/api/tags"],
        { artifactName: "export-attached-model-identity", env: exportEnv, timeoutMs: 10000 },
      );
      const model = (
        JSON.parse(tags.stdout) as { models: Array<{ name: string; digest: string }> }
      ).models.find(({ name }) => name === "qwen2.5:0.5b");
      progress.phase("export the attached Ollama configuration");
      const firstPath = path.join(directory, "first.yaml");
      const exported = await host.command(
        "node",
        [CLI, "config", "export", SANDBOX_NAME, "--output", firstPath, "--json"],
        { artifactName: "export-ollama-first", cwd: REPO_ROOT, env: exportEnv, timeoutMs: 60000 },
      );
      expect(exported.exitCode, resultText(exported)).toBe(0);
      const firstYaml = fs.readFileSync(firstPath, "utf8");
      const first = parseConfigExport(firstYaml);
      const service = first.spec.services?.["ollama-auth"] as
        | V1Alpha1OllamaProxyService
        | undefined;
      expect(service?.upstream.model.digest).toBe(model!.digest.replace(/^sha256:/u, ""));
      const proxyToken = readTokenFileChecked(ollamaProxyTokenFile(directory)).token;
      artifacts.addRedactionValues([proxyToken]);
      expect(
        firstYaml.includes(proxyToken) ||
          /credential|NEMOCLAW_|openshell:resolve:env/u.test(firstYaml),
      ).toBe(false);
      await artifacts.writeText("ollama-config-export.yaml", firstYaml);
    },
  );

  test.for(["initial", "after retirement"])(
    "Managed vLLM %s: recorded-port health, export, and final-consumer retirement (#12012, #11374)",
    {
      timeout: VLLM_EXPORT_TIMEOUT_MS,
      meta: {
        e2ePhases: [
          "qualify the managed vLLM export host",
          "onboard the fixed managed vLLM profile",
          "export the managed vLLM configuration",
          "verify the recorded custom port without the onboarding override",
        ],
      },
    },
    async (cycle, { artifacts, cleanup, host, lifecycle, progress, runtimeProvider, sandbox }) => {
      const exportEnv = vllmExportEnv();
      const statusEnv = { ...exportEnv, NEMOCLAW_VLLM_PORT: "" };
      await artifacts.target.declare({
        id: "gpu-e2e",
        boundary:
          "native Linux Docker + fixed catalog-owned managed vLLM + managed OpenClaw + SDK configuration export",
        credentialBoundary:
          "The managed vLLM bearer key remains in owner-only host state and is registered with the artifact redactor before evidence publication.",
        profileId: EXPORTED_VLLM_PROFILE_ID,
        cycle,
        sandboxName: SANDBOX_NAME,
      });

      progress.phase("qualify the managed vLLM export host");
      await runtimeProvider.requireAvailable({
        artifactName: "vllm-export-runtime-info",
        scenarioLabel: "managed vLLM export",
      });
      const preflight = await host.command(
        "docker",
        ["inspect", "--format", "{{.Id}}", HOST_LOCAL_VLLM_CONTAINER_NAME],
        {
          artifactName: "vllm-export-preflight-container",
          env: exportEnv,
          timeoutMs: 30_000,
        },
      );
      expect(
        `${String(preflight.exitCode)}\n${resultText(preflight)}`,
        `Refusing to replace a pre-existing ${HOST_LOCAL_VLLM_CONTAINER_NAME} container.`,
      ).toMatch(/^1\n[\s\S]*no such (?:object|container)/iu);
      await cleanupGpu(host, lifecycle, sandbox, exportEnv);

      cleanup.trackDisposable("verify final-consumer vLLM retirement", async () => {
        try {
          const remaining = await host.command(
            "docker",
            [
              "container",
              "ls",
              "--all",
              "--quiet",
              "--filter",
              `name=^/${HOST_LOCAL_VLLM_CONTAINER_NAME}$`,
            ],
            { artifactName: "vllm-retired-inventory", env: exportEnv, timeoutMs: 30_000 },
          );
          const listener = await host.command("ss", ["-H", "-ltn", "sport = :18000"], {
            artifactName: "vllm-retired-listener",
            env: exportEnv,
            timeoutMs: 30_000,
          });
          expect(
            {
              inventoryExit: remaining.exitCode,
              containers: remaining.stdout.trim(),
              listenerExit: listener.exitCode,
              listeners: listener.stdout.trim(),
            },
            `${resultText(remaining)}\n${resultText(listener)}`,
          ).toEqual({ inventoryExit: 0, containers: "", listenerExit: 0, listeners: "" });
        } finally {
          // Preserve failed retirement evidence before the fixture attempts best-effort cleanup.
          cleanupLocalModelRuntimes({ env: exportEnv, sandboxName: SANDBOX_NAME });
        }
      });

      trackGpuGatewayCleanup(cleanup, host, lifecycle, exportEnv, "vllm-export-cleanup-gateway");
      cleanup.trackDisposable("delete the managed vLLM export OpenShell sandbox", () =>
        sandbox.cleanupSandbox(SANDBOX_NAME, {
          artifactName: "vllm-export-cleanup-openshell",
          env: exportEnv,
          timeoutMs: 60_000,
        }),
      );
      cleanup.trackSandbox(host, SANDBOX_NAME, {
        artifactName: "vllm-export-cleanup-sandbox",
        env: exportEnv,
        timeoutMs: 15 * 60_000,
      });

      progress.phase("onboard the fixed managed vLLM profile");
      const onboard = await host.command(
        "node",
        [
          CLI,
          "onboard",
          "--profile",
          EXPORTED_VLLM_PROFILE_ID,
          "--fresh",
          "--non-interactive",
          "--yes-i-accept-third-party-software",
        ],
        {
          artifactName: "vllm-export-onboard",
          cwd: REPO_ROOT,
          env: exportEnv,
          timeoutMs: execTimeout(75 * 60_000),
        },
      );
      expect(onboard.exitCode, resultText(onboard)).toBe(0);
      const apiKey = loadManagedVllmApiKey();
      artifacts.addRedactionValues([apiKey ?? ""]);

      progress.phase("export the managed vLLM configuration");
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-vllm-export-"));
      cleanup.trackDisposable("remove private managed vLLM export documents", () =>
        fs.rmSync(directory, { recursive: true, force: true }),
      );
      const outputPath = path.join(directory, "export.yaml");
      const exported = await host.command(
        "node",
        [CLI, "config", "export", SANDBOX_NAME, "--output", outputPath, "--json"],
        {
          artifactName: "vllm-export",
          cwd: REPO_ROOT,
          env: exportEnv,
          timeoutMs: 60_000,
        },
      );
      expect(exported.exitCode, resultText(exported)).toBe(0);
      const yaml = fs.readFileSync(outputPath, "utf8");
      parseConfigExport(yaml);
      expect(apiKey && yaml.includes(apiKey)).toBe(false);
      await artifacts.writeText("vllm-config-export.yaml", yaml);

      progress.phase("verify the recorded custom port without the onboarding override");
      const status = await host.command("node", [CLI, SANDBOX_NAME, "status", "--json"], {
        artifactName: "vllm-recorded-port-status",
        cwd: REPO_ROOT,
        env: statusEnv,
        timeoutMs: 180_000,
      });
      const health = JSON.parse(status.stdout) as {
        inferenceHealth: { subprobes: Array<{ endpoint: string; ok: boolean }> };
      };
      expect(
        health.inferenceHealth.subprobes.find(
          (probe) => probe.endpoint === "http://127.0.0.1:18000/v1/models",
        )?.ok,
      ).toBe(true);
      const doctor = await host.command("node", [CLI, SANDBOX_NAME, "doctor", "--json"], {
        artifactName: "vllm-recorded-port-doctor",
        cwd: REPO_ROOT,
        env: statusEnv,
        timeoutMs: 180_000,
      });
      const diagnosis = JSON.parse(doctor.stdout) as {
        checks: Array<{ detail: string; status: string }>;
      };
      expect(
        diagnosis.checks.find(
          (check) => check.detail === "http://127.0.0.1:18000/v1/models reachable",
        )?.status,
      ).toBe("ok");
      const connect = await host.command("node", [CLI, SANDBOX_NAME, "connect", "--probe-only"], {
        artifactName: "vllm-recorded-port-connect",
        cwd: REPO_ROOT,
        env: statusEnv,
        timeoutMs: 300_000,
      });
      expect(connect.exitCode, resultText(connect)).toBe(0);
    },
  );
}
