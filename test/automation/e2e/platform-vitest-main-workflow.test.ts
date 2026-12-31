// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  FULL_E2E_STANDARD_PROFILE_POST_TEST_MINUTES,
  FULL_E2E_TEST_TIMEOUT_MINUTES,
} from "../../../tools/e2e/full-e2e-timeout-contract.mts";

import {
  readRepoText,
  readYaml,
  type Workflow,
  type WorkflowJob,
  type WorkflowStep,
} from "../../helpers/e2e-workflow-contract";

const WORKFLOW_PATH = ".github/workflows/platform-vitest-main.yaml";
const WSL_HELPER_PATH = "tools/wsl/ci-helper.ps1";
const REVIEWED_NPM_CONFIG_PATH = "ci/reviewed-npm-audit.json";
const workflow = readYaml<
  Workflow & {
    concurrency: { group: string; queue: "max"; "cancel-in-progress": boolean };
    on: { push: { branches: string[]; "paths-ignore": string[] } };
    permissions: Record<string, string>;
  }
>(WORKFLOW_PATH);
const wslHelperSource = readRepoText(WSL_HELPER_PATH);
const reviewedNpmConfig = JSON.parse(readRepoText(REVIEWED_NPM_CONFIG_PATH)) as {
  nodeVersion: string;
  npmIntegrity: string;
  npmVersion: string;
};

function job(name: string): WorkflowJob {
  const candidate = workflow.jobs[name];
  expect(candidate, `missing ${name} job`).toBeDefined();
  return candidate;
}

function step(jobName: string, name: string): WorkflowStep {
  const candidate = job(jobName).steps?.find((entry) => entry.name === name);
  expect(candidate, `missing ${jobName} step ${name}`).toBeDefined();
  return candidate!;
}

describe("platform evidence workflow", () => {
  // source-shape-contract: compatibility -- Exact concurrency settings preserve distinct main commit evidence without overlapping platform runs
  it("preserves distinct main-commit evidence in a serialized queue", () => {
    expect(workflow.concurrency).toEqual({
      group: "platform-evidence-${{ github.ref }}",
      queue: "max",
      "cancel-in-progress": false,
    });
  });

  // source-shape-contract: security -- Main only execution and exact workflow permissions keep package credentials out of candidate controlled runs
  it("grants only the read access needed to install reviewed dependencies", () => {
    expect(Object.keys(workflow.on)).toEqual(["push"]);
    expect(workflow.on.push.branches).toEqual(["main", "v0"]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(
      Object.entries(workflow.jobs)
        .filter(([, workflowJob]) => workflowJob.permissions !== undefined)
        .map(([name, workflowJob]) => [name, workflowJob.permissions]),
    ).toEqual([
      ["macos-vitest", { contents: "read", packages: "read" }],
      ["macos-live-e2e", { contents: "read", packages: "read" }],
      ["wsl-vitest", { contents: "read", packages: "read" }],
    ]);
    expect(JSON.stringify(workflow)).not.toContain("sdk-artifact-run-id");
    expect(JSON.stringify(workflow)).not.toContain("actions/download-artifact");
  });

  // source-shape-contract: security -- The WSL boundary must embed the integrity-bound Node and npm bootstrap because it cannot import the TypeScript identity helper
  it("uses the reviewed Node and npm identities for the WSL build and test lane", () => {
    expect(wslHelperSource).toContain(`node_version="${reviewedNpmConfig.nodeVersion}"`);
    expect(wslHelperSource).toContain(`npm_version="${reviewedNpmConfig.npmVersion}"`);
    expect(wslHelperSource).toContain(`expected_npm_integrity="${reviewedNpmConfig.npmIntegrity}"`);
    expect(wslHelperSource).toContain('npm install --global "$npm_archive"');
    const integrityCheckIndex = wslHelperSource.indexOf('test "$actual_npm_integrity"');
    expect(integrityCheckIndex).toBeGreaterThanOrEqual(0);
    expect(integrityCheckIndex).toBeLessThan(
      wslHelperSource.indexOf('npm install --global "$npm_archive"'),
    );
    expect(wslHelperSource).toContain('test "$(npm --version)" = "$npm_version"');
    expect(step("wsl-vitest", "Install reviewed Node.js and npm in WSL").run).toContain(
      "Install-WslNode",
    );
  });

  it("marks the container checkout safe before generating build identity", () => {
    const run = step("ubuntu-2604-contract", "Build CLI").run ?? "";
    expect(run).toContain('git config --global --add safe.directory "$GITHUB_WORKSPACE"');
    expect(run).toContain('test "$(git rev-parse --verify HEAD)" = "$GITHUB_SHA"');
    expect(run.indexOf("safe.directory")).toBeLessThan(run.indexOf("npm run build:cli"));
  });
  it("limits credentialed WSL E2E to the first main-branch shard", () => {
    const live = step("wsl-vitest", "Run WSL live E2E");
    const detection = step("wsl-vitest", "Detect Docker availability in WSL");
    expect(live.if).toContain("matrix.shard == 1");
    expect(live.if).toContain("steps.wsl_docker.outputs.docker_ok == 'true'");
    expect(live.if).toContain("(github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0')");
    expect(live.env).toMatchObject({
      GITHUB_TOKEN: "${{ github.token }}",
      NVIDIA_INFERENCE_API_KEY: "${{ secrets.OPENROUTER_API_KEY }}",
      NEMOCLAW_ENDPOINT_URL: "https://openrouter.ai/api/v1",
      NEMOCLAW_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
      NEMOCLAW_COMPAT_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
    });
    expect(live.run).toContain("export NEMOCLAW_ENDPOINT_URL=");
    expect(live.run).toContain("export NEMOCLAW_MODEL=");
    expect(live.run).toContain("export NEMOCLAW_COMPAT_MODEL=");
    expect(detection.run).toContain("-User $env:WSL_TEST_USER");
    expect(live.run).toContain("-User $env:WSL_TEST_USER");
    expect(live.run).toContain('test "`$(git rev-parse HEAD)" = "$env:GITHUB_SHA"');
  });

  // source-shape-contract: compatibility -- The WSL job budget must contain its selected serial live tests and cleanup without terminating evidence upload
  it("budgets WSL shard 1 for serial live tests, cleanup and evidence upload", () => {
    expect(job("wsl-vitest")["timeout-minutes"]).toBe("${{ matrix.timeout_minutes }}");
    const shards = job("wsl-vitest").strategy?.matrix?.include as Array<{
      shard: number;
      timeout_minutes: number;
    }>;
    const firstShard = shards.find((entry) => entry.shard === 1)!;
    // Reserve time for shard-1 root contracts, runtime startup and live-evidence upload.
    const shardOneReserveMinutes = 30;
    const nonLiveMinutes = Math.max(
      ...shards.filter((entry) => entry.shard !== 1).map((entry) => entry.timeout_minutes),
    );
    const dashboardSource = readRepoText("test/e2e/live/dashboard-remote-bind.test.ts");
    const dashboardMinutes = Number(
      dashboardSource.match(/const TEST_TIMEOUT_MS = (\d+) \* 60_000;/u)?.[1],
    );
    expect(dashboardMinutes).toBeGreaterThan(0);
    expect(step("wsl-vitest", "Run WSL live E2E").run).toContain(
      "dashboard-remote-bind.test.ts -t hermes",
    );
    expect(firstShard.timeout_minutes).toBeGreaterThanOrEqual(
      nonLiveMinutes +
        FULL_E2E_TEST_TIMEOUT_MINUTES +
        dashboardMinutes +
        2 * FULL_E2E_STANDARD_PROFILE_POST_TEST_MINUTES +
        shardOneReserveMinutes,
    );
  });

  it("runs Hermes remote-dashboard isolation before and after restart on WSL", () => {
    const live = step("wsl-vitest", "Run WSL live E2E");
    const command = live.run
      ?.split("\n")
      .find((line) => line.includes("test/e2e/live/dashboard-remote-bind.test.ts"))
      ?.split(" || ")[0];
    expect(command).toBeDefined();
    const result = spawnSync(
      "bash",
      [
        "-c",
        `
      dashboardArtifacts='wsl-evidence'
      npx() {
        printf '%s\n' "$E2E_ARTIFACT_DIR" "$NEMOCLAW_E2E_DASHBOARD_REMOTE_BIND" "$@"
        return 19
      }
      ${command}
    `,
      ],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(19);
    expect(result.stdout.trim().split("\n")).toEqual([
      "wsl-evidence",
      "1",
      "vitest",
      "run",
      "--project",
      "e2e-live",
      "test/e2e/live/dashboard-remote-bind.test.ts",
      "-t",
      "hermes",
      "--silent=false",
      "--reporter=default",
    ]);
  });
  it.each([
    [0, 0],
    [17, 0],
    [0, 19],
    [17, 19],
  ])(
    "runs both WSL suites and preserves failure for full=%s and dashboard=%s",
    (fullStatus, dashboardStatus) => {
      const run = step("wsl-vitest", "Run WSL live E2E").run ?? "";
      const script = run.match(/\$script = @"\n([\s\S]*?)\n"@/u)?.[1];
      expect(script).toBeDefined();
      const workspace = mkdtempSync(path.join(os.tmpdir(), "wsl-native-docker-"));
      try {
        const shell = script!
          .replaceAll("$workdir", '"$TEST_WORKSPACE"')
          .replaceAll("$exports", "")
          .replaceAll("$dashboardArtifacts", '"$TEST_WORKSPACE/dashboard"')
          .replaceAll("$env:GITHUB_SHA", "test-revision")
          .replaceAll("`", "");
        const result = spawnSync(
          "bash",
          [
            "-c",
            `
          git() { echo test-revision; }
          docker() { echo Ubuntu; }
          python3() { return 42; }
          npx() {
            case "$*" in
              *full-e2e.test.ts*) echo full-e2e; return "$TEST_FULL_STATUS" ;;
              *dashboard-remote-bind.test.ts*) echo dashboard; return "$TEST_DASHBOARD_STATUS" ;;
              *) echo 'Native Docker has no IPv6-only host alias' >&2; return 42 ;;
            esac
          }
          ${shell}
        `,
          ],
          {
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              TEST_WORKSPACE: workspace,
              TEST_FULL_STATUS: String(fullStatus),
              TEST_DASHBOARD_STATUS: String(dashboardStatus),
            },
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(fullStatus || dashboardStatus);
        expect(result.stdout.trim().split("\n")).toEqual(["full-e2e", "dashboard"]);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  );

  it("keeps credentialed macOS E2E independent from non-live shard failures", () => {
    const nonLive = job("macos-vitest");
    const liveJob = job("macos-live-e2e");
    const live = step("macos-live-e2e", "Run macOS live E2E");
    const installOpenShell = step("macos-live-e2e", "Install pinned OpenShell");
    expect(nonLive.steps).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Run macOS live E2E" })]),
    );
    expect(liveJob.needs).toBeUndefined();
    expect(liveJob["timeout-minutes"]).toBe(150);
    expect(liveJob.if).toContain(
      "(github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0')",
    );
    expect(JSON.stringify(liveJob)).not.toContain("brew install");
    expect(live.env).toHaveProperty("NEMOCLAW_RUN_LIVE_E2E", "1");
    expect(installOpenShell.run).toContain("scripts/install-openshell.sh");
    expect(live.if).toContain("steps.macos_docker.outputs.docker_ok == 'true'");
    expect(live.env).toMatchObject({
      GITHUB_TOKEN: "${{ github.token }}",
      NVIDIA_INFERENCE_API_KEY: "${{ secrets.OPENROUTER_API_KEY }}",
      NEMOCLAW_ENDPOINT_URL: "https://openrouter.ai/api/v1",
      NEMOCLAW_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
      NEMOCLAW_COMPAT_MODEL: "nvidia/nemotron-3-ultra-550b-a55b",
    });
  });

  it("verifies GNU tar without replacing the native macOS tar", () => {
    const install = step("macos-vitest", "Install macOS test dependencies").run ?? "";
    const vitest = step("macos-vitest", "Run full Vitest suite on macOS").run ?? "";
    expect(install).toContain('test -x "$(command -v gtar)"');
    expect(install.indexOf('test -x "$(command -v gtar)"')).toBeLessThan(
      install.indexOf("brew install"),
    );
    expect(install).not.toContain('ln -s "$(command -v gtar)"');
    expect(install).not.toContain('"$RUNNER_TEMP/nemoclaw-bin"');
    expect(install).not.toMatch(/brew install[^\n]*(?:docker|gnu-tar|iproute2mac|podman)/u);
    expect(vitest).toContain('ln -s "$(command -v gtar)" "$RUNNER_TEMP/nemoclaw-vitest-bin/tar"');
    expect(vitest).toContain('PATH="$RUNNER_TEMP/nemoclaw-vitest-bin:$PATH"');
    expect(vitest).not.toContain("GITHUB_PATH");
  });

  // source-shape-contract: compatibility -- Exact WSL workflow ordering stops the runtime for hermetic tests before main only startup
  it("installs container clients before Vitest but starts Docker only afterward", () => {
    const steps = job("wsl-vitest").steps ?? [];
    const install = step("wsl-vitest", "Install Ubuntu dependencies").run ?? "";
    const stopped =
      step("wsl-vitest", "Stop WSL container runtime before non-live tests").run ?? "";
    const runtime = step("wsl-vitest", "Start the WSL container runtime").run ?? "";
    const suite = step("wsl-vitest", "Run full Vitest suite in WSL").run ?? "";
    const installIndex = steps.findIndex((entry) => entry.name === "Install Ubuntu dependencies");
    const stoppedIndex = steps.findIndex(
      (entry) => entry.name === "Stop WSL container runtime before non-live tests",
    );
    const runtimeIndex = steps.findIndex(
      (entry) => entry.name === "Start the WSL container runtime",
    );
    const suiteIndex = steps.findIndex((entry) => entry.name === "Run full Vitest suite in WSL");
    const detectionIndex = steps.findIndex(
      (entry) => entry.name === "Detect Docker availability in WSL",
    );
    const liveIndex = steps.findIndex((entry) => entry.name === "Run WSL live E2E");
    expect(install).toContain("'docker.io'");
    expect(install).toContain("'gcc'");
    expect(install).toContain("'libc6-dev'");
    expect(install).toContain("'podman'");
    expect(install).toContain("'procps'");
    expect(install).toContain("'iproute2'");
    expect(install).toContain("'zip'");
    expect(install).toContain("'gnu-coreutils'");
    expect(install).not.toContain("service docker start");
    expect(stopped).toContain("Stop-WslContainerRuntime -Distro $env:WSL_DISTRO");
    expect(suite).toContain("$runtimeCheck = Get-WslContainerRuntimeUnavailableScript");
    expect(suite).toContain("$runtimeCheck\nnpx vitest run");
    expect(runtime).not.toContain("Install-WslUbuntuDependencies");
    expect(runtime).toContain("Start-WslContainerRuntime -Distro $env:WSL_DISTRO");
    expect(runtime).toContain("podman --version");
    expect(runtime).toContain("ip -Version");
    expect(step("wsl-vitest", "Resolve workspace paths for WSL").run).toContain(
      "-WorkdirPrefix '/home/nemoclaw-ci/nemoclaw-wsl-vitest'",
    );
    expect(step("wsl-vitest", "Start the WSL container runtime").if).toBe(
      "${{ matrix.shard == 1 && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0') }}",
    );
    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(stoppedIndex).toBeGreaterThanOrEqual(0);
    expect(runtimeIndex).toBeGreaterThanOrEqual(0);
    expect(suiteIndex).toBeGreaterThanOrEqual(0);
    expect(detectionIndex).toBeGreaterThanOrEqual(0);
    expect(liveIndex).toBeGreaterThanOrEqual(0);
    expect(stoppedIndex).toBeGreaterThan(installIndex);
    expect(stoppedIndex).toBeLessThan(suiteIndex);
    expect(runtimeIndex).toBeGreaterThan(suiteIndex);
    expect(detectionIndex).toBeGreaterThan(runtimeIndex);
    expect(liveIndex).toBeGreaterThan(detectionIndex);
  });

  it("uses one native WSL npm cache for installation and package-contract tests", () => {
    const install = step("wsl-vitest", "Install dependencies and build in WSL").run ?? "";
    const vitest = step("wsl-vitest", "Run full Vitest suite in WSL").run ?? "";
    expect(install).toContain('export NPM_CONFIG_CACHE="`$HOME/.npm"');
    expect(vitest).toContain('export NPM_CONFIG_CACHE="`$HOME/.npm"');
  });

  const liveOnlyEnvironment = {
    NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
    NEMOCLAW_NON_INTERACTIVE: "1",
    NEMOCLAW_RECREATE_SANDBOX: "1",
    NEMOCLAW_SANDBOX_NAME: "e2e-wsl",
  };

  it.each(Object.entries(liveOnlyEnvironment))(
    "scopes WSL %s to the credentialed live step",
    (key, value) => {
      const wsl = job("wsl-vitest");
      const live = step("wsl-vitest", "Run WSL live E2E");
      expect(wsl.env).not.toHaveProperty(key);
      const leakedSteps = (wsl.steps ?? [])
        .filter((entry) => entry.name !== "Run WSL live E2E")
        .filter((entry) => Object.hasOwn(entry.env ?? {}, key) || entry.run?.includes(key));
      expect(leakedSteps).toEqual([]);
      expect(live.env).toHaveProperty(key, value);
    },
  );

  it.each([
    { jobName: "macos-vitest", stepName: "Install dependencies" },
    { jobName: "macos-live-e2e", stepName: "Install dependencies" },
    { jobName: "wsl-vitest", stepName: "Install dependencies and build in WSL" },
  ])(
    "limits the package credential to trusted $jobName dependency installation",
    ({ jobName, stepName }) => {
      const install = step(jobName, stepName);
      expect(install.env).toEqual({ NODE_AUTH_TOKEN: "${{ github.token }}" });
      expect(install.run).toContain(".github/actions/ci-install-dependencies.sh");
    },
  );

  it("removes the package credential before the WSL build", () => {
    const install = step("wsl-vitest", "Install dependencies and build in WSL");
    const run = install.run ?? "";
    const unsetIndex = run.indexOf("unset NODE_AUTH_TOKEN");
    const buildIndex = run.indexOf("npm run build:cli");
    expect(unsetIndex).toBeGreaterThanOrEqual(0);
    expect(buildIndex).toBeGreaterThanOrEqual(0);
    expect(unsetIndex).toBeLessThan(buildIndex);
  });
});
