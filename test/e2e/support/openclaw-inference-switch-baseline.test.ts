// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertManagedGatewayStateDirectoryParentTrusted } from "../../../src/lib/onboard/gateway/state-dir.ts";
import { CleanupRegistry } from "../fixtures/cleanup.ts";
import { shellQuote } from "../fixtures/clients/command.ts";

const captured = vi.hoisted(() => ({ test: vi.fn() }));
vi.mock("../live/cloudflared-prerequisite.ts", () => ({
  resolveVerifiedCloudflaredBinary: async () => "/verified/cloudflared",
}));
vi.mock("../live/mcp-bridge-servers.ts", () => ({
  startPublicMcpHttpsTunnel: vi.fn(
    async (options: { server: { port: number }; readinessPath: string }) => {
      const response = await fetch(
        `http://127.0.0.1:${options.server.port}${options.readinessPath}`,
        {
          method: "HEAD",
        },
      );
      expect(response.status).toBe(200);
      return { origin: "https://baseline.trycloudflare.com" };
    },
  ),
}));
vi.mock("../fixtures/e2e-test.ts", async () => ({
  expect: (await import("vitest")).expect,
  test: Object.assign(captured.test, {
    skipIf: (skip: boolean) => (skip ? vi.fn() : captured.test),
  }),
}));
vi.mock("../fixtures/managed-image-receipt.ts", () => ({
  selectedE2eManagedImageReference: () => "example.invalid/openclaw@sha256:" + "a".repeat(64),
}));

// Mock live suite registration before warming the module outside test deadlines.
beforeAll(async () => {
  vi.spyOn(describe, "each").mockReturnValue(vi.fn());
  await import("../live/openclaw-inference-switch.test.ts");
});

const disposables: Array<() => unknown> = [];
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  vi.spyOn(describe, "each").mockReturnValue(vi.fn());
});
async function disposeResources(): Promise<void> {
  for (const dispose of disposables.splice(0).reverse()) await dispose();
}
afterEach(async () => {
  Object.defineProperty(process, "platform", platform);
  await disposeResources();
  vi.doUnmock("../live/openclaw-inference-switch-helpers.ts");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function loadNativeSwitchRun(nativeCustom = false) {
  vi.resetModules();
  captured.test.mockClear();
  const { startPublicMcpHttpsTunnel } = await import("../live/mcp-bridge-servers.ts");
  vi.mocked(startPublicMcpHttpsTunnel).mockClear();
  vi.stubEnv(
    "NEMOCLAW_SWITCH_PROVIDER",
    nativeCustom ? "compatible-anthropic-endpoint" : "nvidia-prod",
  );
  vi.stubEnv("NEMOCLAW_SWITCH_MOCK_ANTHROPIC", nativeCustom ? "1" : "0");
  vi.stubEnv("NEMOCLAW_SWITCH_NATIVE_CUSTOM", nativeCustom ? "1" : "0");
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((file) =>
    String(file).endsWith("bin/nemoclaw.js") ? true : exists(file),
  );
  await import("../live/openclaw-inference-switch.test.ts");
  const { startTestProgress } = await import("../fixtures/progress.ts");
  const progress = startTestProgress(
    "native switch baseline",
    captured.test.mock.calls[0]![1].meta.e2ePhases,
    { logLine: () => undefined },
  );
  disposables.push(() => progress.stop());
  const run = captured.test.mock.calls[0]![2] as (input: object) => Promise<void>;
  return { progress, run };
}

it.each([
  {
    label: "valid reply",
    status: 200,
    model: "mock-anthropic-model",
    malformed: false,
    passes: true,
    expected: "ok",
  },
  {
    label: "edge rejection",
    status: 403,
    model: "mock-anthropic-model",
    malformed: false,
    passes: false,
    expected: expect.stringContaining("Sandbox inference did not work after switch: HTTP 403"),
  },
  {
    label: "wrong model",
    status: 200,
    model: "wrong-model",
    malformed: false,
    passes: false,
    expected: expect.stringContaining("expected model mock-anthropic-model, got wrong-model"),
  },
  {
    label: "malformed reply",
    status: 200,
    model: "mock-anthropic-model",
    malformed: true,
    passes: false,
    expected: expect.stringContaining("HTTP 200 response was not parseable JSON"),
  },
])(
  "identifies the native Anthropic fixture client and checks $label",
  async ({ status, model, malformed, passes, expected }) => {
    vi.stubEnv("NEMOCLAW_SWITCH_INFERENCE_API", "anthropic-messages");
    vi.stubEnv("NEMOCLAW_SWITCH_MODEL", "mock-anthropic-model");
    await loadNativeSwitchRun(true);
    const { checkSandboxInference } = await import("../live/openclaw-inference-switch.test.ts");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "switch-inference-probe-"));
    disposables.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const requests: Array<{
      method: string | undefined;
      url: string | undefined;
      headers: object;
      body: string;
    }> = [];
    const server = createServer(async (request, response) => {
      const body = await text(request);
      requests.push({ method: request.method, url: request.url, headers: request.headers, body });
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(
        malformed
          ? "not JSON"
          : JSON.stringify({ model, content: [{ type: "text", text: "PONG" }] }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    disposables.push(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    const placeholder = "openshell:resolve:env:v1_COMPATIBLE_ANTHROPIC_API_KEY";
    const execShell = vi.fn(async (_name: string, script: string) => {
      // Materialize the sandbox's fixed payload path in this test's private directory.
      const localScript = script.replaceAll(
        "/tmp/nemoclaw-switch-payload.json",
        shellQuote(path.join(directory, "payload.json")),
      );
      const result = await promisify(execFile)("bash", ["-c", localScript], {
        env: { HOME: directory, PATH: process.env.PATH, COMPATIBLE_ANTHROPIC_API_KEY: placeholder },
        timeout: 5_000,
      });
      return { ...result, exitCode: 0 };
    });
    const writeJson = vi.fn(async () => "artifact.json");
    const probe = checkSandboxInference(
      { execShell } as unknown as Parameters<typeof checkSandboxInference>[0],
      { writeJson } as unknown as Parameters<typeof checkSandboxInference>[1],
      directory,
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    );
    expect(await probe.catch((error: Error) => error.message)).toEqual(expected);
    expect(execShell).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "POST",
      url: "/v1/messages",
      headers: {
        "user-agent": "NemoClaw-E2E-PublicFixture/1.0",
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": placeholder,
      },
    });
    expect(JSON.parse(requests[0]!.body)).toEqual({
      model: "mock-anthropic-model",
      messages: [{ role: "user", content: "Reply with exactly one word: PONG" }],
      max_tokens: 32,
    });
    expect(fs.existsSync(path.join(directory, "payload.json"))).toBe(false);
    expect(writeJson).toHaveBeenCalledWith(
      "retry/openclaw-post-switch-inference.json",
      expect.objectContaining({ outcome: passes ? "passed-first-attempt" : "failed-no-retry" }),
    );
  },
);

it("keeps the tunneled Anthropic mock authenticated and ready for HEAD probes (#13904)", async () => {
  vi.stubEnv("COMPATIBLE_ANTHROPIC_API_KEY", "unit-anthropic-key");
  const { progress } = await loadNativeSwitchRun(true);
  const { startMockAnthropicProvider } = await import("../live/openclaw-inference-switch.test.ts");
  const { startPublicMcpHttpsTunnel } = await import("../live/mcp-bridge-servers.ts");
  const provider = await startMockAnthropicProvider({
    cleanup: new CleanupRegistry(),
    progress,
    cloudflaredBin: "/verified/cloudflared",
    nativeCustom: true,
    port: 0,
  });
  try {
    expect(provider.endpointUrl).toBe("https://baseline.trycloudflare.com");
    const port = vi.mocked(startPublicMcpHttpsTunnel).mock.calls[0]![0].server.port;
    const request = { method: "POST", body: JSON.stringify({ model: "mock-anthropic-model" }) };
    const rejected = await fetch(`http://127.0.0.1:${port}/v1/messages`, request);
    expect(rejected.status).toBe(401);
    const accepted = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      ...request,
      headers: { "x-api-key": "unit-anthropic-key" },
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ content: [{ type: "text", text: "PONG" }] });
  } finally {
    await provider.close();
  }
});

it("closes the Anthropic fixture when public tunnel setup fails (#13904)", async () => {
  const { progress } = await loadNativeSwitchRun(true);
  const { startMockAnthropicProvider } = await import("../live/openclaw-inference-switch.test.ts");
  const { startPublicMcpHttpsTunnel } = await import("../live/mcp-bridge-servers.ts");
  const cleanup = new CleanupRegistry();
  const failure = new Error("public tunnel unavailable");
  vi.mocked(startPublicMcpHttpsTunnel).mockRejectedValueOnce(failure);
  try {
    await expect(
      startMockAnthropicProvider({ cleanup, progress, nativeCustom: true, port: 0 }),
    ).rejects.toBe(failure);
  } finally {
    expect((await cleanup.runAll()).failures).toEqual([]);
  }
  const port = vi.mocked(startPublicMcpHttpsTunnel).mock.calls[0]![0].server.port;
  await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
});

it("authenticates Anthropic requests while its public tunnel starts (#13904)", async () => {
  vi.stubEnv("COMPATIBLE_ANTHROPIC_API_KEY", "unit-anthropic-key");
  const { progress } = await loadNativeSwitchRun(true);
  const { startMockAnthropicProvider } = await import("../live/openclaw-inference-switch.test.ts");
  const { startPublicMcpHttpsTunnel } = await import("../live/mcp-bridge-servers.ts");
  const cleanup = new CleanupRegistry();
  vi.mocked(startPublicMcpHttpsTunnel).mockImplementationOnce(async ({ server }) => {
    const request = {
      method: "POST",
      body: JSON.stringify({ model: "mock-anthropic-model" }),
      signal: AbortSignal.timeout(3_000),
    };
    const url = `http://127.0.0.1:${server.port}/v1/messages`;
    expect((await fetch(url, request)).status).toBe(401);
    const accepted = await fetch(url, {
      ...request,
      headers: { "x-api-key": "unit-anthropic-key" },
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ content: [{ type: "text", text: "PONG" }] });
    return { origin: "https://baseline.trycloudflare.com", url: "", close: async () => {} };
  });
  try {
    await startMockAnthropicProvider({ cleanup, progress, nativeCustom: true, port: 0 });
  } finally {
    expect((await cleanup.runAll()).failures).toEqual([]);
  }
});

it.each(
  [false, true].flatMap((nativeCustom) =>
    ["6.8.0-generic", "6.6.87.2-microsoft-standard-WSL2"].flatMap((release) =>
      ["docker", "podman"].map((runtime) => ({ nativeCustom, release, runtime })),
    ),
  ),
)(
  "selects the authenticated baseline with native custom=$nativeCustom on $runtime and $release",
  async ({ nativeCustom, release, runtime }) => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    vi.spyOn(os, "release").mockReturnValue(release);
    vi.stubEnv("NEMOCLAW_GATEWAY_RUNTIME", runtime);
    vi.stubEnv("OPENSHELL_PODMAN_SOCKET", "/run/user/1001/podman/podman.sock");
    const { progress, run } = await loadNativeSwitchRun(nativeCustom);
    const result = { exitCode: 0, stdout: "", stderr: "" };
    const stop = new Error("onboarding captured");
    const nemoclaw = vi.fn(
      async (_args: string[], _options: { env: NodeJS.ProcessEnv; redactionValues: string[] }) => {
        throw stop;
      },
    );
    const required = vi.fn((name: string) => {
      expect(name).toBe("NVIDIA_API_KEY");
      return "nvapi-public-fixture-key";
    });
    const cleanupSandbox = vi.fn(async () => undefined);
    const expectRemoved = vi.fn(async () => undefined);
    await expect(
      run({
        artifacts: { target: { declare: vi.fn() }, writeJson: vi.fn(async () => "artifact.json") },
        cleanup: {
          trackDisposable: (_name: string, dispose: () => unknown) => disposables.push(dispose),
          trackGateway: vi.fn(),
          trackSandbox: vi.fn(),
        },
        host: {
          nemoclaw,
          cleanupGatewayRegistration: vi.fn(async () => undefined),
          cleanupSandbox,
          command: vi.fn(async (_cmd, _args, options) =>
            options?.artifactName === "native-baseline-endpoint-address"
              ? { ...result, stdout: "route 10.20.30.40" }
              : result,
          ),
        },
        progress,
        gateway: { expectRemoved },
        runtimeProvider: { id: runtime, requireAvailable: vi.fn() },
        sandbox: { openshell: vi.fn(async () => result), cleanupSandbox: vi.fn() },
        secrets: { required },
      }),
    ).rejects.toBe(stop);
    expect(required.mock.calls).toEqual(nativeCustom ? [] : [["NVIDIA_API_KEY"]]);
    const args = nemoclaw.mock.calls[0]![0];
    expect(args).toEqual([
      "onboard",
      "--non-interactive",
      "--yes",
      ...(runtime === "docker" ? ["--from", expect.any(String)] : []),
    ]);
    const customDockerfile = args[4];
    expect(customDockerfile ? fs.readFileSync(customDockerfile, "utf8") : null).toEqual(
      runtime === "docker" ? expect.stringContaining("ARG NEMOCLAW_MESSAGING_PLAN_B64=") : null,
    );
    const options = nemoclaw.mock.calls[0]![1];
    const environment = options.env;
    expect(() =>
      assertManagedGatewayStateDirectoryParentTrusted(`${environment.HOME}/gateway-state`),
    ).not.toThrow();
    expect(environment.NEMOCLAW_PROVIDER).toBe("custom");
    expect(new URL(environment.NEMOCLAW_ENDPOINT_URL!).hostname).toBe(
      nativeCustom ? "baseline.trycloudflare.com" : "integrate.api.nvidia.com",
    );
    expect(environment.NEMOCLAW_POLICY_TIER).toBe("balanced");
    expect(environment.NEMOCLAW_TRUSTED_PRIVATE_INFERENCE_HOSTS).toBeUndefined();
    expect(environment.NEMOCLAW_MODEL).toBe(
      nativeCustom ? "openclaw-switch-baseline-model" : "nvidia/nemotron-3.5-super-vl-120b-a12b",
    );
    expect(environment.COMPATIBLE_API_KEY).toBe(
      nativeCustom ? "openclaw-switch-baseline-credential" : "nvapi-public-fixture-key",
    );
    expect(environment.NVIDIA_INFERENCE_API_KEY).toBe(
      nativeCustom ? undefined : "nvapi-public-fixture-key",
    );
    expect(environment.NVIDIA_API_KEY).toBeUndefined();
    expect(options.redactionValues.includes("nvapi-public-fixture-key")).toBe(!nativeCustom);
    expect(options.redactionValues).toContain(environment.COMPATIBLE_API_KEY);
    await disposeResources();
    expect(cleanupSandbox).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ cleanupGateway: true }),
    );
    expect(expectRemoved).toHaveBeenCalledExactlyOnceWith(
      "nemoclaw",
      expect.objectContaining({ artifactName: "cleanup-inference-switch-gateway-absent" }),
    );
  },
);

it.each([
  {
    label: "invalid",
    required: () => "invalid-key",
    expected: "NVIDIA_API_KEY must be a public NVIDIA Endpoints nvapi-* key",
  },
  {
    label: "missing",
    required: () => {
      throw new Error("NVIDIA_API_KEY unavailable");
    },
    expected: "NVIDIA_API_KEY unavailable",
  },
])(
  "rejects a $label NVIDIA key before starting the baseline provider",
  async ({ required, expected }) => {
    const startBaseline = vi.fn();
    vi.doMock("../live/openclaw-inference-switch-helpers.ts", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../live/openclaw-inference-switch-helpers.ts")>()),
      startMockOpenClawBaselineProvider: startBaseline,
    }));
    const { progress, run } = await loadNativeSwitchRun();
    const getKey = vi.fn(required);
    await expect(
      run({
        artifacts: { target: { declare: vi.fn() }, writeJson: vi.fn(async () => "artifact.json") },
        cleanup: { trackDisposable: vi.fn() },
        progress,
        runtimeProvider: { requireAvailable: vi.fn() },
        secrets: { required: getKey },
      }),
    ).rejects.toThrow(expected);
    expect(getKey).toHaveBeenCalledExactlyOnceWith("NVIDIA_API_KEY");
    expect(startBaseline).not.toHaveBeenCalled();
  },
);
