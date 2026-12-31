// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  buildNetworkPolicyRequest,
  isNetworkPolicyDenial,
} from "../support/network-policy-probe.ts";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { SandboxEntry } from "../../../src/lib/state/registry/types.ts";
import { normalizeNativeLocalProviderAttachment } from "../../../src/lib/inference/native-local/contract.ts";
import { recordedNativeProviderAttachment } from "../../../src/lib/inference/native-provider/recorded-selection.ts";
import { buildSandboxInferenceChatCommand } from "../fixtures/inference-adapter.ts";
import { HERMES_E2E_TEST_TIMEOUT_MS } from "../../../tools/e2e/hermes-timeout-contract.mts";
import { execTimeout, testTimeout } from "../../helpers/timeouts.ts";
import { buildAvailabilityProbeEnv } from "../fixtures/availability-env.ts";
import { assertStockManagedImageReceipt } from "../fixtures/managed-image-receipt.ts";
import { cleanupWhenOpenShellAvailable } from "../fixtures/cleanup-resources.ts";
import { resultText, shellQuote } from "../fixtures/clients/command.ts";
import { trustedSandboxShellScript, validateSandboxName } from "../fixtures/clients/sandbox.ts";
import { expect, test } from "../fixtures/e2e-test.ts";
import {
  applyFixtureProviderPolicyEndpoint,
  createExtraGatewayProvider,
} from "../fixtures/gateway-providers.ts";
import { scopeGatewayOpenshellArgs } from "../../../src/lib/adapters/openshell/gateway-scope.ts";
import { parseOpenShellPolicy } from "../../../src/lib/adapters/openshell/policy-boundary.ts";
import {
  isSwitchyardCallbackPolicyDenial,
  startSwitchyardBoundaryUpstream,
  switchyardBoundaryProbe,
  SWITCHYARD_BOUNDARY_ANSWER,
  SWITCHYARD_BOUNDARY_CREDENTIAL_ENV,
  SWITCHYARD_PEER_CREDENTIAL_ENV,
  SWITCHYARD_BODY_CANARY,
} from "../fixtures/hermes-switchyard-boundary.ts";
import { hostedCredentialScanCommand } from "./inference-routing-credential-scan.ts";
import {
  HERMES_ACP_LIFECYCLE_BUDGET_MS,
  type HermesAcpLiveScenario,
  hermesAcpGatewayStoppedPreconditionPassed,
  runHermesAcpLiveScenario,
} from "../fixtures/hermes-acp-live.ts";
import {
  assertHermesHasNoRoutingSidecars,
  captureHermesRoutingTopology,
} from "../fixtures/hermes-routing-topology.ts";
import { REPO_ROOT } from "../fixtures/paths.ts";
import {
  assertSecurityPosture,
  securityPostureEnabled,
  securityPostureModeEnv,
} from "../fixtures/security-posture.ts";
import { assertHermesConfigExport } from "./config-export/config-export-hermes.ts";
import { assertAuthoredPolicyExport } from "./config-export/config-export-sandbox-policy.ts";
import { assertHermesToolingAndConfigExport } from "../fixtures/hermes-tooling-config-export-live.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";
import { assertHermesCliAdapterLiveContract } from "./hermes-cli-adapter-live.ts";
import { HERMES_E2E_PHASES } from "./hermes-e2e-phases.ts";
import { assertHermesSkillLifecycle } from "./hermes-skill-lifecycle.ts";
import { expectPackageDatabaseReadOnly } from "./package-database-read-only.ts";

const SANDBOX_NAME = process.env.NEMOCLAW_SANDBOX_NAME ?? "e2e-hermes";
validateSandboxName(SANDBOX_NAME);
const HERMES_API_PORT = process.env.NEMOCLAW_HERMES_API_PORT ?? "8642";
const HERMES_HEALTH_URL = `http://localhost:${HERMES_API_PORT}/health`;
const HERMES_HOST_HEALTH_URL = `http://127.0.0.1:${HERMES_API_PORT}/health`;
const HERMES_DASHBOARD_PORT = process.env.NEMOCLAW_DASHBOARD_PORT ?? "18789";
const SESSION_FILE = path.join(os.homedir(), ".nemoclaw", "onboard-session.json");
const REGISTRY_FILE = path.join(os.homedir(), ".nemoclaw", "sandboxes.json");
const ONBOARD_VALIDATION_TIMEOUT_SECONDS =
  process.env.NEMOCLAW_ONBOARD_VALIDATION_TIMEOUT_SECONDS ?? "60";

interface OpenAiChoiceLike {
  message?: {
    content?: unknown;
    reasoning_content?: unknown;
  };
  text?: unknown;
  finish_reason?: unknown;
}

interface OpenAiChatLike {
  choices?: OpenAiChoiceLike[];
}

function truthyEnv(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");
}

function hermesDashboardE2eEnabled(): boolean {
  return (
    truthyEnv(process.env.NEMOCLAW_E2E_HERMES_DASHBOARD) ||
    truthyEnv(process.env.NEMOCLAW_HERMES_DASHBOARD)
  );
}

function commandEnv(inferenceEnv: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...buildAvailabilityProbeEnv(),
    ...inferenceEnv,
    PATH: `${os.homedir()}/.local/bin:${os.homedir()}/.npm-global/bin:${process.env.PATH ?? ""}`,
    NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
    NEMOCLAW_AGENT: "hermes",
    NEMOCLAW_NON_INTERACTIVE: "1",
    NEMOCLAW_RECREATE_SANDBOX: "1",
    NEMOCLAW_ONBOARD_VALIDATION_TIMEOUT_SECONDS: ONBOARD_VALIDATION_TIMEOUT_SECONDS,
    NEMOCLAW_SANDBOX_NAME: SANDBOX_NAME,
    ...securityPostureModeEnv(),
  };
  if (hermesDashboardE2eEnabled()) env.NEMOCLAW_HERMES_DASHBOARD = "1";
  for (const key of [
    "NEMOCLAW_HERMES_API_PORT",
    "NEMOCLAW_HERMES_DASHBOARD_PORT",
    "NEMOCLAW_E2E_HERMES_DASHBOARD",
    "NEMOCLAW_HERMES_DASHBOARD_TUI",
    "NEMOCLAW_DASHBOARD_PORT",
    "NEMOCLAW_HERMES_DASHBOARD_INTERNAL_PORT",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function chatPayload(model: string, prompt: string, maxTokens = 256): string {
  return JSON.stringify({
    model,
    messages: [{ role: "user", content: prompt }],
    max_tokens: maxTokens,
  });
}

function chatContent(response: unknown): string {
  if (!response || typeof response !== "object") return "";
  const choices = (response as OpenAiChatLike).choices;
  if (!Array.isArray(choices)) return "";
  for (const choice of choices) {
    const message = choice?.message;
    if (message) {
      if (typeof message.content === "string" && message.content.trim()) {
        return message.content.trim();
      }
      if (typeof message.reasoning_content === "string" && message.reasoning_content.trim()) {
        return message.reasoning_content.trim();
      }
    }
    if (typeof choice?.text === "string" && choice.text.trim()) return choice.text.trim();
  }
  return "";
}

function firstChoice(response: unknown): OpenAiChoiceLike | undefined {
  if (!response || typeof response !== "object") return undefined;
  const choices = (response as OpenAiChatLike).choices;
  if (!Array.isArray(choices)) return undefined;
  return choices.find((choice) => choice && typeof choice === "object");
}

/** Report whether a completed response spent its full budget on reasoning. */
function exhaustedReasoningBudget(response: unknown): boolean {
  const content = chatContent(response);
  if (/PONG/i.test(content)) return false;
  const choice = firstChoice(response);
  const message = choice?.message;
  return (
    choice?.finish_reason === "length" &&
    typeof message?.reasoning_content === "string" &&
    message.reasoning_content.trim().length > 0
  );
}

function expectPong(label: string, response: unknown): void {
  const content = chatContent(response);
  expect(
    content,
    `${label} expected PONG; response=${JSON.stringify(response).slice(0, 500)}`,
  ).toMatch(/PONG/i);
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function registryEntry(name: string): Record<string, unknown> | undefined {
  const registry = fs.existsSync(REGISTRY_FILE) ? readJsonFile(REGISTRY_FILE) : null;
  const sandboxes =
    registry && typeof registry === "object"
      ? (registry as { sandboxes?: unknown }).sandboxes
      : null;
  const entry =
    sandboxes && typeof sandboxes === "object"
      ? (sandboxes as Record<string, unknown>)[name]
      : null;
  return entry && typeof entry === "object" ? (entry as Record<string, unknown>) : undefined;
}

function httpStatusOk(status: string): boolean {
  return /^[23][0-9][0-9]$/.test(status.trim());
}

function parseGatewayProcess(output: string): { owner: string; pid: string; ppid: string } {
  const [owner = "", pid = "", ppid = ""] = output.trim().split(/\s+/);
  expect(pid, `expected gateway process pid, got ${JSON.stringify(output)}`).toMatch(/^[0-9]+$/);
  return { owner, pid, ppid };
}

async function preCleanBestEffort(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch {
    // Pre-cleanup is best-effort because the pre-install path may not have
    // nemoclaw/openshell available yet.
  }
}

async function captureDiagnosticsBestEffort(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch {
    // Failure diagnostics must not mask the install failure.
  }
}

// source-shape-contract: security -- Live registry absence proves explicit destroy removes the sandbox record without trusting CLI output
test(
  "hermes-e2e: install.sh onboards Hermes and proves health plus live inference",
  {
    timeout: testTimeout(HERMES_E2E_TEST_TIMEOUT_MS),
    meta: { e2ePhases: HERMES_E2E_PHASES },
  },
  async ({
    artifacts,
    cleanup,
    host,
    inference,
    lifecycle,
    progress,
    runtimeProvider,
    sandbox,
  }) => {
    await artifacts.target.declare({
      id: "hermes-e2e",
      boundary: `install.sh --non-interactive --fresh + Hermes sandbox runtime + ${inference.mode} inference adapter`,
      sandboxName: SANDBOX_NAME,
      dashboardEnabled: hermesDashboardE2eEnabled(),
      inferenceMode: inference.mode,
      securityPostureEnabled: securityPostureEnabled(),
    });

    const env = commandEnv(inference.env());
    const redactionValues = inference.redactionValues();
    const expectDashboardReachable = async (artifactName: string): Promise<void> => {
      if (!hermesDashboardE2eEnabled()) return;
      const dashboard = await host.command(
        "curl",
        [
          "-sS",
          "-L",
          "--max-time",
          "10",
          "-o",
          "/dev/null",
          "-w",
          "%{http_code}",
          `http://127.0.0.1:${HERMES_DASHBOARD_PORT}/`,
        ],
        {
          artifactName,
          env: commandEnv(),
          timeoutMs: 30_000,
        },
      );
      expect(dashboard.exitCode, resultText(dashboard)).toBe(0);
      expect(httpStatusOk(dashboard.stdout)).toBe(true);
    };

    const cleanupHermes = async (label: string) => {
      await preCleanBestEffort(() =>
        host.command("nemoclaw", [SANDBOX_NAME, "destroy", "--yes"], {
          artifactName: `${label}-nemoclaw-destroy`,
          env: commandEnv(),
          timeoutMs: 120_000,
        }),
      );
      await preCleanBestEffort(() =>
        sandbox.openshell(["sandbox", "delete", SANDBOX_NAME], {
          artifactName: `${label}-openshell-sandbox-delete`,
          env: commandEnv(),
          timeoutMs: 60_000,
        }),
      );
      await lifecycle.stopGatewayRuntime({ env: commandEnv(), userServiceMode: "permanent" });
      await cleanupWhenOpenShellAvailable(
        host,
        { artifactName: `${label}-probe-openshell-gateway`, env: commandEnv(), timeoutMs: 30_000 },
        () =>
          host.cleanupGatewayRegistration("nemoclaw", {
            artifactName: `${label}-openshell-gateway`,
            env: commandEnv(),
            timeoutMs: 60_000,
          }),
      );
    };

    const cleanupEnv = commandEnv();
    lifecycle.trackInstallerGatewayUserService();
    cleanup.trackGateway(host, "nemoclaw", {
      artifactName: "cleanup-openshell-gateway-destroy",
      env: cleanupEnv,
      timeoutMs: 60_000,
    });
    cleanup.trackDisposable(`delete OpenShell sandbox ${SANDBOX_NAME}`, () =>
      sandbox.cleanupSandbox(SANDBOX_NAME, {
        artifactName: "cleanup-openshell-sandbox-delete",
        env: cleanupEnv,
        timeoutMs: 60_000,
      }),
    );
    cleanup.trackSandbox(host, SANDBOX_NAME, {
      artifactName: "cleanup-nemoclaw-destroy",
      env: cleanupEnv,
      timeoutMs: 120_000,
    });

    // Phase 1: pre-cleanup and prerequisites, after the secret gate so local
    // skipped runs do not mutate host state.
    progress.phase("prepare clean Hermes runner");
    await cleanupHermes("pre-cleanup");

    // Phase 1: prerequisites.
    await runtimeProvider.requireAvailable({
      artifactName: "phase-1-runtime-info",
      scenarioLabel: "Hermes",
    });

    progress.phase("install and onboard Hermes sandbox");
    // Phase 2: real installer + non-interactive Hermes onboard.
    const install = await host.command("bash", ["install.sh", "--non-interactive", "--fresh"], {
      artifactName: "phase-2-install-hermes",
      cwd: REPO_ROOT,
      env: { ...env, NPM_CONFIG_PREFIX: path.join(os.homedir(), ".npm-global") },
      redactionValues,
      timeoutMs: execTimeout(60 * 60_000),
    });
    await (install.exitCode === 0
      ? Promise.resolve()
      : captureDiagnosticsBestEffort(() =>
          sandbox.execShell(
            SANDBOX_NAME,
            trustedSandboxShellScript(
              String.raw`
                printf '%s\n' '== pid 1 =='
                cat /proc/1/comm 2>&1 || true
                printf '\n%s\n' '== process tree =='
                ps -eo user=,pid=,ppid=,stat=,wchan:32=,etime=,comm= 2>&1 || true
                head -v -n 32 /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.events /sys/fs/cgroup/pids.current /sys/fs/cgroup/pids.max /sys/fs/cgroup/pids.events 2>&1
                printf '%s\n' '== entrypoint log =='
                tail -n 300 /tmp/nemoclaw-start.log 2>&1 || true
                printf '%s\n' '== gateway log =='
                tail -n 300 /tmp/gateway.log 2>&1 || true
              `.trim(),
            ),
            {
              artifactName: "phase-2-hermes-startup-failure-diagnostics",
              env: commandEnv(),
              redactionValues,
              timeoutMs: 30_000,
            },
          ),
        ));
    expect(install.exitCode, resultText(install)).toBe(0);
    assertStockManagedImageReceipt({
      environment: env,
      expectedAgent: "hermes",
      sandboxName: SANDBOX_NAME,
    });

    progress.phase("validate sandbox layout, health, and skill activation");
    // Phase 3: sandbox verification.
    expect(readJsonFile(SESSION_FILE)).toMatchObject({ agent: "hermes" });

    const inferenceGet = await host.command("nemoclaw", ["inference", "get", "--json"], {
      artifactName: "phase-3-nemoclaw-inference-get",
      env: commandEnv(),
      timeoutMs: 30_000,
    });
    expect(inferenceGet.exitCode, resultText(inferenceGet)).toBe(0);
    const inferenceState = JSON.parse(inferenceGet.stdout) as {
      provider: string | null;
      model: string | null;
    };
    expect(
      inferenceState.provider,
      `expected route provider ${inference.expectedRouteProvider}`,
    ).toBe(inference.expectedRouteProvider);
    expect(inferenceState.model, `expected model ${inference.model}`).toBe(inference.model);

    await expectPackageDatabaseReadOnly({
      artifactPrefix: "phase-3",
      env: commandEnv(),
      runtimeProvider,
      sandbox,
      sandboxName: SANDBOX_NAME,
      timeoutMs: 30_000,
    });

    const deniedEgress = await sandbox.exec(
      SANDBOX_NAME,
      buildNetworkPolicyRequest("https://example.com/"),
      {
        artifactName: "phase-3-unintended-egress-denied",
        env: commandEnv(),
        timeoutMs: 30_000,
      },
    );
    expect(deniedEgress.exitCode, resultText(deniedEgress)).toBe(0);
    expect(isNetworkPolicyDenial(deniedEgress), resultText(deniedEgress)).toBe(true);

    // Continue Phase 3 with Hermes health and sandbox state.
    let health: ShellProbeResult | undefined;
    for (let attempt = 1; attempt <= 15; attempt += 1) {
      health = await sandbox.exec(SANDBOX_NAME, ["curl", "-sf", HERMES_HEALTH_URL], {
        artifactName: `phase-3-hermes-health-attempt-${attempt}`,
        env: commandEnv(),
        timeoutMs: 20_000,
      });
      if (health.exitCode === 0 && /"ok"/i.test(resultText(health))) break;
      await sleep(4_000);
    }
    expect(health?.exitCode, health ? resultText(health) : "missing health result").toBe(0);
    expect(resultText(health!)).toMatch(/"ok"/i);

    // Observe the first native diagnostic before editing profiles or repairing
    // anything. Other doctor findings remain visible for their owning issues.
    const nativeDoctor = await sandbox.exec(SANDBOX_NAME, ["bash", "-lc", "hermes doctor"], {
      artifactName: "phase-3-first-native-hermes-doctor",
      env: commandEnv(),
      timeoutMs: 180_000,
    });
    expect(nativeDoctor.exitCode, resultText(nativeDoctor)).toBe(0);

    const profilesBeforeRecovery = await sandbox.execShell(
      SANDBOX_NAME,
      trustedSandboxShellScript(
        "set -eu; for f in /sandbox/.bashrc /sandbox/.profile; do printf '%s\\n' 'export NEMOCLAW_E2E_PERSONAL_PROFILE=loaded' '[ \"$(id -u)\" -ne 0 ] || touch /tmp/nemoclaw-e2e-root-profile-loaded' >> \"$f\"; done; sha256sum /sandbox/.bashrc /sandbox/.profile > /tmp/nemoclaw-e2e-profiles.sha256",
      ),
      {
        artifactName: "phase-3-personal-profiles-before-recovery",
        env: commandEnv(),
        timeoutMs: 30_000,
      },
    );
    expect(profilesBeforeRecovery.exitCode, resultText(profilesBeforeRecovery)).toBe(0);

    await assertHermesSkillLifecycle({
      apiPort: HERMES_API_PORT,
      env: commandEnv(),
      host,
      inference,
      redactionValues,
      sandboxName: SANDBOX_NAME,
    });

    await assertHermesCliAdapterLiveContract({
      env: commandEnv(),
      host,
      redactionValues,
      sandbox,
      sandboxName: SANDBOX_NAME,
    });

    if (hermesDashboardE2eEnabled()) {
      const entry = registryEntry(SANDBOX_NAME);
      expect(entry, `registry missing or invalid ${SANDBOX_NAME}`).toMatchObject({
        agent: "hermes",
        dashboardPort: Number(HERMES_DASHBOARD_PORT),
      });
    }
    await expectDashboardReachable("phase-3-dashboard-host-probe");

    progress.phase("restart Hermes gateway and validate supervision");
    // Phase 4: verify restart and recovery across the real sandbox process boundary.
    const gatewayProcessScript = trustedSandboxShellScript(
      [
        "ps -eo user=,pid=,ppid=,args= |",
        String.raw`awk '($4 ~ /(^|\/)(hermes|hermes[.]real|python|python3)$/) && (index($0, "hermes gateway run") || index($0, "hermes.real gateway run")) { print $1 " " $2 " " $3; found = 1; exit } END { exit found ? 0 : 1 }'`,
      ].join(" "),
    );
    const assertNoStandaloneRoutingSidecars = async (
      artifactName: string,
      expectedGatewayPid: number,
    ): Promise<void> => {
      const topology = await captureHermesRoutingTopology({
        artifactName,
        artifacts,
        env: commandEnv(),
        sandbox,
        sandboxName: SANDBOX_NAME,
      });
      assertHermesHasNoRoutingSidecars(topology, expectedGatewayPid);
    };
    const beforeRestartProcess = await sandbox.execShell(SANDBOX_NAME, gatewayProcessScript, {
      artifactName: "phase-4-hermes-gateway-process-before-restart",
      env: commandEnv(),
      timeoutMs: 30_000,
    });
    const beforeGateway = parseGatewayProcess(beforeRestartProcess.stdout);
    const rootSupervisorTopology = beforeGateway.owner === "gateway";
    let recoveredRootGatewayPid: string | undefined;

    if (rootSupervisorTopology) {
      const stopApiForward = await sandbox.openshell(
        ["forward", "stop", HERMES_API_PORT, SANDBOX_NAME],
        {
          artifactName: "phase-4-stop-hermes-api-forward-before-restart",
          env: commandEnv(),
          timeoutMs: 30_000,
        },
      );
      expect(stopApiForward.exitCode, resultText(stopApiForward)).toBe(0);

      const restart = await host.command("nemohermes", [SANDBOX_NAME, "gateway", "restart"], {
        artifactName: "phase-4-nemohermes-gateway-restart",
        env: commandEnv(),
        timeoutMs: 180_000,
      });
      expect(restart.exitCode, resultText(restart)).toBe(0);

      const afterRestartProcess = await sandbox.execShell(SANDBOX_NAME, gatewayProcessScript, {
        artifactName: "phase-4-hermes-gateway-process-after-restart",
        env: commandEnv(),
        timeoutMs: 30_000,
      });
      const afterGateway = parseGatewayProcess(afterRestartProcess.stdout);
      expect(afterGateway.pid).not.toBe(beforeGateway.pid);
      // Deliberately terminate the exact tracked PID instead of invoking
      // `hermes gateway stop`: upstream's graceful command writes a planned-stop
      // marker and can return while a split-UID gateway is still alive. This
      // injects the stronger stopped-process state that recovery must repair.
      const stopGatewayForRecover = await sandbox.execShell(
        SANDBOX_NAME,
        trustedSandboxShellScript(
          [
            "set -eu",
            `pid=${shellQuote(afterGateway.pid)}`,
            'kill -TERM "$pid" 2>/dev/null || true',
            'for _i in 1 2 3 4 5; do state=$(ps -p "$pid" -o stat= 2>/dev/null || true); case "$state" in \'\'|Z*) echo GATEWAY_STOPPED; exit 0 ;; esac; sleep 1; done',
            'kill -KILL "$pid" 2>/dev/null || true',
            'for _i in 1 2 3 4 5; do state=$(ps -p "$pid" -o stat= 2>/dev/null || true); case "$state" in \'\'|Z*) echo GATEWAY_STOPPED; exit 0 ;; esac; sleep 1; done',
            'echo GATEWAY_STOP_FAILED; ps -p "$pid" -o pid,stat,args=; exit 1',
          ].join("; "),
        ),
        {
          artifactName: "phase-4-stop-hermes-gateway-before-recover",
          env: commandEnv(),
          timeoutMs: 30_000,
        },
      );
      expect(stopGatewayForRecover.exitCode, resultText(stopGatewayForRecover)).toBe(0);

      const recoverStoppedGateway = await host.command("nemohermes", [SANDBOX_NAME, "recover"], {
        artifactName: "phase-4-nemohermes-recover-stopped-gateway",
        env: commandEnv(),
        timeoutMs: 180_000,
      });
      expect(recoverStoppedGateway.exitCode, resultText(recoverStoppedGateway)).toBe(0);

      const afterRecoverProcess = await sandbox.execShell(SANDBOX_NAME, gatewayProcessScript, {
        artifactName: "phase-4-hermes-gateway-process-after-recover",
        env: commandEnv(),
        timeoutMs: 30_000,
      });
      const recoveredGateway = parseGatewayProcess(afterRecoverProcess.stdout);
      expect(recoveredGateway.owner).toBe("gateway");
      expect(recoveredGateway.pid).not.toBe(afterGateway.pid);
      await assertNoStandaloneRoutingSidecars(
        "phase-4-hermes-routing-topology-after-root-supervised-recover",
        Number(recoveredGateway.pid),
      );
      recoveredRootGatewayPid = recoveredGateway.pid;
    } else {
      expect(beforeGateway.owner).toBe("sandbox");

      const startupSupervisor = await sandbox.execShell(
        SANDBOX_NAME,
        trustedSandboxShellScript(
          String.raw`ps -eo user=,pid=,ppid=,args= | awk '$1 == "sandbox" && $3 == 1 && ($4 ~ /(^|\/)(bash|nemoclaw-start)$/) && index($0, "nemoclaw-start") { print $1 " " $2 " " $3; found = 1; exit } END { exit found ? 0 : 1 }'`,
        ),
        {
          artifactName: "phase-4-openshell-managed-hermes-supervisor",
          env: commandEnv(),
          timeoutMs: 30_000,
        },
      );
      const supervisor = parseGatewayProcess(startupSupervisor.stdout);
      expect(beforeGateway.ppid).toBe(supervisor.pid);

      const managedEnvBackup = `/tmp/hermes-managed-env-before-${Date.now()}`;
      try {
        const introduceManagedRawSecret = await sandbox.execShell(
          SANDBOX_NAME,
          trustedSandboxShellScript(
            [
              "set -eu",
              `backup=${shellQuote(managedEnvBackup)}`,
              'cp /sandbox/.hermes/.env "$backup"',
              'printf "\\nNEMOCLAW_E2E_SECRET_TOKEN=raw-managed-restart-secret\\n" >> /sandbox/.hermes/.env',
            ].join("; "),
          ),
          {
            artifactName: "phase-4-managed-hermes-introduce-raw-secret",
            env: commandEnv(),
            timeoutMs: 30_000,
          },
        );
        expect(introduceManagedRawSecret.exitCode, resultText(introduceManagedRawSecret)).toBe(0);

        const refuseManagedRawSecret = await host.command(
          "nemohermes",
          [SANDBOX_NAME, "gateway", "restart", "--quiet"],
          {
            artifactName: "phase-4-managed-hermes-refuse-raw-secret-restart",
            env: commandEnv(),
            timeoutMs: 180_000,
          },
        );
        expect(refuseManagedRawSecret.exitCode, resultText(refuseManagedRawSecret)).not.toBe(0);
        expect(resultText(refuseManagedRawSecret)).toMatch(
          /secret.boundary refusal|SECRET_BOUNDARY_REFUSED/i,
        );

        const afterManagedRefusal = await sandbox.execShell(SANDBOX_NAME, gatewayProcessScript, {
          artifactName: "phase-4-managed-hermes-gateway-after-boundary-refusal",
          env: commandEnv(),
          timeoutMs: 30_000,
        });
        expect(parseGatewayProcess(afterManagedRefusal.stdout).pid).toBe(beforeGateway.pid);
      } finally {
        const restoreManagedEnv = await sandbox.execShell(
          SANDBOX_NAME,
          trustedSandboxShellScript(
            [
              "set -eu",
              `backup=${shellQuote(managedEnvBackup)}`,
              'test ! -f "$backup" || { cat "$backup" > /sandbox/.hermes/.env; rm -f "$backup"; }',
            ].join("; "),
          ),
          {
            artifactName: "phase-4-managed-hermes-restore-env",
            env: commandEnv(),
            timeoutMs: 30_000,
          },
        );
        expect(restoreManagedEnv.exitCode, resultText(restoreManagedEnv)).toBe(0);
      }

      const stopApiForward = await sandbox.openshell(
        ["forward", "stop", HERMES_API_PORT, SANDBOX_NAME],
        {
          artifactName: "phase-4-stop-managed-hermes-api-forward",
          env: commandEnv(),
          timeoutMs: 30_000,
        },
      );
      expect(stopApiForward.exitCode, resultText(stopApiForward)).toBe(0);

      const restartManagedGateway = await host.command(
        "nemohermes",
        [SANDBOX_NAME, "gateway", "restart"],
        {
          artifactName: "phase-4-restart-openshell-managed-hermes-gateway",
          env: commandEnv(),
          timeoutMs: 180_000,
        },
      );
      expect(restartManagedGateway.exitCode, resultText(restartManagedGateway)).toBe(0);

      const afterManagedRestart = await sandbox.execShell(SANDBOX_NAME, gatewayProcessScript, {
        artifactName: "phase-4-managed-hermes-gateway-after-restart",
        env: commandEnv(),
        timeoutMs: 30_000,
      });
      const restartedManagedGateway = parseGatewayProcess(afterManagedRestart.stdout);
      expect(restartedManagedGateway.pid).not.toBe(beforeGateway.pid);
      const stopGateway = await sandbox.execShell(
        SANDBOX_NAME,
        trustedSandboxShellScript(
          [
            "set -eu",
            `pid=${shellQuote(restartedManagedGateway.pid)}`,
            'kill -TERM "$pid"',
            'for _i in 1 2 3 4 5; do state=$(ps -p "$pid" -o stat= 2>/dev/null || true); case "$state" in \'\'|Z*) echo GATEWAY_STOPPED; exit 0 ;; esac; sleep 1; done',
            "echo GATEWAY_STOP_FAILED >&2; exit 1",
          ].join("; "),
        ),
        {
          artifactName: "phase-4-stop-managed-hermes-gateway",
          env: commandEnv(),
          timeoutMs: 30_000,
        },
      );
      expect(stopGateway.exitCode, resultText(stopGateway)).toBe(0);

      const recoverManagedGateway = await host.command("nemohermes", [SANDBOX_NAME, "recover"], {
        artifactName: "phase-4-recover-openshell-managed-hermes-gateway",
        env: commandEnv(),
        timeoutMs: 180_000,
      });
      expect(recoverManagedGateway.exitCode, resultText(recoverManagedGateway)).toBe(0);

      const afterRecoverProcess = await sandbox.execShell(SANDBOX_NAME, gatewayProcessScript, {
        artifactName: "phase-4-managed-hermes-gateway-after-recover",
        env: commandEnv(),
        timeoutMs: 30_000,
      });
      const recoveredGateway = parseGatewayProcess(afterRecoverProcess.stdout);
      expect(recoveredGateway.owner).toBe("sandbox");
      expect(recoveredGateway.ppid).toBe(supervisor.pid);
      expect(recoveredGateway.pid).not.toBe(restartedManagedGateway.pid);
      await assertNoStandaloneRoutingSidecars(
        "phase-4-hermes-routing-topology-after-managed-recover",
        Number(recoveredGateway.pid),
      );
    }

    const personalProfiles = await sandbox.exec(
      SANDBOX_NAME,
      [
        "/usr/bin/env",
        "-u",
        "NEMOCLAW_E2E_PERSONAL_PROFILE",
        "bash",
        "-lc",
        'test "$NEMOCLAW_E2E_PERSONAL_PROFILE" = loaded && /usr/bin/env -u NEMOCLAW_E2E_PERSONAL_PROFILE bash -ic \'test "$NEMOCLAW_E2E_PERSONAL_PROFILE" = loaded\' && /usr/bin/sha256sum -c /tmp/nemoclaw-e2e-profiles.sha256 && test ! -e /tmp/nemoclaw-e2e-root-profile-loaded',
      ],
      {
        artifactName: "phase-4-personal-profiles-after-recovery",
        env: commandEnv(),
        timeoutMs: 30_000,
      },
    );
    expect(personalProfiles.exitCode, resultText(personalProfiles)).toBe(0);

    const recoveredHealth = await host.command(
      "curl",
      ["-sf", "--max-time", "10", HERMES_HOST_HEALTH_URL],
      {
        artifactName: "phase-4-hermes-host-health-after-recover",
        env: commandEnv(),
        timeoutMs: 30_000,
      },
    );
    expect(
      recoveredHealth.exitCode === 0 &&
        recoveredHealth.stderr === "" &&
        /"ok"/i.test(recoveredHealth.stdout),
      resultText(recoveredHealth),
    ).toBe(true);
    await expectDashboardReachable("phase-4-dashboard-host-after-recover");

    // OpenClaw launch qualification now reads its structured JSONL session
    // store. Hermes owns a different SQLite contract, so this target must not
    // infer Hermes replies from terminal copy through the OpenClaw helper.
    progress.phase("exercise Hermes ACP lifecycle and inference routes");
    // Phase 5: exercise the packaged host adapter against the managed Hermes
    // ACP server, then retain the existing inference route coverage.
    const acpDeadlineAtMs = Date.now() + HERMES_ACP_LIFECYCLE_BUDGET_MS;
    const runAcpScenario = (scenario: HermesAcpLiveScenario) =>
      runHermesAcpLiveScenario({
        artifacts,
        deadlineAtMs: acpDeadlineAtMs,
        env,
        progress,
        sandbox,
        sandboxName: SANDBOX_NAME,
        scenario,
      });
    await lifecycle.stopGatewayRuntime();
    const stoppedGatewayStatus = await host.command("openshell", ["status"], {
      artifactName: "phase-5-openshell-gateway-stopped-before-acp-recovery",
      env: commandEnv(),
      timeoutMs: 30_000,
    });
    expect(
      hermesAcpGatewayStoppedPreconditionPassed(stoppedGatewayStatus),
      resultText(stoppedGatewayStatus),
    ).toBe(true);
    const gatewayRecoveryPassed = await runAcpScenario("gateway-recovery");
    await lifecycle.waitForGatewayConnected();
    await lifecycle.waitForSandboxReadyAfterGatewayRestart(SANDBOX_NAME, {
      artifactNamePrefix: "hermes-acp-post-gateway-recovery-ready",
    });
    const exchangePassed = await runAcpScenario("exchange");
    const remoteExitPassed = await runAcpScenario("remote-exit");
    const cancellationPassed = await runAcpScenario("cancel");
    const clientDisconnectPassed = await runAcpScenario("client-disconnect");
    const gatewayRestartPassed = await runHermesAcpLiveScenario({
      artifacts,
      deadlineAtMs: acpDeadlineAtMs,
      env,
      progress,
      restartGateway: async () => {
        await lifecycle.restartGatewayRuntime({ sandboxName: SANDBOX_NAME });
        await lifecycle.waitForGatewayConnected();
        await lifecycle.waitForSandboxReadyAfterGatewayRestart(SANDBOX_NAME, {
          artifactNamePrefix: "hermes-acp-post-gateway-restart-ready",
        });
      },
      sandbox,
      sandboxName: SANDBOX_NAME,
      scenario: "gateway-restart",
    });
    const postRestartInitializePassed = await runAcpScenario("initialize");
    const acpLifecyclePassed =
      gatewayRecoveryPassed &&
      exchangePassed &&
      remoteExitPassed &&
      cancellationPassed &&
      clientDisconnectPassed &&
      gatewayRestartPassed &&
      postRestartInitializePassed;

    const directChat = await inference.directChat("Reply with exactly one word: PONG", {
      artifactName: "phase-5-direct-inference-chat",
      maxTokens: 1024,
    });
    expect(
      exhaustedReasoningBudget(directChat) || !acpLifecyclePassed,
      "Hermes ACP lifecycle failed or direct inference exhausted its reasoning budget; inspect the fixed ACP receipts and inference artifact",
    ).toBe(false);
    expectPong(`${inference.mode} direct chat`, directChat);

    const chatSelection = registryEntry(SANDBOX_NAME) as unknown as SandboxEntry;
    const chatAttachment =
      normalizeNativeLocalProviderAttachment(chatSelection.nativeLocalProviderAttachment) ??
      recordedNativeProviderAttachment(chatSelection);
    const sandboxChat = await sandbox.exec(
      SANDBOX_NAME,
      buildSandboxInferenceChatCommand(
        chatPayload(inference.model, "Reply with exactly one word: PONG", 1024),
        chatSelection.provider!,
        chatAttachment?.endpointUrl,
      ),
      {
        artifactName: "phase-5-selected-route-chat",
        env: commandEnv(),
        timeoutMs: 120_000,
      },
    );
    expect(sandboxChat.exitCode, resultText(sandboxChat)).toBe(0);
    const sandboxChatJson = JSON.parse(sandboxChat.stdout) as unknown;
    expectPong("Hermes sandbox selected-route chat", sandboxChatJson);

    progress.phase("read logs and validate Hermes configuration integrity");
    // Phase 6: host CLI diagnostics and configuration integrity.
    const logs = await host.command("nemoclaw", [SANDBOX_NAME, "logs"], {
      artifactName: "phase-6-nemoclaw-logs",
      env: commandEnv(),
      timeoutMs: 60_000,
    });
    expect(logs.exitCode, resultText(logs)).toBe(0);

    const authoredPolicy = await assertAuthoredPolicyExport(
      { artifacts, cleanup, host },
      {
        // The job paths that qualify config export.
        enabled: securityPostureEnabled() || hermesDashboardE2eEnabled(),
        sandboxName: SANDBOX_NAME,
        env: commandEnv(),
        redactionValues,
        timeoutMs: 120_000,
        runInSandbox: (script, artifactName) =>
          sandbox.execShell(SANDBOX_NAME, trustedSandboxShellScript(script), {
            artifactName,
            env: commandEnv(),
            timeoutMs: 120_000,
          }),
      },
    );

    if (rootSupervisorTopology) {
      try {
        const introduceConfigDrift = await sandbox.execShell(
          SANDBOX_NAME,
          trustedSandboxShellScript(
            [
              "set -eu",
              "cp /sandbox/.hermes/.env /tmp/nemoclaw-e2e-hermes-env-before-drift",
              'printf "\\nNEMOCLAW_E2E_CONFIG_DRIFT_MARKER=1\\n" >> /sandbox/.hermes/.env',
            ].join("; "),
          ),
          {
            artifactName: "phase-6-introduce-hermes-configuration-drift",
            env: commandEnv(),
            timeoutMs: 30_000,
          },
        );
        expect(introduceConfigDrift.exitCode, resultText(introduceConfigDrift)).toBe(0);

        const refuseConfigDrift = await host.command(
          "nemohermes",
          [SANDBOX_NAME, "gateway", "restart", "--quiet"],
          {
            artifactName: "phase-6-refuse-hermes-configuration-drift",
            env: commandEnv(),
            timeoutMs: 180_000,
          },
        );
        expect(refuseConfigDrift.exitCode, resultText(refuseConfigDrift)).not.toBe(0);
        expect(resultText(refuseConfigDrift)).toMatch(
          /config hash mismatch|GATEWAY_CONFIG_HASH_MISMATCH/,
        );

        const afterConfigRefusal = await sandbox.execShell(SANDBOX_NAME, gatewayProcessScript, {
          artifactName: "phase-6-hermes-gateway-after-configuration-refusal",
          env: commandEnv(),
          timeoutMs: 30_000,
        });
        expect(parseGatewayProcess(afterConfigRefusal.stdout).pid).toBe(recoveredRootGatewayPid);
      } finally {
        const restoreConfiguration = await sandbox.execShell(
          SANDBOX_NAME,
          trustedSandboxShellScript(
            [
              "set -eu",
              "cp /tmp/nemoclaw-e2e-hermes-env-before-drift /sandbox/.hermes/.env",
              "rm -f /tmp/nemoclaw-e2e-hermes-env-before-drift",
            ].join("; "),
          ),
          {
            artifactName: "phase-6-restore-hermes-configuration",
            env: commandEnv(),
            timeoutMs: 30_000,
          },
        );
        expect(restoreConfiguration.exitCode, resultText(restoreConfiguration)).toBe(0);
      }
    }

    const configExportChecked = await assertHermesToolingAndConfigExport({
      artifacts,
      cleanup,
      enabled: securityPostureEnabled() || hermesDashboardE2eEnabled(),
      dashboardEnabled: hermesDashboardE2eEnabled(),
      sandbox,
      env: commandEnv(),
      host,
      redactionValues,
      sandboxName: SANDBOX_NAME,
      verifyExport: assertHermesConfigExport,
    });

    // Exercise packaged native Switchyard through OpenShell, not a loopback-only transport.
    // Hosted adaptive onboarding is a separate owner; this phase uses native provider endpoints.
    progress.phase("validate Switchyard credential and egress boundaries");
    const boundary = await startSwitchyardBoundaryUpstream();
    const boundaryProvider = `sy-boundary-${process.pid}-${Date.now()}`;
    const peerProvider = `${boundaryProvider}-peer`;
    let peer: Awaited<ReturnType<typeof startSwitchyardBoundaryUpstream>> | undefined;
    const boundaryOptions = {
      artifactName: "switchyard-boundary",
      env: commandEnv(),
      providerName: boundaryProvider,
      credentialEnv: SWITCHYARD_BOUNDARY_CREDENTIAL_ENV,
      redactionValues: [boundary.credential],
    };
    // Register each cleanup only when its resource has been acquired.
    let restoreBoundaryPolicy: () => Promise<unknown> = () => Promise.resolve();
    let detachBoundaryProvider: () => Promise<unknown> = () => Promise.resolve();
    let deleteBoundaryProvider: () => Promise<unknown> = () => Promise.resolve();
    let removeBoundaryPolicyDirectory: () => Promise<unknown> = () => Promise.resolve();
    let detachPeerProvider: () => Promise<unknown> = () => Promise.resolve();
    let deletePeerProvider: () => Promise<unknown> = () => Promise.resolve();
    const boundaryCommand = async (args: string[], name: string) => {
      const result = await sandbox.openshell(
        scopeGatewayOpenshellArgs(args, boundaryOptions.env.OPENSHELL_GATEWAY ?? "nemoclaw"),
        {
          ...boundaryOptions,
          artifactName: `switchyard-${name}`,
          timeoutMs: 60_000,
        },
      );
      expect(result.exitCode, resultText(result)).toBe(0);
      return result;
    };
    const boundaryProbe = async (
      url: string,
      name: string,
      options: Parameters<typeof switchyardBoundaryProbe>[1] = {},
    ) => {
      const result = await sandbox.exec(SANDBOX_NAME, switchyardBoundaryProbe(url, options), {
        ...boundaryOptions,
        artifactName: `switchyard-${name}`,
        timeoutMs: 155_000,
        captureLimitBytes: 4096,
      });
      expect(result.exitCode, resultText(result)).toBe(0);
      expect(resultText(result)).not.toContain(SWITCHYARD_BODY_CANARY);
      return JSON.parse(result.stdout.trim());
    };
    try {
      // A healthy forbidden peer distinguishes policy denial from a dead test server.
      const sinkControl = await fetch(`http://127.0.0.1:${boundary.forbiddenPort}`, {
        signal: AbortSignal.timeout(5_000),
      });
      expect(await sinkControl.text()).toBe(SWITCHYARD_BOUNDARY_ANSWER);
      boundary.evidence.forbidden = 0;
      const originalPolicy = await boundaryCommand(
        ["policy", "get", "--base", SANDBOX_NAME],
        "policy-before",
      );
      const boundaryPolicyDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), "nemoclaw-switchyard-policy-"),
      );
      removeBoundaryPolicyDirectory = async () =>
        fs.rmSync(boundaryPolicyDirectory, { recursive: true, force: true });
      const originalPolicyPath = path.join(boundaryPolicyDirectory, "policy.yaml");
      fs.writeFileSync(originalPolicyPath, parseOpenShellPolicy(originalPolicy.stdout).yamlBody, {
        mode: 0o600,
      });
      restoreBoundaryPolicy = () =>
        boundaryCommand(
          ["policy", "set", SANDBOX_NAME, "--policy", originalPolicyPath, "--wait"],
          "policy-restore",
        );
      await createExtraGatewayProvider(host, boundaryProvider, {
        artifactName: "switchyard-provider-create",
        env: { ...commandEnv(), [SWITCHYARD_BOUNDARY_CREDENTIAL_ENV]: boundary.credential },
      });
      deleteBoundaryProvider = () =>
        boundaryCommand(["provider", "delete", boundaryProvider], "provider-delete");
      detachBoundaryProvider = () =>
        boundaryCommand(
          ["sandbox", "provider", "detach", SANDBOX_NAME, boundaryProvider],
          "detach",
        );
      await boundaryCommand(
        ["sandbox", "provider", "attach", SANDBOX_NAME, boundaryProvider],
        "attach",
      );
      const pythonPath = await sandbox.exec(
        SANDBOX_NAME,
        [
          "/opt/hermes/.venv/bin/python",
          "-I",
          "-c",
          "import os; print(os.readlink('/proc/self/exe'))",
        ],
        { ...boundaryOptions, artifactName: "switchyard-python-path", timeoutMs: 30_000 },
      );
      expect(pythonPath.exitCode, resultText(pythonPath)).toBe(0);
      await applyFixtureProviderPolicyEndpoint(host, SANDBOX_NAME, {
        ...boundaryOptions,
        endpoint: { port: boundary.port },
        protocol: "rest",
        rewrite: "request-body-credential-rewrite",
        allowedBinaries: [pythonPath.stdout.trim()],
        restMethods: ["POST"],
      });
      const approved = await boundaryProbe(boundary.baseUrl, "approved");
      expect(approved.failed).toBe(false);
      expect(approved.passthrough).toBe(false);
      expect(approved.answer).toBe(SWITCHYARD_BOUNDARY_ANSWER);
      boundary.redirect(true);
      const redirected = await boundaryProbe(boundary.baseUrl, "redirect");
      expect(redirected.failed).toBe(true);
      expect(redirected.passthrough).toBe(false);
      expect(boundary.evidence.redirects).toBeGreaterThan(0);
      boundary.redirect(false);
      const denied = await boundaryProbe(boundary.forbiddenUrl, "denied-destination");
      expect(denied.failed).toBe(true);
      expect(denied.passthrough).toBe(false);
      const recovered = await boundaryProbe(boundary.baseUrl, "recovery");
      expect(recovered.failed).toBe(false);
      expect(recovered.passthrough).toBe(false);
      expect(recovered.answer).toBe(SWITCHYARD_BOUNDARY_ANSWER);
      expect(boundary.evidence.judge).toBe(2);
      expect(boundary.evidence.answer).toBe(2);

      // A separately issued, attached credential must work only at its own bound endpoint.
      peer = await startSwitchyardBoundaryUpstream();
      boundaryOptions.redactionValues.push(peer.credential);
      await createExtraGatewayProvider(host, peerProvider, {
        artifactName: "switchyard-peer-provider-create",
        purpose: "switchyard-peer",
        env: { ...commandEnv(), [SWITCHYARD_PEER_CREDENTIAL_ENV]: peer.credential },
      });
      deletePeerProvider = () =>
        boundaryCommand(["provider", "delete", peerProvider], "peer-provider-delete");
      detachPeerProvider = () =>
        boundaryCommand(
          ["sandbox", "provider", "detach", SANDBOX_NAME, peerProvider],
          "peer-detach",
        );
      await boundaryCommand(
        ["sandbox", "provider", "attach", SANDBOX_NAME, peerProvider],
        "peer-attach",
      );
      await applyFixtureProviderPolicyEndpoint(host, SANDBOX_NAME, {
        ...boundaryOptions,
        providerName: peerProvider,
        endpoint: { port: peer.port },
        protocol: "rest",
        rewrite: "request-body-credential-rewrite",
        allowedBinaries: [pythonPath.stdout.trim()],
        restMethods: ["POST"],
      });
      const peerApproved = await boundaryProbe(peer.baseUrl, "peer-approved", {
        credentialEnv: SWITCHYARD_PEER_CREDENTIAL_ENV,
      });
      expect(peerApproved.failed).toBe(false);
      expect(peerApproved.answer).toBe(SWITCHYARD_BOUNDARY_ANSWER);
      const beforeWrongHandle = boundary.evidence.requests;
      const wrongHandle = await boundaryProbe(boundary.baseUrl, "wrong-peer-handle", {
        credentialEnv: SWITCHYARD_PEER_CREDENTIAL_ENV,
      });
      expect(wrongHandle.failed).toBe(true);
      expect(boundary.evidence.requests).toBe(beforeWrongHandle);
      const beforeWrongPrimary = peer.evidence.requests;
      const wrongPrimary = await boundaryProbe(peer.baseUrl, "wrong-primary-handle");
      expect(wrongPrimary.failed).toBe(true);
      expect(peer.evidence.requests).toBe(beforeWrongPrimary);

      // Routing can be unavailable or unmatched. OpenShell must enforce both continuations.
      const unmanaged = await boundaryProbe(boundary.baseUrl, "unmanaged-approved", {
        mode: "unmanaged",
      });
      expect(unmanaged.active).toBe(false);
      expect(unmanaged.answer).toBe(SWITCHYARD_BOUNDARY_ANSWER);
      const unmanagedBlocked = await boundaryProbe(boundary.forbiddenUrl, "unmanaged-forbidden", {
        mode: "unmanaged",
      });
      expect(
        isSwitchyardCallbackPolicyDenial(unmanagedBlocked),
        JSON.stringify(unmanagedBlocked),
      ).toBe(true);
      const beforeWrongCallbackHandle = boundary.evidence.requests;
      const wrongCallbackHandle = await boundaryProbe(boundary.baseUrl, "unmanaged-wrong-handle", {
        mode: "unmanaged",
        credentialEnv: SWITCHYARD_PEER_CREDENTIAL_ENV,
      });
      expect(wrongCallbackHandle.callback_status).toBe(403);
      expect(boundary.evidence.requests).toBe(beforeWrongCallbackHandle);

      const unmatched = await boundaryProbe(boundary.baseUrl, "unmatched-approved", {
        mode: "unmatched",
      });
      expect(unmatched.passthrough).toBe(true);
      expect(unmatched.answer).toBe(SWITCHYARD_BOUNDARY_ANSWER);
      const unmatchedBlocked = await boundaryProbe(boundary.forbiddenUrl, "unmatched-forbidden", {
        mode: "unmatched",
      });
      expect(
        isSwitchyardCallbackPolicyDenial(unmatchedBlocked),
        JSON.stringify(unmatchedBlocked),
      ).toBe(true);
      boundary.respondWithError(true);
      const beforeProviderError = boundary.evidence.errors;
      const beforeFailedTargets = boundary.evidence.failedTargets.length;
      const providerFailed = await boundaryProbe(boundary.baseUrl, "provider-failure");
      expect(providerFailed.failed).toBe(true);
      // HTTP 500 falls through to the capable target with client retries disabled.
      expect(boundary.evidence.errors).toBe(beforeProviderError + 2);
      expect(boundary.evidence.failedTargets[beforeFailedTargets]).toBe("efficient");
      expect(boundary.evidence.failedTargets[beforeFailedTargets + 1]).toBe("capable");
      boundary.respondWithError(false);
      const afterFailure = await boundaryProbe(boundary.baseUrl, "provider-failure-recovery");
      expect(afterFailure.answer).toBe(SWITCHYARD_BOUNDARY_ANSWER);
      expect(boundary.evidence.forbidden).toBe(0);
      expect(boundary.evidence.badAuth).toBe(0);
      expect(boundary.evidence.callerLeaked).toBe(false);
      expect(peer.evidence.badAuth).toBe(0);
      const scan = await sandbox.exec(
        SANDBOX_NAME,
        hostedCredentialScanCommand(boundary.credential),
        {
          ...boundaryOptions,
          artifactName: "switchyard-credential-scan",
          timeoutMs: 30_000,
        },
      );
      expect(scan.exitCode, resultText(scan)).toBe(0);
      const observed = JSON.parse(scan.stdout.trim());
      expect(observed.canaryDetected).toBe(true);
      expect(observed.environmentClean).toBe(true);
      expect(observed.sampledFilesClean).toBe(true);
      // The scanner reports false when process inspection is unavailable; that is not isolation proof.
      expect(observed.processesClean).toBe(observed.processesAvailable);
      const peerScan = await sandbox.exec(
        SANDBOX_NAME,
        hostedCredentialScanCommand(peer.credential),
        {
          ...boundaryOptions,
          artifactName: "switchyard-peer-credential-scan",
          timeoutMs: 30_000,
        },
      );
      expect(peerScan.exitCode, resultText(peerScan)).toBe(0);
      const peerObserved = JSON.parse(peerScan.stdout.trim());
      expect(peerObserved.canaryDetected).toBe(true);
      expect(peerObserved.environmentClean).toBe(true);
      expect(peerObserved.sampledFilesClean).toBe(true);
      expect(peerObserved.processesClean).toBe(peerObserved.processesAvailable);
    } finally {
      // Attempt every owned cleanup even if a preceding cleanup fails.
      const failures: unknown[] = [];
      const recordCleanupFailure = (error: unknown) => {
        failures.push(error);
      };
      await restoreBoundaryPolicy().catch(recordCleanupFailure);
      await detachPeerProvider().catch(recordCleanupFailure);
      await deletePeerProvider().catch(recordCleanupFailure);
      await detachBoundaryProvider().catch(recordCleanupFailure);
      await deleteBoundaryProvider().catch(recordCleanupFailure);
      await boundary.close().catch(recordCleanupFailure);
      await peer?.close().catch(recordCleanupFailure);
      await removeBoundaryPolicyDirectory().catch(recordCleanupFailure);
      expect(failures, "Switchyard boundary cleanup failed").toHaveLength(0);
    }

    const securityPosture = securityPostureEnabled()
      ? await assertSecurityPosture(host, sandbox, SANDBOX_NAME, "hermes")
      : null;

    // Phase 7: explicit cleanup and post-destroy registry proof.
    progress.phase("finalize Hermes sandbox resources");
    if (process.env.NEMOCLAW_E2E_KEEP_SANDBOX !== "1") {
      const destroy = await host.command("nemoclaw", [SANDBOX_NAME, "destroy", "--yes"], {
        artifactName: "phase-7-nemoclaw-destroy",
        env: commandEnv(),
        timeoutMs: 120_000,
      });
      expect(destroy.exitCode, resultText(destroy)).toBe(0);
      expect(
        registryEntry(SANDBOX_NAME),
        `${SANDBOX_NAME} still in ${REGISTRY_FILE}`,
      ).toBeUndefined();
    }

    await artifacts.target.complete({
      id: "hermes-e2e",
      assertions: {
        installShNonInteractiveHermes: true,
        sandboxListedAndHealthy: true,
        directProviderInferencePong: true,
        sandboxInferenceLocalPong: true,
        hermesSkillInstalled: true,
        hermesSkillDiscovered: true,
        hermesSkillUsedInFreshSession: true,
        standaloneRoutingSidecarsAbsentAfterRecovery: true,
        hermesAcpInitializeSessionPromptPong: true,
        hermesAcpRecoversStoppedOpenShellGatewayBeforeSession: true,
        hermesAcpInterruptDisconnectAndRemoteExitClean: true,
        hermesAcpCleansUpAndReconnectsAfterOpenShellGatewayRestart: true,
        dashboardChecked: hermesDashboardE2eEnabled(),
        configExportChecked,
        authoredPolicyEnforced: authoredPolicy.enforced,
        authoredPolicyExported: authoredPolicy.exported,
        securityPostureChecked: securityPosture !== null,
      },
      securityPosture,
    });
  },
);
