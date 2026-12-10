// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end regression for #5954: a `channels start`/rebuild that shares a
 * messaging credential with another sandbox must abort BEFORE backup/delete,
 * leaving the original sandbox intact — not destroy it first and then fail to
 * recreate, which left the sandbox permanently lost.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nativeProviderRebuildScenario } from "../../../src/lib/actions/sandbox/rebuild-flow-test-fixtures";
import { makeFakeCurlScript } from "../../../src/lib/inference/onboard-probes-curl-harness";

const REPO_ROOT = path.join(import.meta.dirname, "../../..");
const NODE_BIN = path.dirname(process.execPath);
const tmpFixtures: string[] = [];
const nativeInference = nativeProviderRebuildScenario(false);

afterEach(() => {
  tmpFixtures.splice(0).forEach((dir) => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
});

// A minimal valid SandboxMessagingPlan with one active Teams channel and a
// credential binding carrying a hash — staging preserves credentialBindings
// verbatim, so a shared hash across two sandboxes is a "matching-token"
// conflict.
function teamsPlan(sandboxName: string, credentialHash: string, webhookPort?: number) {
  return {
    schemaVersion: 1,
    sandboxName,
    agent: "openclaw",
    workflow: "onboard",
    channels: [
      {
        channelId: "teams",
        displayName: "teams",
        authMode: "token-paste",
        active: true,
        selected: true,
        configured: true,
        disabled: false,
        inputs:
          webhookPort === undefined
            ? []
            : [
                {
                  channelId: "teams",
                  inputId: "webhookPort",
                  kind: "config",
                  required: false,
                  sourceEnv: "MSTEAMS_PORT",
                  statePath: "teamsConfig.webhookPort",
                  value: String(webhookPort),
                },
              ],
        hooks:
          webhookPort === undefined
            ? []
            : [
                {
                  id: "teams-host-forward-port-conflict",
                  phase: "pre-enable",
                  handler: "teams.hostForwardPortConflict",
                  inputs: ["webhookPort"],
                  onFailure: "abort",
                },
              ],
        ...(webhookPort === undefined
          ? {}
          : {
              hostForward: {
                channelId: "teams",
                port: webhookPort,
                label: "Microsoft Teams webhook",
              },
            }),
      },
    ],
    disabledChannels: [],
    credentialBindings: [
      {
        channelId: "teams",
        providerEnvKey: "MSTEAMS_APP_PASSWORD",
        credentialAvailable: true,
        credentialHash,
      },
    ],
    networkPolicy: { presets: [], entries: [] },
    agentRender: [],
    buildSteps: [],
    stateUpdates: [],
    healthChecks: [],
  };
}

function completeSession(sandboxName: string) {
  const step = { status: "complete", startedAt: null, completedAt: null, error: null };
  return {
    version: 1,
    sessionId: "s",
    resumable: true,
    status: "complete",
    mode: "interactive",
    startedAt: "2026-01-01",
    updatedAt: "2026-01-01",
    lastStepStarted: null,
    lastCompletedStep: "policies",
    failure: null,
    agent: null,
    sandboxName,
    provider: nativeInference.overrides.sandboxEntry.provider,
    model: "meta/llama-3.3-70b-instruct",
    endpointUrl: null,
    credentialEnv: nativeInference.overrides.sandboxEntry.credentialEnv,
    hermesAuthMethod: null,
    preferredInferenceApi: null,
    nimContainer: null,
    webSearchConfig: null,
    messagingPlan: null,
    metadata: { gatewayName: "nemoclaw", fromDockerfile: null },
    steps: {
      preflight: step,
      gateway: step,
      sandbox: step,
      provider_selection: step,
      inference: step,
      openclaw: step,
      agent_setup: { status: "pending", startedAt: null, completedAt: null, error: null },
    },
  };
}

// Build a HOME where `my-assistant` and `hermes` both hold the same Teams
// credential (matching hash). Rebuilding `my-assistant` must detect the
// conflict against `hermes` before touching anything destructive.
function createConflictFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-5954-"));
  tmpFixtures.push(tmpDir);
  const nemoclawDir = path.join(tmpDir, ".nemoclaw");
  const forwardListMarker = path.join(tmpDir, "forward-list-called");
  const sandboxDeleteMarker = path.join(tmpDir, "sandbox-delete-called");
  fs.mkdirSync(nemoclawDir, { recursive: true, mode: 0o700 });

  // Credential validation must succeed before this fixture reaches messaging conflicts.
  fs.writeFileSync(
    path.join(tmpDir, "curl"),
    makeFakeCurlScript(`
printf '%s' '{"choices":[{"message":{"role":"assistant","content":"OK"}}]}' > "$outfile"
printf '200'
`),
    { mode: 0o755 },
  );

  const sandboxEntry = (name: string) => ({
    name,
    ...nativeInference.overrides.sandboxEntry,
    model: "meta/llama-3.3-70b-instruct",
    gpuEnabled: false,
    sandboxGpuMode: "0",
    gatewayName: "nemoclaw",
    gatewayPort: 8080,
    dashboardPort: 18789,
    fromDockerfile: null,
    agent: null,
    messaging: { schemaVersion: 1, plan: teamsPlan(name, "shared-teams-hash") },
  });

  fs.writeFileSync(
    path.join(nemoclawDir, "sandboxes.json"),
    JSON.stringify({
      defaultSandbox: "my-assistant",
      sandboxes: {
        "my-assistant": sandboxEntry("my-assistant"),
        hermes: sandboxEntry("hermes"),
      },
    }),
    { mode: 0o600 },
  );

  fs.writeFileSync(
    path.join(nemoclawDir, "onboard-session.json"),
    JSON.stringify(completeSession("my-assistant")),
    { mode: 0o600 },
  );

  const sshConfig = [
    "Host openshell-my-assistant",
    "  HostName 127.0.0.1",
    "  Port 2222",
    "  User sandbox",
    "  StrictHostKeyChecking no",
    "  UserKnownHostsFile /dev/null",
  ].join("\\n");

  fs.writeFileSync(
    path.join(tmpDir, "openshell"),
    `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === "-V" || a[0] === "--version") { process.stdout.write("openshell 0.1.11\\n"); process.exit(0); }
if (a[0]==="sandbox" && a[1]==="list")       { process.stdout.write("my-assistant\\n"); process.exit(0); }
if (a[0]==="sandbox" && a[1]==="ssh-config") { process.stdout.write("${sshConfig}\\n"); process.exit(0); }
if (a[0]==="sandbox" && a[1]==="delete") {
  require("node:fs").writeFileSync(${JSON.stringify(sandboxDeleteMarker)}, "called", { mode: 0o600 });
  process.stderr.write("openshell delete must not run before the conflict preflight\\n");
  process.exit(17);
}
if (a[0]==="status")                         { process.stdout.write("Status: Connected\\nGateway: nemoclaw\\n"); process.exit(0); }
if (a[0]==="gateway" && a[1]==="info")       { process.stdout.write("Gateway: nemoclaw\\n"); process.exit(0); }
if (a[0]==="gateway" && a[1]==="select")     { process.exit(0); }
if (a[0]==="inference" && a[1]==="get")      { process.stdout.write('{"provider":"nvidia-nim","model":"meta/llama-3.3-70b-instruct"}\\n'); process.exit(0); }
if (a[0]==="inference")                      { process.exit(0); }
if (a[0]==="provider" && a[1]==="get")       { process.stdout.write(${JSON.stringify(nativeInference.overrides.runOpenshell(["provider", "get"])!.stdout)}); process.exit(0); }
if (a[0]==="provider" && a[1]==="list")      { process.stdout.write(${JSON.stringify(nativeInference.overrides.runOpenshell(["provider", "list"])!.stdout)}); process.exit(0); }
if (a[0]==="provider")                       { process.exit(0); }
if (a.some((value, index) => value === "forward" && a[index + 1] === "list")) {
  require("node:fs").writeFileSync(${JSON.stringify(forwardListMarker)}, "called", { mode: 0o600 });
  process.stderr.write("forward ownership lookup unavailable in fixture\\n");
  process.exit(17);
}
process.exit(0);
`,
    { mode: 0o755 },
  );

  // No active SSH sessions.
  fs.writeFileSync(path.join(tmpDir, "ps"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });

  // Docker / ssh should never be invoked: the conflict aborts before backup,
  // base-image build, or delete. Failing loudly here would surface any
  // ordering regression that let the rebuild proceed past the preflight.
  fs.writeFileSync(
    path.join(tmpDir, "docker"),
    `#!/usr/bin/env node
process.stderr.write("docker must not run before the conflict preflight: " + process.argv.slice(2).join(" ") + "\\n");
process.exit(17);
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(tmpDir, "ssh"),
    `#!/usr/bin/env node
process.stderr.write("ssh must not run before the conflict preflight\\n");
process.exit(17);
`,
    { mode: 0o755 },
  );

  return { tmpDir, nemoclawDir, forwardListMarker, sandboxDeleteMarker };
}

function createHostPortConflictFixture() {
  const fixture = createConflictFixture();
  const registryPath = path.join(fixture.nemoclawDir, "sandboxes.json");
  const registry = JSON.parse(fs.readFileSync(registryPath, "utf-8"));
  delete registry.sandboxes.hermes;
  registry.sandboxes["my-assistant"].messaging.plan = teamsPlan(
    "my-assistant",
    "unique-teams-hash",
    3978,
  );
  fs.writeFileSync(registryPath, JSON.stringify(registry), { mode: 0o600 });
  fs.writeFileSync(
    path.join(fixture.tmpDir, "lsof"),
    `#!/usr/bin/env node
if (process.argv.includes(":3978")) {
  process.stdout.write("COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\\nnc 4321 user 3u IPv4 1 0t0 TCP 127.0.0.1:3978 (LISTEN)\\n");
}
process.exit(0);
`,
    { mode: 0o755 },
  );
  return fixture;
}

function runRebuild(tmpDir: string) {
  const argv = [path.join(REPO_ROOT, "bin", "nemoclaw.js"), "my-assistant", "rebuild", "--yes"];
  return spawnSync(process.execPath, argv, {
    cwd: REPO_ROOT,
    encoding: "utf-8",
    env: {
      HOME: tmpDir,
      PATH: `${tmpDir}:${NODE_BIN}:/usr/bin:/bin`,
      NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
      NEMOCLAW_NON_INTERACTIVE: "1",
      NEMOCLAW_NO_CONNECT_HINT: "1",
      NO_COLOR: "1",
      NIM_API_KEY: "nvapi-test-key-for-rebuild",
    },
    timeout: 60_000,
  });
}

function registryHasSandbox(nemoclawDir: string, name: string): boolean {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(nemoclawDir, "sandboxes.json"), "utf-8"));
    return Boolean(reg?.sandboxes?.[name]);
  } catch {
    return false;
  }
}

describe("rebuild messaging credential conflict preflight (#5954)", () => {
  it(
    "aborts BEFORE backup/delete when another sandbox shares the Teams credential",
    {
      timeout: 90_000,
    },
    () => {
      const f = createConflictFixture();
      const result = runRebuild(f.tmpDir);
      const output = `${result.stderr || ""}${result.stdout || ""}`;

      // Aborted, with the actionable conflict explanation.
      expect(result.status).not.toBe(0);
      expect(output).toContain("uses the same teams credential");
      expect(output).toContain("Aborting");

      // No backup or sandbox deletion ran; the registry still contains the sandbox.
      expect(output).not.toContain("Backing up sandbox state");
      expect(output).not.toContain("Old sandbox deleted");
      expect(output).not.toContain("must not run before the conflict preflight");
      expect(fs.existsSync(f.forwardListMarker)).toBe(false);
      expect(fs.existsSync(f.sandboxDeleteMarker)).toBe(false);
      expect(registryHasSandbox(f.nemoclawDir, "my-assistant")).toBe(true);
    },
  );

  it(
    "aborts before backup/delete when the Teams webhook port is occupied and forward ownership is unavailable",
    { timeout: 90_000 },
    () => {
      const f = createHostPortConflictFixture();
      const result = runRebuild(f.tmpDir);
      const output = `${result.stderr || ""}${result.stdout || ""}`;

      expect(result.status).not.toBe(0);
      expect(output).toContain(
        "Microsoft Teams webhook port 3978 is already in use by nc (PID 4321)",
      );
      expect(output).toContain("MSTEAMS_PORT");
      expect(output).not.toContain("Backing up sandbox state");
      expect(output).not.toContain("Old sandbox deleted");
      expect(output).not.toContain("must not run before the conflict preflight");
      expect(fs.existsSync(f.forwardListMarker)).toBe(true);
      expect(fs.existsSync(f.sandboxDeleteMarker)).toBe(false);
      expect(registryHasSandbox(f.nemoclawDir, "my-assistant")).toBe(true);
    },
  );
});
