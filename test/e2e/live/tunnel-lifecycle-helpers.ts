// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 *
 * Preserves the real boundaries: Docker/OpenShell onboarding, the
 * installed/source NemoClaw CLI, host `cloudflared`, the local dashboard origin,
 * public trycloudflare reachability, cloudflared log diagnosis, and tunnel stop
 * cleanup/status removal.
 */

import fs from "node:fs";
import path from "node:path";

import { parseLiveSandboxEntries } from "../../../src/lib/runtime-recovery.ts";
import { resolveNemoclawStateDir } from "../../../src/lib/state/paths.ts";
import { execTimeout, testTimeout } from "../../helpers/timeouts.ts";
import { buildAvailabilityProbeEnv } from "../fixtures/availability-env.ts";
import { resultText } from "../fixtures/clients/index.ts";
import { validateSandboxName } from "../fixtures/clients/sandbox.ts";
import type { E2ETargetFixtures } from "../fixtures/e2e-test.ts";
import { expect } from "../fixtures/e2e-test.ts";
import { requireHostedInferenceConfig } from "../fixtures/hosted-inference.ts";
import { REPO_ROOT } from "../fixtures/paths.ts";
import type { ShellProbeResult } from "../fixtures/shell-probe.ts";

const TEST_SANDBOX_PREFIX = "e2e-tunnel-life";
const SANDBOX_NAME = process.env.NEMOCLAW_SANDBOX_NAME ?? TEST_SANDBOX_PREFIX;
export function resolveTunnelLifecycleDashboardPort(env: NodeJS.ProcessEnv = process.env): string {
  // Manual PR runs use main's catalogue, which may not carry the candidate's port override.
  return env.NEMOCLAW_DASHBOARD_PORT ?? "18790";
}

const LOCAL_DASHBOARD_PORT = resolveTunnelLifecycleDashboardPort();
const TUNNEL_GATEWAY_PORT = "18080";
const TUNNEL_GATEWAY_NAME = "nemoclaw-18080";
const TEST_TIMEOUT_MS = testTimeout(
  Number(process.env.NEMOCLAW_E2E_TIMEOUT_SECONDS ?? 3_600) * 1_000,
);
const ONBOARD_TIMEOUT_MS = execTimeout(30 * 60_000);
const COMMAND_TIMEOUT_MS = 60_000;
const TUNNEL_URL_PATTERN =
  /https:\/\/(?:[a-z0-9-]+\.)+trycloudflare\.com(?=$|[\s"'\\/?#])[\w./?%&=-]*/i;
const DASHBOARD_MARKER_PATTERN = /<title>OpenClaw Control<\/title>|<openclaw-app/i;

validateSandboxName(SANDBOX_NAME);

type CurlProbe = {
  httpCode: string;
  body: string;
  result: ShellProbeResult;
};

export function cloudflaredTargetsRegisteredPort(
  pid: number,
  command: ShellProbeResult,
  dashboardPort: string,
): boolean {
  const targetArgument = command.stdout.match(/(?:^|\s)--url\s+["']?(https?:\/\/[^\s"']+)/i)?.[1];
  if (!targetArgument) return false;

  let target: URL;
  try {
    target = new URL(targetArgument);
  } catch {
    return false;
  }

  return (
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    command.exitCode === 0 &&
    target.protocol === "http:" &&
    target.hostname === "localhost" &&
    target.port === dashboardPort &&
    target.pathname === "/" &&
    target.search === "" &&
    target.hash === ""
  );
}

export function tunnelSandboxObservation(
  inventory: Pick<ShellProbeResult, "exitCode" | "stdout">,
  sandboxName: string,
): { exitCode: number | null; phases: Array<string | null> } {
  return {
    exitCode: inventory.exitCode,
    phases: parseLiveSandboxEntries(inventory.stdout)
      .filter((sandbox) => sandbox.name === sandboxName)
      .map((sandbox) => sandbox.phase),
  };
}

function assertTestOwnedSandboxName(): void {
  if (!SANDBOX_NAME.startsWith(TEST_SANDBOX_PREFIX)) {
    throw new Error(
      `tunnel-lifecycle live test is destructive and only accepts sandbox names with prefix ${TEST_SANDBOX_PREFIX}; got ${SANDBOX_NAME}`,
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function tunnelLifecycleCommandEnv(
  extra: NodeJS.ProcessEnv = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...buildAvailabilityProbeEnv(base),
    NEMOCLAW_NON_INTERACTIVE: "1",
    NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
    NEMOCLAW_SANDBOX_NAME: SANDBOX_NAME,
    NEMOCLAW_POLICY_TIER: "open",
    NEMOCLAW_AGENT: "openclaw",
    NEMOCLAW_PROVIDER: "cloud",
    NEMOCLAW_GATEWAY_PORT: TUNNEL_GATEWAY_PORT,
    OPENSHELL_GATEWAY: TUNNEL_GATEWAY_NAME,
    ...(process.env.NEMOCLAW_DASHBOARD_PORT
      ? { NEMOCLAW_DASHBOARD_PORT: process.env.NEMOCLAW_DASHBOARD_PORT }
      : {}),
    ...extra,
  };
}

function isCloudflareTransientText(text: string): boolean {
  return /failed to unmarshal quick Tunnel|quick tunnels? (are )?(temporarily )?disabled|failed to (dial|register)|tunnel server.*error|i\/o timeout|EOF.*tunnel|couldn.?t start tunnel|tunnel creation failed|bad gateway|(?:http|status(?:_code)?|returned|code|error)\D{0,12}\b50[234]\b|\b50[234]\s+(?:bad gateway|service unavailable|gateway timeout)\b/i.test(
    text,
  );
}

function isCloudflaredRegistrationParseFailure(text: string): boolean {
  return /failed to parse quick Tunnel ID\b/i.test(text);
}

function isCloudflareTransientHttpCode(code: string): boolean {
  return ["000", "502", "503", "504"].includes(code);
}

export function getCloudflaredLogPath(
  stateRoot = resolveTunnelLifecycleStateDir(),
  _sandboxName = SANDBOX_NAME,
): string | undefined {
  // Source boundary: NemoClaw owns one gateway-scoped host-side dashboard tunnel log. If
  // that exact file is missing, this live contract classifies the invalid state
  // as `nemoclaw_no_spawn` instead of falling back to legacy per-sandbox logs,
  // because unrelated stale processes can otherwise corrupt fault attribution.
  // Remove this filesystem fallback point entirely once NemoClaw exposes
  // machine-readable tunnel diagnostics from `nemoclaw tunnel status --json`.
  const tunnelLog = path.join(stateRoot, "tunnel", "cloudflared.log");
  return fs.existsSync(tunnelLog) ? tunnelLog : undefined;
}

export function resolveTunnelLifecycleStateDir(
  homeDir?: string,
  gatewayPort = Number(TUNNEL_GATEWAY_PORT),
): string {
  return resolveNemoclawStateDir(homeDir, gatewayPort);
}

export function getCloudflaredPidPath(stateRoot = resolveTunnelLifecycleStateDir()): string {
  return path.join(stateRoot, "tunnel", "cloudflared.pid");
}

function readCloudflaredLog(): string {
  const logPath = getCloudflaredLogPath();
  if (!logPath) return "";
  return fs.readFileSync(logPath, "utf8");
}

export function classifyCloudflaredLog(
  logRoot = resolveTunnelLifecycleStateDir(),
  sandboxName = SANDBOX_NAME,
):
  | "nemoclaw_no_spawn"
  | "nemoclaw_capture_bug"
  | "nemoclaw_local"
  | "cloudflare"
  | "cloudflared_registration"
  | "unknown" {
  const logPath = getCloudflaredLogPath(logRoot, sandboxName);
  if (!logPath) return "nemoclaw_no_spawn";
  const log = fs.readFileSync(logPath, "utf8");
  if (TUNNEL_URL_PATTERN.test(log)) return "nemoclaw_capture_bug";
  if (
    /unable to reach the origin|connection refused.*127\.0\.0\.1|connection refused.*localhost|dial tcp.*127\.0\.0\.1.*refused/i.test(
      log,
    )
  ) {
    return "nemoclaw_local";
  }
  if (isCloudflareTransientText(log)) return "cloudflare";
  if (isCloudflaredRegistrationParseFailure(log)) return "cloudflared_registration";
  return "unknown";
}

function extractTunnelUrl(text: string): string | undefined {
  return text.match(TUNNEL_URL_PATTERN)?.[0];
}

function extractTunnelPid(text: string): number | undefined {
  const raw = text.match(/cloudflared\s+\(PID\s+(\d+)\)/i)?.[1];
  return raw ? Number(raw) : undefined;
}

export function publicTunnelProbeCurlArgs(tunnelUrl: string): string[] {
  // Source boundary: the public tunnel URL already came from `nemoclaw tunnel status`
  // and matched `*.trycloudflare.com`. Do not ask curl to follow redirects;
  // a 3xx response is a tunnel/output contract failure unless NemoClaw grows a
  // documented same-host redirect requirement. If that happens, replace this
  // with explicit redirect target inspection before issuing a second request.
  return ["-sS", "--max-time", "30", "-w", "\n__HTTP_CODE:%{http_code}\n", tunnelUrl];
}

export function tunnelLifecycleInstallArgs(): string[] {
  // Self-hosted runners can retain an unrelated failed onboarding session.
  // This target owns a fresh sandbox and must not resume or reject stale state
  // from an earlier job before it reaches the tunnel lifecycle under test.
  return ["install.sh", "--non-interactive", "--fresh", "--yes-i-accept-third-party-software"];
}

function parseCurlProbe(result: ShellProbeResult): CurlProbe {
  const text = result.stdout;
  const match = text.match(/\n__HTTP_CODE:(\d{3})\s*$/);
  const httpCode = match?.[1] ?? "000";
  const body = match ? text.slice(0, match.index) : text;
  return { httpCode, body, result };
}

async function bestEffortRecovery(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch {
    // Inline recovery remains best-effort so the primary E2E failure stays visible.
  }
}

function isBenignTunnelStopFailure(text: string): boolean {
  return /no active tunnel|no tunnel.*running|tunnel.*not.*running|already stopped|cloudflared.*not.*running|no cloudflared/i.test(
    text,
  );
}

export const TUNNEL_LIFECYCLE_TEST_TIMEOUT_MS = TEST_TIMEOUT_MS;

type TunnelLifecycleFixtures = Pick<
  E2ETargetFixtures,
  "artifacts" | "cleanup" | "host" | "progress" | "runtimeProvider" | "secrets"
> & {
  skip: (note?: string) => never;
};

type TunnelLifecycleCleanupHost = Pick<E2ETargetFixtures["host"], "cleanupSandbox" | "nemoclaw">;

type TunnelLifecycleCleanupRegistry = Pick<E2ETargetFixtures["cleanup"], "add" | "trackSandbox">;

export function registerTunnelLifecycleCleanup(
  cleanup: TunnelLifecycleCleanupRegistry,
  host: TunnelLifecycleCleanupHost,
): void {
  // CleanupRegistry runs callbacks in reverse registration order. Register the
  // sandbox destroy first so host `cloudflared` is stopped before the sandbox is
  // torn down on early failures. Source boundary: `nemoclaw tunnel stop` owns
  // quick-tunnel process cleanup; `cleanupSandbox` owns the Docker/OpenShell
  // sandbox and only suppresses already-missing sandboxes. Keep both callbacks
  // strict so unexpected cleanup failures surface in cleanup.json. Removal
  // condition: replace this ordering guard once NemoClaw exposes one atomic
  // machine-readable lifecycle cleanup that stops tunnels before destroying the
  // sandbox.
  if (process.env.NEMOCLAW_E2E_KEEP_SANDBOX !== "1") {
    cleanup.trackSandbox(host, SANDBOX_NAME, {
      artifactName: "cleanup-nemoclaw-destroy-tunnel-lifecycle",
      env: tunnelLifecycleCommandEnv(),
      timeoutMs: 15 * 60_000,
    });
  }
  cleanup.add("stop cloudflared quick tunnel", async () => {
    const stop = await host.nemoclaw(["tunnel", "stop"], {
      artifactName: "cleanup-tunnel-stop",
      env: tunnelLifecycleCommandEnv(),
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    if (stop.exitCode === 0) return;
    const text = resultText(stop);
    if (isBenignTunnelStopFailure(text)) return;
    throw new Error(
      `[NemoClaw fault] cleanup tunnel stop failed with exit ${stop.exitCode ?? "unknown"}: ${text}`,
    );
  });
}

export async function waitForTunnelLifecycleReady(
  {
    artifacts,
    host,
    skip,
  }: {
    artifacts: Pick<E2ETargetFixtures["artifacts"], "writeText" | "writeJson">;
    host: Pick<E2ETargetFixtures["host"], "command" | "nemoclaw">;
    skip: (note?: string) => never;
  },
  start: ShellProbeResult,
  stage: "start" | "restart",
  stateRoot = resolveTunnelLifecycleStateDir(),
): Promise<{ tunnelUrl: string; pid: number; command: ShellProbeResult }> {
  let pid = Number.NaN;
  let pidFilePresent = false;
  try {
    const rawPid = fs.readFileSync(getCloudflaredPidPath(stateRoot), "utf8").trim();
    pidFilePresent = true;
    pid = Number(rawPid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      pidFilePresent = true;
    }
    // Retain missing PID evidence through the same failure path as an exited child.
  }
  const validPid = Number.isSafeInteger(pid) && pid > 0;
  const command = validPid
    ? await host.command("ps", ["-ww", "-p", String(pid), "-o", "args="], {
        artifactName: `cloudflared-command-line-for-${stage}`,
        env: buildAvailabilityProbeEnv(),
        timeoutMs: COMMAND_TIMEOUT_MS,
      })
    : undefined;
  const targetMatches =
    command !== undefined && cloudflaredTargetsRegisteredPort(pid, command, LOCAL_DASHBOARD_PORT);
  let status: ShellProbeResult | undefined;
  for (let attempt = 1; attempt <= 15; attempt += 1) {
    status = await host.nemoclaw(["tunnel", "status"], {
      artifactName: `tunnel-status-after-${stage}-${attempt}`,
      env: tunnelLifecycleCommandEnv(),
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    const text = resultText(status);
    const tunnelUrl = extractTunnelUrl(text);
    if (
      start.exitCode === 0 &&
      command !== undefined &&
      targetMatches &&
      status.exitCode === 0 &&
      extractTunnelPid(text) === pid &&
      tunnelUrl
    ) {
      return { tunnelUrl, pid, command };
    }
    if (start.exitCode !== 0 || !targetMatches) break;
    await sleep(1_000);
  }

  const startText = resultText(start);
  const startCompletedNonZero =
    start.exitCode !== null && start.exitCode !== 0 && !start.timedOut && start.signal === null;
  const reportedStartPidRaw = startText.match(
    /(?:cloudflared started|Quick cloudflared tunnel)\s+\(PID\s+(\d+)\)/i,
  )?.[1];
  const reportedStartPid = reportedStartPidRaw ? Number(reportedStartPidRaw) : Number.NaN;
  const validReportedStartPid =
    startCompletedNonZero &&
    !pidFilePresent &&
    Number.isSafeInteger(reportedStartPid) &&
    reportedStartPid > 0;
  const probePid = validPid ? pid : validReportedStartPid ? reportedStartPid : Number.NaN;
  const finalCommand =
    Number.isSafeInteger(probePid) && probePid > 0
      ? await host.command("ps", ["-ww", "-p", String(probePid), "-o", "args="], {
          artifactName: `cloudflared-command-line-after-${stage}-failure`,
          env: buildAvailabilityProbeEnv(),
          timeoutMs: COMMAND_TIMEOUT_MS,
        })
      : undefined;
  // Capture the current invocation's log before recovery or fixture cleanup can remove evidence.
  const logPath = getCloudflaredLogPath(stateRoot);
  const log = logPath ? fs.readFileSync(logPath, "utf8") : "";
  const classification = classifyCloudflaredLog(stateRoot);
  await artifacts.writeText(
    `cloudflared-log-after-${stage}-failure.txt`,
    logPath
      ? log.split(/\r?\n/).slice(-80).join("\n")
      : "(no gateway-scoped cloudflared.log found)",
  );
  await artifacts.writeJson(`tunnel-${stage}-failure.json`, {
    start,
    pid: validPid ? pid : null,
    command,
    finalCommand,
    status,
    classification,
  });

  const inspectedProcess = command?.exitCode === 0 && command.stdout.trim().length > 0;
  const wrongTarget = inspectedProcess && !targetMatches;
  // Keep unavailable or contradictory observations as failures, rather than external skips.
  const processExited =
    finalCommand?.exitCode === 1 &&
    !finalCommand.timedOut &&
    finalCommand.signal === null &&
    finalCommand.stdout.trim() === "" &&
    finalCommand.stderr.trim() === "";
  const statusStopped =
    status?.exitCode === 0 &&
    /cloudflared\s+\((?:stale PID(?: file| \d+)?|stopped)\)/i.test(resultText(status));
  await bestEffortRecovery(() =>
    host.nemoclaw(["tunnel", "stop"], {
      artifactName: `tunnel-stop-after-${stage}-failure`,
      env: tunnelLifecycleCommandEnv(),
      timeoutMs: COMMAND_TIMEOUT_MS,
    }),
  );
  const cleanRollbackWithoutPid = validReportedStartPid && processExited;
  const cleanLocalFailureState =
    startCompletedNonZero &&
    !wrongTarget &&
    statusStopped &&
    ((validPid && processExited) || cleanRollbackWithoutPid);
  const matchedCloudflareTransient =
    classification === "cloudflare" ||
    (classification === "unknown" && isCloudflareTransientText(startText));
  const matchedRegistrationFailure =
    classification === "cloudflared_registration" ||
    (classification === "unknown" && isCloudflaredRegistrationParseFailure(startText));

  if (cleanLocalFailureState && matchedCloudflareTransient) {
    skip(`[Cloudflare fault] Quick-tunnel registration failed during tunnel ${stage}.`);
  }
  let label = "[NemoClaw fault]";
  let reason: string;
  if (cleanLocalFailureState && matchedRegistrationFailure) {
    const detail =
      startText ||
      log
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .at(-1) ||
      "no detail";
    label = "[Cloudflared registration failure]";
    reason = `Quick-tunnel registration failed during tunnel ${stage} (exit ${String(start.exitCode)}); upstream response, service, or cloudflared client parsing cause is unconfirmed: ${detail}`;
  } else if (cleanLocalFailureState && classification === "unknown") {
    const detail = startText || (status ? resultText(status) : "unavailable");
    label = "[Unresolved tunnel failure]";
    reason = `tunnel ${stage} failed with exit ${String(start.exitCode)} and an unclassified cloudflared failure; cause is unresolved: ${detail}`;
  } else if (wrongTarget) {
    reason = `cloudflared PID ${String(pid)} does not target the registered dashboard port ${LOCAL_DASHBOARD_PORT}`;
  } else if (start.exitCode !== 0) {
    reason = `tunnel ${stage} failed with exit ${start.exitCode ?? "unknown"}: ${startText}`;
  } else if (classification === "nemoclaw_capture_bug" && targetMatches) {
    reason =
      "cloudflared.log has a trycloudflare URL but tunnel status did not confirm its PID and URL";
  } else if (classification === "nemoclaw_local") {
    reason = `cloudflared.log reports it cannot reach localhost:${LOCAL_DASHBOARD_PORT}`;
  } else {
    reason = `tunnel ${stage} did not confirm a live process and public URL; exit ${start.exitCode ?? "unknown"}; classification ${classification}; status: ${status ? resultText(status) : "unavailable"}`;
  }
  throw new Error(`${label} ${reason}`);
}

export async function runTunnelLifecycleContract({
  artifacts,
  cleanup,
  host,
  progress,
  runtimeProvider,
  secrets,
  skip,
}: TunnelLifecycleFixtures): Promise<void> {
  assertTestOwnedSandboxName();
  const hosted = requireHostedInferenceConfig(secrets);
  const apiKey = hosted.apiKey;

  await artifacts.writeJson("contract.json", {
    sandboxName: SANDBOX_NAME,
    localDashboardPort: LOCAL_DASHBOARD_PORT,
    gatewayName: TUNNEL_GATEWAY_NAME,
    gatewayPort: TUNNEL_GATEWAY_PORT,
    preservedBoundaries: [
      "real Docker/OpenShell OpenClaw sandbox onboarding",
      "host cloudflared binary and quick-tunnel registration",
      "recorded cloudflared process targets the registered dashboard port",
      "nemoclaw tunnel start/status/stop CLI commands",
      "local dashboard origin readiness before tunnel attribution",
      "public trycloudflare HTTP probe with dashboard marker assertion",
      "tunnel stop preserves the Ready sandbox and its working OpenClaw gateway",
      "sandbox destroy preserves host cloudflared ownership and status",
      "cloudflared.log classification for NemoClaw-vs-Cloudflare failures",
    ],
    inferenceCredential: hosted.contractLabel,
  });

  registerTunnelLifecycleCleanup(cleanup, host);

  await runtimeProvider.requireAvailable({
    artifactName: "prereq-docker-info-tunnel-lifecycle",
    scenarioLabel: "tunnel lifecycle",
  });

  const cloudflared = await host.command("cloudflared", ["--version"], {
    artifactName: "prereq-cloudflared-version",
    env: buildAvailabilityProbeEnv(),
    timeoutMs: 30_000,
  });
  if (cloudflared.exitCode !== 0) {
    if (process.env.GITHUB_ACTIONS === "true") {
      throw new Error(
        `cloudflared is required for tunnel lifecycle E2E: ${resultText(cloudflared)}`,
      );
    }
    skip("cloudflared is required for tunnel lifecycle E2E");
  }

  progress.phase("onboard the OpenClaw tunnel sandbox");
  await host.bestEffortCleanupSandbox(SANDBOX_NAME, {
    artifactName: "pre-cleanup-nemoclaw-destroy-tunnel-lifecycle",
    env: tunnelLifecycleCommandEnv(),
    timeoutMs: 15 * 60_000,
  });

  progress.phase("register the non-default dashboard port");
  const install = await host.command("bash", tunnelLifecycleInstallArgs(), {
    artifactName: "install-sh-tunnel-lifecycle",
    cwd: REPO_ROOT,
    env: tunnelLifecycleCommandEnv({
      ...hosted.env,
      NVIDIA_INFERENCE_API_KEY: apiKey,
      NEMOCLAW_DASHBOARD_PORT: LOCAL_DASHBOARD_PORT,
      NEMOCLAW_E2E_USE_HOSTED_INFERENCE: "1",
    }),
    redactionValues: [apiKey],
    timeoutMs: ONBOARD_TIMEOUT_MS,
  });
  expect(install.exitCode, resultText(install)).toBe(0);
  await host.expectListed(SANDBOX_NAME, {
    artifactName: "post-install-nemoclaw-list",
    env: tunnelLifecycleCommandEnv(),
  });

  progress.phase("wait for the local dashboard origin");
  let localReady = false;
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    const local = await host.command(
      "curl",
      [
        "-sS",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code}",
        "--max-time",
        "5",
        `http://localhost:${LOCAL_DASHBOARD_PORT}/`,
      ],
      {
        artifactName: `local-dashboard-ready-${attempt}`,
        env: buildAvailabilityProbeEnv(),
        timeoutMs: 10_000,
      },
    );
    const code = local.stdout.trim() || "000";
    if (code !== "000") {
      localReady = true;
      break;
    }
    await sleep(1_000);
  }
  expect(
    localReady,
    `[NemoClaw fault] Local OpenClaw dashboard not reachable on localhost:${LOCAL_DASHBOARD_PORT} after 30s; tunnel cannot proxy a dead origin.`,
  ).toBe(true);

  progress.phase("start the quick tunnel and discover its URL");
  const start = await host.nemoclaw(["tunnel", "start"], {
    artifactName: "tunnel-start",
    env: tunnelLifecycleCommandEnv(),
    timeoutMs: 90_000,
  });
  progress.phase("verify cloudflared targets the registered dashboard port");
  const { tunnelUrl, command: cloudflaredCommand } = await waitForTunnelLifecycleReady(
    { artifacts, host, skip },
    start,
    "start",
  );

  progress.phase("probe public tunnel reachability");
  let lastPublicProbe: CurlProbe | undefined;
  let backoffMs = 2_000;
  for (let attempt = 1; attempt <= 15; attempt += 1) {
    const probe = parseCurlProbe(
      await host.command("curl", publicTunnelProbeCurlArgs(tunnelUrl), {
        artifactName: `public-tunnel-probe-${attempt}`,
        env: buildAvailabilityProbeEnv(),
        timeoutMs: 35_000,
      }),
    );
    lastPublicProbe = probe;
    if (probe.httpCode === "200") break;

    const local = await host.command(
      "curl",
      [
        "-sS",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code}",
        "--max-time",
        "5",
        `http://localhost:${LOCAL_DASHBOARD_PORT}/`,
      ],
      {
        artifactName: `local-dashboard-recheck-${attempt}`,
        env: buildAvailabilityProbeEnv(),
        timeoutMs: 10_000,
      },
    );
    const localCode = local.stdout.trim() || "000";
    if (localCode === "000") {
      throw new Error(
        `[NemoClaw fault] Tunnel returned ${probe.httpCode} and local dashboard regressed during retry loop; likely sandbox/dashboard crash, not Cloudflare.`,
      );
    }
    await sleep(backoffMs);
    backoffMs = Math.min(backoffMs * 2, 30_000);
  }

  // The bounded loop always executes at least once.
  if (lastPublicProbe!.httpCode !== "200") {
    if (
      isCloudflareTransientHttpCode(lastPublicProbe!.httpCode) ||
      isCloudflareTransientText(lastPublicProbe!.body) ||
      isCloudflareTransientText(readCloudflaredLog())
    ) {
      skip(
        `[Cloudflare fault] Tunnel URL never became reachable while local stayed healthy; last HTTP status ${lastPublicProbe!.httpCode}.`,
      );
    }
    throw new Error(
      `[NemoClaw fault] Tunnel returned unexpected HTTP ${lastPublicProbe!.httpCode} while local stayed healthy; body prefix: ${lastPublicProbe!.body.slice(0, 200)}`,
    );
  }
  expect(
    DASHBOARD_MARKER_PATTERN.test(lastPublicProbe!.body),
    `Public tunnel must serve OpenClaw; ps exit ${cloudflaredCommand.exitCode}: ${cloudflaredCommand.stdout.trim()} ${resultText(cloudflaredCommand)}`,
  ).toBe(true);

  progress.phase("stop the tunnel and confirm status removal");
  const stop = await host.nemoclaw(["tunnel", "stop"], {
    artifactName: "tunnel-stop",
    env: tunnelLifecycleCommandEnv(),
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  expect(stop.exitCode, resultText(stop)).toBe(0);
  let postStopUrl: string | undefined = "status unreadable";
  let statusReadable = false;
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const status = await host.nemoclaw(["tunnel", "status"], {
      artifactName: `status-after-tunnel-stop-${attempt}`,
      env: tunnelLifecycleCommandEnv(),
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    if (status.exitCode !== 0) {
      await sleep(1_000);
      continue;
    }
    statusReadable = true;
    postStopUrl = extractTunnelUrl(resultText(status));
    if (!postStopUrl) break;
    await sleep(1_000);
  }
  expect(
    postStopUrl,
    statusReadable
      ? "tunnel URL must be absent after nemoclaw tunnel stop"
      : "nemoclaw tunnel status must be readable after tunnel stop",
  ).toBeUndefined();

  progress.phase("verify the sandbox survives tunnel stop");
  // The gateway is the native sandbox's main process. Observe beyond the delayed
  // Error transition from #14321 before any connect command can attempt recovery.
  for (let observation = 0; observation < 5; observation += 1) {
    if (observation > 0) await sleep(15_000);
    const inventory = await host.command(
      host.openshellCommandPath,
      ["--gateway", TUNNEL_GATEWAY_NAME, "sandbox", "list"],
      {
        artifactName: `sandbox-after-tunnel-stop-${observation}`,
        env: tunnelLifecycleCommandEnv(),
        timeoutMs: COMMAND_TIMEOUT_MS,
      },
    );
    expect(tunnelSandboxObservation(inventory, SANDBOX_NAME), resultText(inventory)).toEqual({
      exitCode: 0,
      phases: ["Ready"],
    });
  }
  const probe = await host.nemoclaw([SANDBOX_NAME, "connect", "--probe-only"], {
    artifactName: "gateway-after-tunnel-stop",
    env: tunnelLifecycleCommandEnv(),
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  expect(probe.exitCode, resultText(probe)).toBe(0);

  progress.phase("restart the tunnel before sandbox destruction");
  const restart = await host.nemoclaw(["tunnel", "start"], {
    artifactName: "tunnel-restart-before-destroy",
    env: tunnelLifecycleCommandEnv(),
    timeoutMs: 90_000,
  });
  const { pid: tunnelPid, tunnelUrl: restartedUrl } = await waitForTunnelLifecycleReady(
    { artifacts, host, skip },
    restart,
    "restart",
  );

  progress.phase("destroy the sandbox without stopping the host tunnel");
  const destroy = await host.nemoclaw([SANDBOX_NAME, "destroy", "--no-cleanup-gateway"], {
    artifactName: "destroy-with-active-tunnel",
    env: tunnelLifecycleCommandEnv(),
    timeoutMs: 15 * 60_000,
  });
  expect(destroy.exitCode, resultText(destroy)).toBe(0);

  const statusAfterDestroy = await host.nemoclaw(["tunnel", "status"], {
    artifactName: "tunnel-status-after-sandbox-destroy",
    env: tunnelLifecycleCommandEnv(),
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  const statusAfterDestroyText = resultText(statusAfterDestroy);
  expect(
    extractTunnelPid(statusAfterDestroyText) === tunnelPid &&
      extractTunnelUrl(statusAfterDestroyText) === restartedUrl,
    "destroy must preserve the managed cloudflared PID and public URL",
  ).toBe(true);
}
