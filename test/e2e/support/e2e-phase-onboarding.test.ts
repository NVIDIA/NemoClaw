// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { ONBOARD_FINAL_HANDOFF_COMMAND_TIMEOUT_MS } from "../../../tools/e2e/onboard-timeout-contract.mts";
import { ArtifactSink } from "../fixtures/artifacts.ts";
import { type CommandRunner, HostCliClient } from "../fixtures/clients/index.ts";
import { DCODE_BASE_IMAGE, DCODE_BASE_IMAGE_ENV } from "../fixtures/dcode-base-image.ts";
import type { E2ETargetFixtures } from "../fixtures/e2e-test.ts";
import type { EnvironmentReady } from "../fixtures/phases/index.ts";
import { OnboardingPhaseFixture, type OnboardingSecrets } from "../fixtures/phases/index.ts";
import type {
  ShellProbeResult,
  ShellProbeRunOptions,
  TrustedShellCommand,
} from "../fixtures/shell-probe.ts";

interface RunnerCall {
  command: string;
  args: string[];
  options?: ShellProbeRunOptions;
}

interface CleanupCall {
  name: string;
  run: () => Promise<void> | void;
}

const DCODE_BASE_IMAGE_REF = `${DCODE_BASE_IMAGE}@sha256:${"a".repeat(64)}`;
const DCODE_BASE_IMAGE_INDEX_REF = `${DCODE_BASE_IMAGE}@sha256:${"b".repeat(64)}`;

async function withProcessEnvironment<T>(
  values: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
  try {
    return await run();
  } finally {
    vi.unstubAllEnvs();
  }
}

function shellResult(exitCode: number, output = ""): ShellProbeResult {
  return {
    command: [],
    exitCode,
    signal: null,
    timedOut: false,
    stdout: output,
    stderr: exitCode === 0 ? "" : output,
    artifacts: {
      stdout: "/tmp/stdout.txt",
      stderr: "/tmp/stderr.txt",
      result: "/tmp/result.json",
    },
  };
}

function readJson(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

class FakeRunner implements CommandRunner {
  readonly calls: RunnerCall[] = [];
  private readonly responses: ShellProbeResult[] = [];

  enqueue(response: ShellProbeResult): void {
    this.responses.push(response);
  }

  async run(
    command: TrustedShellCommand,
    options?: ShellProbeRunOptions,
  ): Promise<ShellProbeResult> {
    this.calls.push({ command: command.command, args: [...command.args], options });
    const response = this.responses.shift();
    if (!response) {
      throw new Error(
        `FakeRunner response missing for command: ${command.command} ${command.args.join(" ")}`,
      );
    }
    return response;
  }
}

class FakeCleanup {
  readonly calls: CleanupCall[] = [];

  add(name: string, run: () => Promise<void> | void): void {
    this.calls.push({ name, run });
  }
}

class FakeSecrets implements OnboardingSecrets {
  readonly requiredCalls: string[] = [];

  constructor(private readonly values: Record<string, string | undefined> = {}) {}

  required(name: string): string {
    this.requiredCalls.push(name);
    const value = this.values[name];
    if (!value) throw new Error(`skip: missing required E2E secret: ${name}`);
    return value;
  }

  redact(text: string, extraValues: string[] = []): string {
    const values = [...Object.values(this.values), ...extraValues].filter(
      (value): value is string => Boolean(value),
    );
    return values.reduce((redacted, value) => redacted.split(value).join("[REDACTED]"), text);
  }
}

function ready(overrides: Partial<EnvironmentReady> = {}): EnvironmentReady {
  return {
    platform: "ubuntu-local",
    install: "repo-current",
    runtime: "docker-running",
    onboarding: "cloud-openclaw",
    cliPath: "nemoclaw",
    runtimeProvider: {
      id: "docker-running",
      expectation: "required",
      providerId: "docker",
      available: true,
      result: shellResult(0),
    },
    ...overrides,
  };
}

const HOST_MOUNT_ARGUMENT = /^\/.+\/e2e-host-mount-[^/]+:\/sandbox\/e2e-host-mount$/;

describe("onboarding phase fixture", () => {
  // Docker OpenClaw onboarding creates a host directory for its read-only mount under TMPDIR.
  let temporaryRoot = "";
  beforeEach(() => {
    temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-onboarding-tmp-"));
    vi.stubEnv("TMPDIR", temporaryRoot);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  });

  it("runs cloud OpenClaw onboarding with explicit non-interactive inputs", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(0, "onboarded\n"));
    const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
    const cleanup = new FakeCleanup();
    const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets, cleanup);

    const instance = await withProcessEnvironment(
      { [DCODE_BASE_IMAGE_ENV]: DCODE_BASE_IMAGE_REF },
      () => onboard.from(ready(), { sandboxName: "e2e-cloud-oc" }),
    );

    expect(instance).toMatchObject({
      onboarding: "cloud-openclaw",
      sandboxName: "e2e-cloud-oc",
      agent: "openclaw",
      provider: "nvidia",
      providerEnv: "cloud",
      gatewayUrl: "http://127.0.0.1:18789",
    });
    expect(secrets.requiredCalls).toEqual(["NVIDIA_INFERENCE_API_KEY"]);
    expect(runner.calls).toEqual([
      {
        command: "nemoclaw",
        args: ["onboard", "--non-interactive", "--yes", "--yes-i-accept-third-party-software"],
        options: {
          artifactName: "onboard-cloud-openclaw",
          env: expect.objectContaining({
            NEMOCLAW_AGENT: "openclaw",
            NEMOCLAW_PROVIDER: "cloud",
            NEMOCLAW_SANDBOX_NAME: "e2e-cloud-oc",
            NVIDIA_INFERENCE_API_KEY: "secret-token",
            PATH: expect.any(String),
          }),
          redactionValues: ["secret-token"],
          timeoutMs: 900_000,
        },
      },
    ]);
    expect(runner.calls[0]?.options?.env?.[DCODE_BASE_IMAGE_ENV]).toBeUndefined();
    expect(runner.calls[0]?.options?.env?.NEMOCLAW_INFERENCE_INPUTS).toBeUndefined();
    expect(instance).not.toHaveProperty("hostMount");
    expect(cleanup.calls.map(({ name }) => name)).toEqual([
      "destroy NemoClaw sandbox e2e-cloud-oc",
    ]);
  });

  it.each([
    ["cloud-openclaw", 0, "onboarded"],
    [
      "cloud-openclaw-policy-custom-missing-presets",
      1,
      "NEMOCLAW_POLICY_PRESETS is required when NEMOCLAW_POLICY_MODE=custom.",
    ],
  ] as const)(
    "passes text-only export inputs to %s onboarding",
    async (onboarding, exitCode, output) => {
      const runner = new FakeRunner();
      runner.enqueue(shellResult(exitCode, output));
      const onboard = new OnboardingPhaseFixture(
        new HostCliClient(runner),
        new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" }),
      );

      await onboard.from(ready({ onboarding }), {
        sandboxName: "e2e-export",
        textOnlyInference: true,
      });

      expect(runner.calls[0]?.options?.env?.NEMOCLAW_INFERENCE_INPUTS).toBe("text");
    },
  );

  it("adds a read-only host mount on Docker when the caller asks for one", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(0, "onboarded\n"));
    const cleanup = new FakeCleanup();
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(runner),
      new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" }),
      cleanup,
    );

    const instance = await onboard.from(ready(), { sandboxName: "e2e-cloud-oc", hostMount: true });

    expect(runner.calls[0]?.args).toEqual([
      "onboard",
      "--non-interactive",
      "--yes",
      "--yes-i-accept-third-party-software",
      "--host-mount",
      expect.stringMatching(HOST_MOUNT_ARGUMENT),
    ]);
    const mount = instance.hostMount!;
    expect(runner.calls[0]?.args.at(-1)).toBe(`${mount.source}:${mount.target}`);
    expect(mount.source.startsWith(temporaryRoot)).toBe(true);
    expect(fs.readFileSync(path.join(mount.source, "sentinel.txt"), "utf8")).toBe(
      `${mount.sentinel}\n`,
    );
    expect(mount.sentinel).toMatch(/^e2e-host-mount-[0-9a-f-]{36}$/);
    expect(cleanup.calls.map(({ name }) => name)).toEqual([
      `remove host mount directory ${mount.source}`,
      "destroy NemoClaw sandbox e2e-cloud-oc",
    ]);
    await cleanup.calls[0]?.run();
    expect(fs.existsSync(mount.source)).toBe(false);
  });

  it("onboards Podman OpenClaw without a host mount, which Podman refuses", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(0, "onboarded\n"));
    const cleanup = new FakeCleanup();
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(runner),
      new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" }),
      cleanup,
    );

    const instance = await onboard.from(
      ready({
        runtimeProvider: {
          id: "managed-runtime-running",
          expectation: "required",
          providerId: "podman",
          available: true,
          result: shellResult(0),
        },
      }),
      { sandboxName: "e2e-podman-oc", hostMount: true },
    );

    expect(runner.calls[0]?.args).toEqual([
      "onboard",
      "--non-interactive",
      "--yes",
      "--yes-i-accept-third-party-software",
    ]);
    expect(instance).not.toHaveProperty("hostMount");
    expect(cleanup.calls.map(({ name }) => name)).toEqual([
      "destroy NemoClaw sandbox e2e-podman-oc",
    ]);
  });

  it("passes a caller-selected final-handoff timeout to the public command (#9622)", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(0, "onboarded\n"));
    const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
    const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets);

    await onboard.from(ready(), {
      sandboxName: "e2e-final-handoff",
      timeoutMs: ONBOARD_FINAL_HANDOFF_COMMAND_TIMEOUT_MS,
    });

    expect(runner.calls[0]?.options?.timeoutMs).toBe(40 * 60_000);
  });

  it("runs the Personal cloud OpenClaw target without search-provider credentials", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(0, "onboarded\n"));
    const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
    const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets);

    await onboard.from(ready({ policyTier: "personal" }), {
      sandboxName: "e2e-personal-oc",
    });

    expect(runner.calls[0]?.options?.env).toEqual(
      expect.objectContaining({
        BRAVE_API_KEY: "",
        NEMOCLAW_POLICY_MODE: "suggested",
        NEMOCLAW_POLICY_PRESETS: "",
        NEMOCLAW_POLICY_TIER: "personal",
        NEMOCLAW_WEB_SEARCH_ENABLED: "0",
        NEMOCLAW_WEB_SEARCH_PROVIDER: "none",
        TAVILY_API_KEY: "",
      }),
    );
  });

  it("passes the immutable base reference only to Deep Agents Code onboarding", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(0, "onboarded\n"));
    const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
    const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets);

    const instance = await withProcessEnvironment(
      { [DCODE_BASE_IMAGE_ENV]: DCODE_BASE_IMAGE_REF },
      () =>
        onboard.from(ready({ onboarding: "cloud-langchain-deepagents-code" }), {
          sandboxName: "e2e-dcode-cloud",
        }),
    );

    expect(instance).toMatchObject({
      agent: "langchain-deepagents-code",
      sandboxName: "e2e-dcode-cloud",
    });
    expect(runner.calls[0]).toMatchObject({
      command: "nemoclaw",
      args: [
        "onboard",
        "--non-interactive",
        "--yes",
        "--yes-i-accept-third-party-software",
        "--observability",
      ],
      options: {
        artifactName: "onboard-cloud-langchain-deepagents-code",
        env: expect.objectContaining({
          NEMOCLAW_AGENT: "langchain-deepagents-code",
          [DCODE_BASE_IMAGE_ENV]: DCODE_BASE_IMAGE_REF,
          NVIDIA_INFERENCE_API_KEY: "secret-token",
        }),
        redactionValues: ["secret-token"],
        timeoutMs: 900_000,
      },
    });
  });

  it("keeps local-source Deep Agents Code onboarding free of a published base override", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(0, "onboarded\n"));
    const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
    const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets);

    const instance = await withProcessEnvironment(
      {
        E2E_WORKLOAD_SOURCE: "local-dockerfile",
        [DCODE_BASE_IMAGE_ENV]: undefined,
      },
      () =>
        onboard.from(ready({ onboarding: "cloud-langchain-deepagents-code" }), {
          sandboxName: "e2e-dcode-local",
        }),
    );

    expect(instance).toMatchObject({
      agent: "langchain-deepagents-code",
      sandboxName: "e2e-dcode-local",
    });
    expect(runner.calls[0]?.options?.env).toEqual(
      expect.objectContaining({ NEMOCLAW_AGENT: "langchain-deepagents-code" }),
    );
    expect(runner.calls[0]?.options?.env).not.toHaveProperty(DCODE_BASE_IMAGE_ENV);
  });

  it.each([
    ["published cohort", undefined, undefined],
    ["candidate catalog", '{"langchain-deepagents-code":{}}', undefined],
    ["explicit override", "", DCODE_BASE_IMAGE_REF],
  ])(
    "omits the Deep Agents base override for managed-image onboarding with %s (#11305)",
    async (_source, catalog, dcodeBaseImageReference) => {
      const runner = new FakeRunner();
      runner.enqueue(shellResult(0, "onboarded\n"));
      const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
      const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets);

      const instance = await withProcessEnvironment(
        {
          E2E_WORKLOAD_SOURCE: "managed-image",
          NEMOCLAW_E2E_MANAGED_IMAGE_CATALOG_JSON: catalog,
          [DCODE_BASE_IMAGE_ENV]: undefined,
        },
        () =>
          onboard.from(ready({ onboarding: "cloud-langchain-deepagents-code" }), {
            sandboxName: "e2e-dcode-candidate",
            dcodeBaseImageReference,
          }),
      );

      expect(instance).toMatchObject({
        agent: "langchain-deepagents-code",
        sandboxName: "e2e-dcode-candidate",
      });
      expect(runner.calls[0]?.options?.env).not.toHaveProperty(DCODE_BASE_IMAGE_ENV);
    },
  );

  it("uses the contract-selected Deep Agents Code base image reference instead of the ambient publication index", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(0, "onboarded\n"));
    const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
    const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets);

    await withProcessEnvironment({ [DCODE_BASE_IMAGE_ENV]: DCODE_BASE_IMAGE_INDEX_REF }, () =>
      onboard.from(ready({ onboarding: "cloud-langchain-deepagents-code" }), {
        dcodeBaseImageReference: DCODE_BASE_IMAGE_REF,
        sandboxName: "e2e-dcode-cloud",
      }),
    );

    expect(runner.calls[0]?.options?.env?.[DCODE_BASE_IMAGE_ENV]).toBe(DCODE_BASE_IMAGE_REF);
  });

  it("rejects an invalid explicit Deep Agents Code base image reference before onboarding side effects", async () => {
    const runner = new FakeRunner();
    const cleanup = new FakeCleanup();
    const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
    const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets, cleanup);

    await expect(
      onboard.from(ready({ onboarding: "cloud-langchain-deepagents-code" }), {
        dcodeBaseImageReference: `${DCODE_BASE_IMAGE}:latest`,
        sandboxName: "e2e-dcode-cloud",
      }),
    ).rejects.toThrow(/requires .* to be the immutable official/);
    expect(secrets.requiredCalls).toEqual([]);
    expect(cleanup.calls).toEqual([]);
    expect(runner.calls).toEqual([]);
  });

  it.each([
    ["a missing reference", undefined],
    ["an empty reference", "   "],
    ["a mutable tag", `${DCODE_BASE_IMAGE}:latest`],
    ["a different repository", `ghcr.io/example/base@sha256:${"b".repeat(64)}`],
    ["a noncanonical digest", `${DCODE_BASE_IMAGE}@sha256:${"C".repeat(64)}`],
  ])("rejects %s before Deep Agents Code onboarding side effects", async (_label, reference) => {
    await withProcessEnvironment({ [DCODE_BASE_IMAGE_ENV]: reference }, async () => {
      const runner = new FakeRunner();
      const cleanup = new FakeCleanup();
      const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
      const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets, cleanup);

      await expect(
        onboard.from(ready({ onboarding: "cloud-langchain-deepagents-code" }), {
          sandboxName: "e2e-dcode-cloud",
        }),
      ).rejects.toThrow(/requires .* to be the immutable official/);
      expect(secrets.requiredCalls).toEqual([]);
      expect(cleanup.calls).toEqual([]);
      expect(runner.calls).toEqual([]);
    });
  });

  it("fails cloud OpenClaw onboarding on non-zero exit", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(42, "provider rejected credential"));
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(runner),
      new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret" }),
    );

    await expect(onboard.from(ready())).rejects.toThrow(
      /cloud-openclaw onboarding failed: provider rejected/,
    );
  });

  it("keeps sandbox cleanup registered when cloud OpenClaw onboarding fails", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(42, "provider rejected credential"));
    const cleanup = new FakeCleanup();
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(runner),
      new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret" }),
      cleanup,
    );

    await expect(onboard.from(ready(), { sandboxName: "e2e-partial-onboard" })).rejects.toThrow(
      /cloud-openclaw onboarding failed: provider rejected/,
    );

    expect(cleanup.calls).toHaveLength(1);
    expect(cleanup.calls[0]?.name).toBe("destroy NemoClaw sandbox e2e-partial-onboard");
    runner.enqueue(shellResult(1, "Error: sandbox e2e-partial-onboard not found"));
    await cleanup.calls[0]?.run();
    expect(runner.calls[1]).toMatchObject({
      command: "nemoclaw",
      args: ["e2e-partial-onboard", "destroy", "--yes"],
      options: {
        artifactName: "cleanup-destroy-e2e-partial-onboard",
        timeoutMs: 900_000,
      },
    });
  });

  it("requires NVIDIA API key before spawning cloud OpenClaw onboarding", async () => {
    const runner = new FakeRunner();
    const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), new FakeSecrets());

    await expect(onboard.from(ready())).rejects.toThrow(
      /missing required E2E secret: NVIDIA_INFERENCE_API_KEY/,
    );
    expect(runner.calls).toEqual([]);
  });

  it("requires Docker for cloud OpenClaw onboarding", async () => {
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(new FakeRunner()),
      new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret" }),
    );

    await expect(
      onboard.from(
        ready({
          runtimeProvider: {
            id: "docker-running",
            expectation: "required",
            providerId: "docker",
            available: false,
          },
        }),
      ),
    ).rejects.toThrow(/requires an available managed runtime provider/);
  });

  it("rejects invalid sandbox names before cloud OpenClaw side effects", async () => {
    const runner = new FakeRunner();
    const cleanup = new FakeCleanup();
    const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret" });
    const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets, cleanup);

    await expect(onboard.from(ready(), { sandboxName: "bad name" })).rejects.toThrow(
      /sandbox name is invalid for fixture client/,
    );

    expect(secrets.requiredCalls).toEqual([]);
    expect(runner.calls).toEqual([]);
    expect(cleanup.calls).toEqual([]);
  });

  it("registers sandbox cleanup after successful cloud OpenClaw onboarding", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(0, "onboarded\n"));
    const cleanup = new FakeCleanup();
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(runner),
      new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" }),
      cleanup,
    );

    await onboard.from(ready(), { sandboxName: "e2e-cleanup" });

    expect(cleanup.calls).toHaveLength(1);
    expect(cleanup.calls[0]?.name).toBe("destroy NemoClaw sandbox e2e-cleanup");
    runner.enqueue(shellResult(0, "destroyed\n"));
    await cleanup.calls[0]?.run();
    expect(runner.calls[1]).toMatchObject({
      command: "nemoclaw",
      args: ["e2e-cleanup", "destroy", "--yes"],
      options: {
        artifactName: "cleanup-destroy-e2e-cleanup",
        timeoutMs: 900_000,
      },
    });
    expect(runner.calls[1]?.options?.env).toMatchObject({
      PATH: expect.any(String),
    });
  });

  it("runs the no-Docker negative path with a failing Docker shim", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(7, "Cannot connect to the Docker daemon"));
    const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
    const cleanup = new FakeCleanup();
    const onboard = new OnboardingPhaseFixture(new HostCliClient(runner), secrets, cleanup);

    const instance = await onboard.from(
      ready({
        runtime: "docker-missing",
        onboarding: "cloud-openclaw-no-docker",
        runtimeProvider: {
          id: "docker-missing",
          expectation: "missing",
          providerId: "docker",
          available: true,
        },
      }),
      { sandboxName: "e2e-no-docker" },
    );

    expect(instance).toMatchObject({
      onboarding: "cloud-openclaw-no-docker",
      sandboxName: "e2e-no-docker",
      expectedFailure: {
        phase: "preflight",
        errorClass: "docker-missing",
      },
    });
    expect(runner.calls[0]).toMatchObject({
      command: "nemoclaw",
      args: ["onboard", "--non-interactive", "--yes", "--yes-i-accept-third-party-software"],
      options: {
        artifactName: "onboard-cloud-openclaw-no-docker",
        timeoutMs: 900_000,
      },
    });
    expect(runner.calls[0]?.options?.redactionValues).toEqual(["secret-token"]);
    expect(runner.calls[0]?.options?.env).toMatchObject({
      NEMOCLAW_AGENT: "openclaw",
      NEMOCLAW_PROVIDER: "cloud",
      NEMOCLAW_SANDBOX_NAME: "e2e-no-docker",
      NVIDIA_INFERENCE_API_KEY: "secret-token",
    });
    expect(runner.calls[0]?.options?.env?.PATH).toContain("e2e-no-docker-");
    expect(secrets.requiredCalls).toEqual(["NVIDIA_INFERENCE_API_KEY"]);
    expect(cleanup.calls).toHaveLength(1);
    expect(cleanup.calls[0]?.name).toBe("destroy NemoClaw sandbox e2e-no-docker");
  });

  it("runs the missing custom policy presets negative path", async () => {
    const runner = new FakeRunner();
    runner.enqueue(
      shellResult(1, "NEMOCLAW_POLICY_PRESETS is required when NEMOCLAW_POLICY_MODE=custom."),
    );
    const secrets = new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" });
    const cleanup = new FakeCleanup();
    const probe = vi.fn();
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(runner),
      secrets,
      cleanup,
      undefined,
      {
        sandbox: { openshell: probe, exec: probe },
        runtime: { resolveSandboxResourceHandle: probe, command: probe },
      },
    );

    const instance = await onboard.from(
      ready({ onboarding: "cloud-openclaw-policy-custom-missing-presets" }),
      { sandboxName: "e2e-policy-missing" },
    );

    expect(instance).toMatchObject({
      onboarding: "cloud-openclaw-policy-custom-missing-presets",
      sandboxName: "e2e-policy-missing",
      expectedFailure: {
        phase: "onboarding",
        errorClass: "policy-presets-required",
      },
    });
    expect(runner.calls[0]).toMatchObject({
      command: "nemoclaw",
      args: ["onboard", "--non-interactive", "--yes", "--yes-i-accept-third-party-software"],
      options: {
        artifactName: "onboard-cloud-openclaw-policy-custom-missing-presets",
        env: expect.objectContaining({
          NEMOCLAW_POLICY_MODE: "custom",
          NEMOCLAW_POLICY_PRESETS: "",
          NEMOCLAW_SANDBOX_NAME: "e2e-policy-missing",
          NVIDIA_INFERENCE_API_KEY: "secret-token",
        }),
        redactionValues: ["secret-token"],
        timeoutMs: 900_000,
      },
    });
    expect(cleanup.calls).toHaveLength(1);
    expect(cleanup.calls[0]?.name).toBe("destroy NemoClaw sandbox e2e-policy-missing");
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    ["sandbox not Ready", /failed without the policy preset signature/],
    [
      "NEMOCLAW_POLICY_PRESETS is required when NEMOCLAW_POLICY_MODE=custom.\nTypeError: unexpected",
      /failed with a JavaScript stack trace/,
    ],
  ] as const)(
    "captures bounded diagnostics without replacing the failure: %s",
    async (output, error) => {
      const runner = new FakeRunner();
      runner.enqueue(shellResult(1, output));
      const probe = vi.fn().mockRejectedValue(new Error("diagnostic unavailable"));
      const resolveSandboxResourceHandle = vi.fn().mockResolvedValue("a".repeat(64));
      const onboard = new OnboardingPhaseFixture(
        new HostCliClient(runner),
        new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: 'secret"token' }),
        undefined,
        undefined,
        {
          sandbox: { openshell: probe, exec: probe },
          runtime: { resolveSandboxResourceHandle, command: probe },
        },
      );

      await expect(
        onboard.from(ready({ onboarding: "cloud-openclaw-policy-custom-missing-presets" }), {
          sandboxName: "e2e-policy-missing",
        }),
      ).rejects.toThrow(error);
      const { NPM_CONFIG_PREFIX, ...onboardEnv } = runner.calls[0]!.options!.env!;
      expect(NPM_CONFIG_PREFIX).toBe(path.join(onboardEnv.HOME!, ".npm-global"));
      expect(resolveSandboxResourceHandle).toHaveBeenCalledWith(
        "e2e-policy-missing",
        expect.objectContaining({
          env: onboardEnv,
          redactionValues: ['secret"token', 'secret\\"token'],
          timeoutMs: 15_000,
          killGraceMs: 1_000,
          captureLimitBytes: 1024 * 1024,
        }),
      );
      expect(probe).toHaveBeenCalledTimes(7);
      expect(runner.calls).toHaveLength(1);
    },
  );

  it("publishes redacted legacy preflight evidence for the no-Docker negative path", async () => {
    const previousContextDir = process.env.E2E_CONTEXT_DIR;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-typed-no-docker-"));
    process.env.E2E_CONTEXT_DIR = tmp;
    try {
      const runner = new FakeRunner();
      runner.enqueue(shellResult(7, "Docker is required before onboarding with secret-token"));
      const onboard = new OnboardingPhaseFixture(
        new HostCliClient(runner),
        new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" }),
      );

      await onboard.from(
        ready({
          runtime: "docker-missing",
          onboarding: "cloud-openclaw-no-docker",
          runtimeProvider: {
            id: "docker-missing",
            expectation: "missing",
            providerId: "docker",
            available: true,
          },
        }),
        { sandboxName: "e2e-no-docker" },
      );

      const logBody = fs.readFileSync(path.join(tmp, "negative-preflight.log"), "utf8");
      expect(logBody).toContain("Docker is required before onboarding");
      expect(logBody).toContain("[REDACTED]");
      expect(logBody).not.toContain("secret-token");
    } finally {
      if (previousContextDir === undefined) {
        delete process.env.E2E_CONTEXT_DIR;
      } else {
        process.env.E2E_CONTEXT_DIR = previousContextDir;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("accepts current Docker-unreachable wording for the no-Docker negative path", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(7, "Docker is not reachable. Please fix Docker and try again."));
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(runner),
      new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret" }),
    );

    const instance = await onboard.from(
      ready({
        runtime: "docker-missing",
        onboarding: "cloud-openclaw-no-docker",
        runtimeProvider: {
          id: "docker-missing",
          expectation: "missing",
          providerId: "docker",
          available: false,
        },
      }),
      { sandboxName: "e2e-no-docker" },
    );

    expect(instance.expectedFailure).toEqual({
      phase: "preflight",
      errorClass: "docker-missing",
    });
  });

  it("requires the docker-missing runtime expectation for the no-Docker negative path", async () => {
    const runner = new FakeRunner();
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(runner),
      new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret" }),
    );

    await expect(onboard.from(ready({ onboarding: "cloud-openclaw-no-docker" }))).rejects.toThrow(
      /requires the docker-missing runtime expectation/,
    );
    expect(runner.calls).toEqual([]);
  });

  it("does not add an empty PATH segment when the no-Docker base env has no PATH", async () => {
    const previousHome = process.env.HOME;
    const previousPath = process.env.PATH;
    delete process.env.HOME;
    delete process.env.PATH;
    try {
      const runner = new FakeRunner();
      runner.enqueue(shellResult(7, "Docker is required before onboarding"));
      const onboard = new OnboardingPhaseFixture(
        new HostCliClient(runner),
        new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" }),
      );

      await onboard.from(
        ready({
          runtime: "docker-missing",
          onboarding: "cloud-openclaw-no-docker",
          runtimeProvider: {
            id: "docker-missing",
            expectation: "missing",
            providerId: "docker",
            available: false,
          },
        }),
        { sandboxName: "e2e-no-docker" },
      );

      const pathValue = runner.calls[0]?.options?.env?.PATH;
      expect(pathValue).toContain("e2e-no-docker-");
      expect(pathValue?.split(":")).not.toContain("");
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
    }
  });

  it("fails the no-Docker path when onboarding unexpectedly succeeds", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(0, "onboarded\n"));
    const cleanup = new FakeCleanup();
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(runner),
      new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret" }),
      cleanup,
    );

    await expect(
      onboard.from(
        ready({
          runtime: "docker-missing",
          onboarding: "cloud-openclaw-no-docker",
          runtimeProvider: {
            id: "docker-missing",
            expectation: "missing",
            providerId: "docker",
            available: false,
          },
        }),
        { sandboxName: "e2e-no-docker-ok" },
      ),
    ).rejects.toThrow(/unexpectedly succeeded/);

    expect(cleanup.calls).toHaveLength(1);
    expect(cleanup.calls[0]?.name).toBe("destroy NemoClaw sandbox e2e-no-docker-ok");
    runner.enqueue(shellResult(0, "destroyed\n"));
    await cleanup.calls[0]?.run();
    expect(runner.calls[1]).toMatchObject({
      command: "nemoclaw",
      args: ["e2e-no-docker-ok", "destroy", "--yes"],
      options: {
        artifactName: "cleanup-destroy-e2e-no-docker-ok",
        timeoutMs: 900_000,
      },
    });
  });

  it("rejects unrelated no-Docker onboarding failures", async () => {
    const runner = new FakeRunner();
    runner.enqueue(shellResult(9, "provider rejected credential"));
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(runner),
      new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret" }),
    );

    await expect(
      onboard.from(
        ready({
          runtime: "docker-missing",
          onboarding: "cloud-openclaw-no-docker",
          runtimeProvider: {
            id: "docker-missing",
            expectation: "missing",
            providerId: "docker",
            available: false,
          },
        }),
        { sandboxName: "e2e-no-docker" },
      ),
    ).rejects.toThrow(/without Docker-missing preflight signature/);
  });

  it("rejects unsupported onboarding profiles", async () => {
    const onboard = new OnboardingPhaseFixture(
      new HostCliClient(new FakeRunner()),
      new FakeSecrets(),
    );

    await expect(onboard.from(ready({ onboarding: "cloud-hermes" }))).rejects.toThrow(
      /Unsupported onboarding profile 'cloud-hermes'/,
    );
  });

  it("writes an onboarding phase result artifact on success", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-onboarding-artifacts-"));
    try {
      const runner = new FakeRunner();
      runner.enqueue(shellResult(0, "onboarded\n"));
      const onboard = new OnboardingPhaseFixture(
        new HostCliClient(runner),
        new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret-token" }),
        undefined,
        new ArtifactSink(tmp),
      );

      await onboard.from(ready(), { sandboxName: "e2e-artifact-ok" });

      expect(readJson(path.join(tmp, "onboarding.result.json"))).toMatchObject({
        phase: "onboarding",
        status: "passed",
        onboarding: "cloud-openclaw",
        sandboxName: "e2e-artifact-ok",
        agent: "openclaw",
        provider: "nvidia",
        providerEnv: "cloud",
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes an onboarding phase result artifact on failure", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-onboarding-artifacts-"));
    try {
      const onboard = new OnboardingPhaseFixture(
        new HostCliClient(new FakeRunner()),
        new FakeSecrets({ NVIDIA_INFERENCE_API_KEY: "secret" }),
        undefined,
        new ArtifactSink(tmp),
      );

      await expect(
        onboard.from(
          ready({
            runtimeProvider: {
              id: "docker-running",
              expectation: "required",
              providerId: "docker",
              available: false,
            },
          }),
        ),
      ).rejects.toThrow(/requires an available managed runtime provider/);

      expect(readJson(path.join(tmp, "onboarding.result.json"))).toMatchObject({
        phase: "onboarding",
        status: "failed",
        onboarding: "cloud-openclaw",
        error: "cloud-openclaw onboarding requires an available managed runtime provider.",
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exposes the onboarding phase on the E2E target context", () => {
    expectTypeOf<E2ETargetFixtures["onboard"]>().toEqualTypeOf<OnboardingPhaseFixture>();
  });
});
