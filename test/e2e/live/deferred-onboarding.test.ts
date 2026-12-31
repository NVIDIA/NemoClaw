// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { loadAgent } from "../../../src/lib/agent/defs.ts";
import { resolveAgentDefaultCloudModel } from "../../../src/lib/inference/config.ts";
import { getSandbox } from "../../../src/lib/state/registry.ts";
import { loadSession } from "../../../src/lib/state/onboard-session.ts";
import { execTimeout, testTimeout } from "../../helpers/timeouts.ts";
import { buildAvailabilityProbeEnv } from "../fixtures/availability-env.ts";
import {
  cleanupAcquiredResource,
  cleanupWhenOpenShellAvailable,
} from "../fixtures/cleanup-resources.ts";
import { resultText } from "../fixtures/clients/command.ts";
import { validateSandboxName } from "../fixtures/clients/sandbox.ts";
import { expect, test } from "../fixtures/e2e-test.ts";
import { assertStockManagedImageReceipt } from "../fixtures/managed-image-receipt.ts";
import { cleanupOwnedSandboxAfterOnboard } from "../fixtures/owned-sandbox-cleanup.ts";
import { REPO_ROOT } from "../fixtures/paths.ts";
import { captureSandboxFailureDiagnostics } from "../fixtures/sandbox-failure-diagnostics.ts";

const SANDBOX_NAME = process.env.NEMOCLAW_SANDBOX_NAME ?? "e2e-deferred";
validateSandboxName(SANDBOX_NAME);
const PHASES = [
  "verify the fresh runner",
  "install without inference credentials",
  "complete the deferred installation",
] as const;

test(
  "deferred-onboarding: the installed agent onboards after credentials arrive",
  { timeout: testTimeout(45 * 60_000), meta: { e2ePhases: PHASES } },
  async ({ artifacts, cleanup, host, lifecycle, runtimeProvider, sandbox, secrets, progress }) => {
    const agent = process.env.NEMOCLAW_AGENT as "hermes" | "langchain-deepagents-code";
    expect(["hermes", "langchain-deepagents-code"]).toContain(agent);
    const isDcode = agent === "langchain-deepagents-code";
    const credential = secrets.required(isDcode ? "NVIDIA_INFERENCE_API_KEY" : "NVIDIA_API_KEY");
    const credentialEnv = isDcode ? "OPENROUTER_API_KEY" : "NVIDIA_INFERENCE_API_KEY";
    const cli = agent === "hermes" ? "nemohermes" : "nemo-deepagents";
    const redactionValues = secrets.redactionValues();
    const env: NodeJS.ProcessEnv = {
      ...buildAvailabilityProbeEnv(),
      NEMOCLAW_AGENT: agent,
      NEMOCLAW_PROVIDER: "build",
      // This case leaves the model selection to onboarding, regardless of the invoking shell.
      NEMOCLAW_MODEL: undefined,
      NEMOCLAW_COMPAT_MODEL: undefined,
      NEMOCLAW_ENDPOINT_URL: undefined,
      NEMOCLAW_SANDBOX_NAME: SANDBOX_NAME,
      NEMOCLAW_NON_INTERACTIVE: "1",
      NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
    };
    const commandOptions = { env, redactionValues, timeoutMs: 60_000 };
    await artifacts.target.declare({
      id: "deferred-onboarding",
      boundary:
        "public installer without credentials, followed by the installed agent onboarding command",
      agent,
      sandboxName: SANDBOX_NAME,
    });

    progress.phase("verify the fresh runner");
    await runtimeProvider.requireAvailable({
      artifactName: "deferred-runtime-prerequisite",
      scenarioLabel: "deferred onboarding",
    });
    expect(getSandbox(SANDBOX_NAME)).toBeNull();
    const before = await sandbox.openshell(["gateway", "list", "-o", "json"], {
      ...commandOptions,
      artifactName: "deferred-gateways-before",
    });
    expect(before.exitCode, resultText(before)).toBe(0);
    expect(JSON.parse(before.stdout)).toEqual([]);

    lifecycle.trackInstallerGatewayUserService();
    cleanup.trackDisposable("remove deferred onboarding gateway", () =>
      cleanupWhenOpenShellAvailable(host, commandOptions, () =>
        host.cleanupGatewayRegistration("nemoclaw", commandOptions),
      ),
    );
    cleanup.trackDisposable(`delete OpenShell sandbox ${SANDBOX_NAME}`, () =>
      cleanupWhenOpenShellAvailable(host, commandOptions, () =>
        cleanupOwnedSandboxAfterOnboard(sandbox, runtimeProvider, SANDBOX_NAME, commandOptions),
      ),
    );
    cleanup.trackDisposable(`destroy deferred sandbox ${SANDBOX_NAME}`, () =>
      cleanupAcquiredResource(getSandbox(SANDBOX_NAME) !== null, async () => {
        let destroyed = false;
        try {
          await host.cleanupSandbox(SANDBOX_NAME, { ...commandOptions, timeoutMs: 120_000 });
          destroyed = true;
        } finally {
          const captureRootMetadata =
            !destroyed && agent === "langchain-deepagents-code" && runtimeProvider.id === "podman";
          const metadata = [
            "id",
            "for path in /sandbox /sandbox/.openclaw /sandbox/.openclaw/workspace /sandbox/.openclaw/workspace/POLICY.md; do",
            '  stat -c "%n uid=%u gid=%g mode=%a dev=%d inode=%i type=%F" "$path" || true',
            "done",
          ].join("\n");
          await (captureRootMetadata
            ? runtimeProvider
                .execSandboxAsRoot(SANDBOX_NAME, ["sh", "-c", metadata], {
                  artifactName: "deferred-dcode-podman-cleanup-root-metadata",
                  redactionValues,
                  sanitizeEnvironment: true,
                  captureLimitBytes: 4096,
                  timeoutMs: 10_000,
                })
                .catch(() => undefined)
            : undefined);
        }
      }),
    );

    progress.phase("install without inference credentials");
    const installed = await host.command(
      "env",
      [
        "-u",
        "NVIDIA_INFERENCE_API_KEY",
        "-u",
        "NVIDIA_API_KEY",
        "-u",
        "NEMOCLAW_PROVIDER_KEY",
        "-u",
        "OPENROUTER_API_KEY",
        "-u",
        "COMPATIBLE_API_KEY",
        "bash",
        "install.sh",
        "--non-interactive",
        "--defer-onboarding",
      ],
      {
        ...commandOptions,
        artifactName: "deferred-public-install",
        cwd: REPO_ROOT,
        timeoutMs: execTimeout(30 * 60_000),
      },
    );
    expect(installed.exitCode, resultText(installed)).toBe(0);
    expect(getSandbox(SANDBOX_NAME)).toBeNull();
    expect(loadSession()?.status).not.toBe("complete");
    const deferred = await sandbox.openshell(["gateway", "list", "-o", "json"], {
      ...commandOptions,
      artifactName: "deferred-gateways-after-install",
    });
    expect(deferred.exitCode, resultText(deferred)).toBe(0);
    expect(JSON.parse(deferred.stdout)).toEqual([]);

    progress.phase("complete the deferred installation");
    const onboardEnv = {
      ...env,
      NEMOCLAW_PROVIDER: isDcode ? "openrouter" : "build",
      [credentialEnv]: credential,
    };
    const onboarded = await host.command(cli, ["onboard", "--non-interactive", "--yes"], {
      ...commandOptions,
      env: onboardEnv,
      artifactName: "deferred-public-onboard",
      timeoutMs: execTimeout(30 * 60_000),
    });
    await captureSandboxFailureDiagnostics(host, onboarded, {
      sandboxName: SANDBOX_NAME,
      artifactPrefix: "deferred-onboard-failure",
      redactionValues,
      captureGatewayLog: true,
    });
    expect(onboarded.exitCode, resultText(onboarded)).toBe(0);
    const entry = getSandbox(SANDBOX_NAME);
    const expectedAgentState = {
      hermes: {
        agent: "hermes",
        model: resolveAgentDefaultCloudModel(loadAgent(agent)),
      },
      "langchain-deepagents-code": {
        agent: "langchain-deepagents-code",
        provider: "openrouter-api",
        model: resolveAgentDefaultCloudModel(loadAgent(agent)),
        credentialEnv: "OPENROUTER_API_KEY",
        endpointUrl: "https://openrouter.ai/api/v1",
      },
    };
    expect(entry).toMatchObject(expectedAgentState[agent]);
    expect(loadSession()).toMatchObject({ status: "complete", sandboxName: SANDBOX_NAME });
    assertStockManagedImageReceipt({
      environment: onboardEnv,
      expectedAgent: agent,
      sandboxName: SANDBOX_NAME,
    });
  },
);
