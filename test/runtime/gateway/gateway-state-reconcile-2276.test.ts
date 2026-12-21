// @ts-nocheck
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Cross-command regression contract for issues #2276 and #4497. Direct
// gateway-state, status, and skill-action tests own the individual lifecycle
// decisions; this file retains the one process boundary that proves a failed
// `connect` preserves enough local state for a subsequent `rebuild --yes`.
// See gateway-state-drift.test.ts, status-flow.test.ts,
// gateway-runtime-action.test.ts, skill-install.test.ts, and the typed skill
// command adapter tests for scenarios 1-12.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { makeFakeCurlScript } from "../../../src/lib/inference/onboard-probes-curl-harness";
import { testTimeout } from "../../helpers/timeouts";

const TIMEOUT_MS = testTimeout(60_000);
const SANDBOX_NAME = "my-assistant";
const OPENSHELL_FIXTURE_VERSION = "0.1.13";

// Output fixtures that mirror real OpenShell CLI output.
const gatewayListNemoclaw = (gatewayName: string, port: number) =>
  JSON.stringify([
    { name: gatewayName, endpoint: `https://127.0.0.1:${String(port)}`, active: true },
  ]);
const gatewayInfoNemoclaw = (gatewayName: string, port: number) =>
  `Gateway Info\n\nGateway: ${gatewayName}\nGateway endpoint: https://127.0.0.1:${String(port)}/\n`;

const statusConnectedNemoclaw = (gatewayName: string, port: number) =>
  `Server Status\n\nGateway: ${gatewayName}\nServer: https://127.0.0.1:${port}/\nStatus: Connected\n`;
const SANDBOX_GET_NOT_FOUND = "Error: sandbox my-assistant not found";

interface ScenarioScript {
  // sandbox get responses, one per call (cycled / stops at last)
  sandboxGet: Array<{ output: string; exit: number }>;
  // openshell status responses, cycled
  status: Array<{ output: string; exit: number }>;
  // openshell gateway list responses, cycled
  gatewayList: Array<{ output: string; exit: number }>;
  // openshell gateway info responses, cycled
  gatewayInfo: Array<{ output: string; exit: number }>;
  // openshell gateway select response
  gatewaySelect: { output: string; exit: number };
  // whether `gateway select nemoclaw` flips the active gateway to nemoclaw
  selectFlipsActive: boolean;
  // `sandbox list` output; scenario 14 uses an empty list to enter stale recovery.
  sandboxList?: string;
}

interface HarnessResult {
  status: number | null;
  stdout: string;
  stderr: string;
  registryExists: boolean;
  registry: any;
  sessionSandboxName: string | null | undefined;
}

let tmpDir: string;
let registryDir: string;
let homeLocalBin: string;
let openshellPath: string;
let stateFile: string;
let scriptFile: string;
let installerInvocationsFile: string;
let dockerInvocationsFile: string;
let gatewayListener: ReturnType<typeof createServer> | null;

function writeDefaultRegistry(gatewayName: string, gatewayPort: number) {
  fs.writeFileSync(
    path.join(registryDir, "sandboxes.json"),
    JSON.stringify({
      defaultSandbox: SANDBOX_NAME,
      sandboxes: {
        [SANDBOX_NAME]: {
          name: SANDBOX_NAME,
          model: "nvidia/nemotron-3-super-120b-a12b",
          provider: "nvidia-prod",
          nativeNvidiaProviderAttachment: {
            schemaVersion: 1,
            providerName: "nemoclaw-nvidia-prod-v1",
            profileId: "nemoclaw-nvidia-inference-v1",
            providerId: "11111111-2222-4333-8444-555555555555",
          },
          gpuEnabled: false,
          sandboxGpuMode: "0",
          gatewayName,
          gatewayPort,
          dashboardPort: 28790,
          fromDockerfile: null,
        },
      },
    }),
    { mode: 0o600 },
  );
}

function writeDefaultSession(gatewayName: string) {
  fs.writeFileSync(
    path.join(registryDir, "onboard-session.json"),
    JSON.stringify({
      version: 1,
      sandboxName: SANDBOX_NAME,
      provider: "nvidia-prod",
      metadata: { gatewayName, fromDockerfile: null },
    }),
    { mode: 0o600 },
  );
}

function writeStubOpenshell(script: ScenarioScript) {
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  fs.writeFileSync(stateFile, JSON.stringify({}));

  // Inline stub — uses node as interpreter via execPath shebang. Reads
  // script each call so tests can tweak state between runs (not used here).
  const stub = `#!${process.execPath}
const fs = require("fs");
const scriptPath = ${JSON.stringify(scriptFile)};
const statePath = ${JSON.stringify(stateFile)};
const script = JSON.parse(fs.readFileSync(scriptPath, "utf8"));
const state = JSON.parse(fs.readFileSync(statePath, "utf8") || "{}");
const args = process.argv.slice(2);
const requiredFeatures = "request-body-credential-rewrite websocket-credential-rewrite allow_all_known_mcp_methods";

function cycle(key, list) {
  state[key] = (state[key] || 0) + 1;
  const idx = Math.min(state[key] - 1, list.length - 1);
  fs.writeFileSync(statePath, JSON.stringify(state));
  return list[idx];
}

function emit(r) {
  if (r.output) process.stdout.write(r.output);
  process.exit(r.exit || 0);
}

if (args[0] === "-V" || args[0] === "--version") {
  process.stdout.write("openshell ${OPENSHELL_FIXTURE_VERSION}\\n");
  process.exit(0);
}

if (args[0] === "status") {
  emit(cycle("status", script.status));
}

if (args[0] === "gateway" && args[1] === "list") {
  emit(cycle("gatewayList", script.gatewayList));
}

if (args[0] === "gateway" && args[1] === "info") {
  emit(cycle("gatewayInfo", script.gatewayInfo));
}

if (args[0] === "gateway" && args[1] === "select") {
  state.selectCalled = (state.selectCalled || 0) + 1;
  if (script.selectFlipsActive) {
    // After a successful select, subsequent status/sandbox get use
    // healthy_named responses. We implement this by advancing counters
    // to "healthy" arrays. For simplicity: if selectFlipsActive, we
    // rewrite status/sandboxGet state so next cycle returns healthy.
    state.postSelect = true;
  }
  fs.writeFileSync(statePath, JSON.stringify(state));
  emit(script.gatewaySelect);
}

if (args[0] === "sandbox" && args[1] === "get") {
  // Use a separate key so retries after select advance properly.
  emit(cycle("sandboxGet", script.sandboxGet));
}

if (args[0] === "policy" && args[1] === "get") {
  process.stdout.write("version: 1\\nnetwork_policies:\\n");
  process.exit(0);
}

if (args[0] === "sandbox" && args[1] === "list") {
  process.stdout.write(script.sandboxList === undefined ? "Sandboxes:\\n  - ${SANDBOX_NAME}\\n" : script.sandboxList);
  process.exit(0);
}

if (args[0] === "inference" && args[1] === "get") {
  process.stdout.write("Gateway inference:\\n  Provider: nemoclaw-nvidia-prod-v1\\n  Model: nvidia/nemotron-3-super-120b-a12b\\n");
  process.exit(0);
}

if (args[0] === "provider" && args[1] === "get") {
  process.stdout.write("Name: nemoclaw-nvidia-prod-v1\\nType: nemoclaw-nvidia-inference-v1\\nCredential keys: NVIDIA_INFERENCE_API_KEY\\nConfig keys: <none>\\nId: 11111111-2222-4333-8444-555555555555\\nResource version: 1\\n");
  process.exit(0);
}

if (args[0] === "provider" && args[1] === "list") {
  process.stdout.write('{"providers":[{"name":"nemoclaw-nvidia-prod-v1","id":"11111111-2222-4333-8444-555555555555","credential_keys":["NVIDIA_INFERENCE_API_KEY"]}],"next_page_token":""}\\n');
  process.exit(0);
}

if (args.includes("forward") && args.includes("list")) {
  process.stderr.write("No active forwards.\\n");
  process.exit(0);
}

// forward stop/start, provider delete, logs, etc. — no-op success
process.exit(0);
`;
  fs.writeFileSync(openshellPath, stub, { mode: 0o755 });
  for (const component of [
    "openshell-gateway",
    "openshell-sandbox",
    "openshell-driver-docker",
    "openshell-driver-podman",
    "openshell-driver-vm",
  ]) {
    fs.writeFileSync(
      path.join(homeLocalBin, component),
      `#!${process.execPath}
const requiredFeatures = "request-body-credential-rewrite websocket-credential-rewrite allow_all_known_mcp_methods";
if (process.argv[2] === "-V" || process.argv[2] === "--version") process.stdout.write("${component} ${component.startsWith("openshell-driver-") ? "0.1.12" : OPENSHELL_FIXTURE_VERSION}\\n");
process.exit(0);
`,
      { mode: 0o755 },
    );
  }
}

function runCli(action: string, extraEnv: Record<string, string | undefined> = {}): HarnessResult {
  const repoRoot = path.join(import.meta.dirname, "../../..");
  const nodeBinDir = path.dirname(process.execPath);
  const result = spawnSync(
    process.execPath,
    [path.join(repoRoot, "bin", "nemoclaw.js"), SANDBOX_NAME, action],
    {
      cwd: repoRoot,
      encoding: "utf-8",
      timeout: TIMEOUT_MS,
      env: {
        ...process.env,
        HOME: tmpDir,
        PATH: `${homeLocalBin}:${nodeBinDir}:/usr/bin:/bin`,
        // Keep output deterministic.
        NO_COLOR: "1",
        ...extraEnv,
      },
    },
  );

  const registryPath = path.join(registryDir, "sandboxes.json");
  const registryExists = fs.existsSync(registryPath);
  const registry = registryExists ? JSON.parse(fs.readFileSync(registryPath, "utf-8")) : null;
  const sessionPath = path.join(registryDir, "onboard-session.json");
  let sessionSandboxName: string | null | undefined = undefined;
  if (fs.existsSync(sessionPath)) {
    try {
      const s = JSON.parse(fs.readFileSync(sessionPath, "utf-8"));
      sessionSandboxName = s.sandboxName;
    } catch {
      sessionSandboxName = undefined;
    }
  }

  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    registryExists,
    registry,
    sessionSandboxName,
  };
}

function registrySandboxPresent(r: HarnessResult): boolean {
  return (
    r.registryExists &&
    !!r.registry &&
    !!r.registry.sandboxes &&
    Object.prototype.hasOwnProperty.call(r.registry.sandboxes, SANDBOX_NAME)
  );
}

function writeDockerStub(gatewayName: string, gatewayPort: number) {
  fs.writeFileSync(
    path.join(homeLocalBin, "docker"),
    `#!${process.execPath}
const a = process.argv.slice(2);
const { isOpenClawSecurityInventoryProbe } = require(${JSON.stringify(
      path.join(import.meta.dirname, "..", "..", "helpers", "onboard-script-mocks.cjs"),
    )});
const invocationLog = ${JSON.stringify(dockerInvocationsFile)};
require("fs").appendFileSync(invocationLog, JSON.stringify(a) + "\\n");
if (a[0] === "info") {
  process.stdout.write(JSON.stringify({ServerVersion:"27.0.0", OperatingSystem:"Docker Desktop", NCPU:8, MemTotal:17179869184}) + "\\n");
  process.exit(0);
}
if (a[0] === "inspect") {
  const expectedTarget = ${JSON.stringify(`openshell-cluster-${gatewayName}`)};
  const target = a.at(-1);
  const formatIndex = a.indexOf("--format");
  const format = formatIndex >= 0 ? a[formatIndex + 1] : "";
  const gatewayPort = ${JSON.stringify(String(gatewayPort))};
  const responses = new Map([
    ["{{.State.Running}}", "true\\n"],
    ["{{json .NetworkSettings.Ports}}", JSON.stringify({[gatewayPort + "/tcp"]:[{HostPort:gatewayPort}]}) + "\\n"],
    ["{{.Config.Image}}", "nvcr.io/nvidia/openshell/cluster:0.1.13\\n"],
  ]);
  if (target !== expectedTarget || !responses.has(format)) process.exit(64);
  process.stdout.write(responses.get(format));
  process.exit(0);
}
if (a[0] === "build") process.exit(0);
if (a[0] === "image" && a[1] === "inspect") {
  const formatIndex = a.indexOf("--format");
  const format = formatIndex >= 0 ? a[formatIndex + 1] : "";
  if (format === "{{.Id}}") process.stdout.write("sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n");
  if (format === "{{json .RepoDigests}}") process.stdout.write("[]\\n");
  process.exit(0);
}
if (a[0] === "tag" || a[0] === "rmi") process.exit(0);
if (a[0] === "run") {
  if (a.includes("nslookup")) process.stdout.write("Server: 127.0.0.11\\n** server can't find nemoclaw.invalid: NXDOMAIN\\n");
  else if (isOpenClawSecurityInventoryProbe(a)) process.stdout.write("nemoclaw-security-inventory-ok\\n");
  else if (a.includes("/usr/bin/ldd")) process.stdout.write("ldd (GNU libc) 2.41\\n");
  process.exit(0);
}
process.exit(0);
`,
    { mode: 0o755 },
  );
}

beforeEach(() => {
  gatewayListener = null;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-2276-"));
  homeLocalBin = path.join(tmpDir, ".local", "bin");
  registryDir = path.join(tmpDir, ".nemoclaw");
  openshellPath = path.join(homeLocalBin, "openshell");
  stateFile = path.join(tmpDir, "state.json");
  scriptFile = path.join(tmpDir, "script.json");
  installerInvocationsFile = path.join(tmpDir, "installer-invocations.log");
  dockerInvocationsFile = path.join(tmpDir, "docker-invocations.log");

  fs.mkdirSync(homeLocalBin, { recursive: true });
  fs.mkdirSync(registryDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(installerInvocationsFile, "");
  fs.writeFileSync(dockerInvocationsFile, "");
  // Credential validation must succeed before this fixture reaches stale-policy recovery.
  fs.writeFileSync(
    path.join(homeLocalBin, "curl"),
    makeFakeCurlScript(`
printf '%s' '{"choices":[{"message":{"role":"assistant","content":"OK"}}]}' > "$outfile"
printf '200'
`),
    { mode: 0o755 },
  );
  // Image freshness has its own tests; this process fixture represents unchanged inputs.
  fs.writeFileSync(
    path.join(homeLocalBin, "git"),
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.includes("diff") && args.includes("--quiet")) process.exit(0);
const result = spawnSync("/usr/bin/git", args, { env: process.env, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(homeLocalBin, "bash"),
    `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === ${JSON.stringify(
      path.join(import.meta.dirname, "..", "../..", "scripts", "install-openshell.sh"),
    )}) {
  fs.appendFileSync(${JSON.stringify(installerInvocationsFile)}, "install\\n");
  process.exit(0);
}
const result = spawnSync("/bin/bash", args, { env: process.env, stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(homeLocalBin, "lsof"), "#!/usr/bin/env bash\nexit 1\n", {
    mode: 0o755,
  });
});

afterEach(async () => {
  await new Promise<void>((resolve) => gatewayListener?.close(() => resolve()) ?? resolve());
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── Scenario 14 (#4497) ─── connect preserves state without policy replay ───
// A missing live sandbox has no OpenShell policy to hand to its replacement.
// Connect keeps the registry record for inspection, but rebuild must refuse to
// reconstruct policy from that record.
describe("connect preserves the registry without reconstructing policy in scenario 14 (#4497)", () => {
  it(
    "after a non-destructive connect, `rebuild --yes` refuses the stale sandbox",
    {
      timeout: TIMEOUT_MS,
    },
    async () => {
      gatewayListener = createServer();
      await new Promise<void>((resolve, reject) => {
        gatewayListener?.once("error", reject);
        gatewayListener?.listen(0, "127.0.0.1", resolve);
      });
      const gatewayAddress = gatewayListener.address();
      assert.ok(gatewayAddress && typeof gatewayAddress !== "string");
      const gatewayPort = gatewayAddress.port;
      const gatewayName = `nemoclaw-${gatewayPort}`;
      writeDefaultRegistry(gatewayName, gatewayPort);
      writeDefaultSession(gatewayName);
      writeDockerStub(gatewayName, gatewayPort);
      writeStubOpenshell({
        sandboxGet: [{ output: SANDBOX_GET_NOT_FOUND, exit: 1 }],
        status: [{ output: statusConnectedNemoclaw(gatewayName, gatewayPort), exit: 0 }],
        gatewayList: [{ output: gatewayListNemoclaw(gatewayName, gatewayPort), exit: 0 }],
        gatewayInfo: [{ output: gatewayInfoNemoclaw(gatewayName, gatewayPort), exit: 0 }],
        gatewaySelect: { output: "", exit: 0 },
        selectFlipsActive: false,
        sandboxList: "",
      });

      // Step 3: routine connect must preserve the registry entry.
      const connect = runCli("connect");
      assert.equal(connect.status, 1, `connect expected exit 1, got ${connect.status}`);
      assert.equal(
        registrySandboxPresent(connect),
        true,
        `connect must preserve the registry entry, got: ${JSON.stringify(connect.registry)}`,
      );
      assert.equal(connect.sessionSandboxName, SANDBOX_NAME, "session must survive connect");
      assert.doesNotMatch(connect.stderr, /Removed stale local registry entry/);

      // Step 4: rebuild locates the stale registry entry but refuses to create a
      // replacement without a live OpenShell policy source.
      const repoRoot = path.join(import.meta.dirname, "../../..");
      const nodeBinDir = path.dirname(process.execPath);
      const rebuild = spawnSync(
        process.execPath,
        [path.join(repoRoot, "bin", "nemoclaw.js"), SANDBOX_NAME, "rebuild", "--yes"],
        {
          cwd: repoRoot,
          encoding: "utf-8",
          timeout: TIMEOUT_MS,
          env: {
            ...process.env,
            HOME: tmpDir,
            PATH: `${homeLocalBin}:${nodeBinDir}:/usr/bin:/bin`,
            NO_COLOR: "1",
            NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
            NEMOCLAW_SKIP_HOST_DNS_PREFLIGHT: "1",
            NEMOCLAW_NON_INTERACTIVE: "1",
            NVIDIA_INFERENCE_API_KEY: "nvapi-test-key-for-rebuild",
            NEMOCLAW_PROVIDER_KEY: "",
          },
        },
      );
      const rebuildOut = `${rebuild.stdout || ""}\n${rebuild.stderr || ""}`;
      const installerInvocations = fs
        .readFileSync(installerInvocationsFile, "utf8")
        .split("\n")
        .filter(Boolean);
      const dockerInvocations = fs
        .readFileSync(dockerInvocationsFile, "utf8")
        .split("\n")
        .filter(Boolean);

      assert.equal(
        installerInvocations.length,
        0,
        `rebuild must not invoke the OpenShell installer, got ${installerInvocations.length} invocation(s)`,
      );
      assert.doesNotMatch(
        rebuildOut,
        /below minimum required version|Installing OpenShell/,
        `rebuild must use the fixture OpenShell binaries, got:\n${rebuildOut}`,
      );
      assert.doesNotMatch(
        rebuildOut,
        /below minimum.*upgrading|missing provider credential rewrite or MCP L7 policy support.*reinstalling/i,
        `rebuild must not enter the OpenShell upgrade or repair path, got:\n${rebuildOut}`,
      );
      assert.doesNotMatch(
        rebuildOut,
        /Installing OpenShell from release/,
        `rebuild must not enter the OpenShell install path, got:\n${rebuildOut}`,
      );
      assert.doesNotMatch(
        rebuildOut,
        /does not exist/,
        `rebuild must locate the preserved sandbox, got:\n${rebuildOut}`,
      );
      assert.match(
        rebuildOut,
        new RegExp(`Rebuild sandbox '${SANDBOX_NAME}'`),
        `rebuild must enter the rebuild flow, got:\n${rebuildOut}`,
      );
      // It must recognize the stale state and preserve the registry record.
      assert.match(
        rebuildOut,
        /absent from the live OpenShell gateway/,
        `rebuild must report the stale-recovery state (#4497), got:\n${rebuildOut}\nDocker invocations:\n${dockerInvocations.join("\n")}`,
      );
      assert.match(
        rebuildOut,
        /Rebuild cannot recover its missing OpenShell policy/,
        `rebuild must explain why stale recovery is unavailable (#4497), got:\n${rebuildOut}`,
      );
      assert.doesNotMatch(
        rebuildOut,
        /Backing up sandbox state/,
        `rebuild must not attempt backup on a stale sandbox (#4497), got:\n${rebuildOut}`,
      );
      assert.match(
        rebuildOut,
        new RegExp(`${SANDBOX_NAME} destroy --yes[\\s\\S]*nemoclaw onboard`),
        `rebuild must print the supported clean replacement sequence (#4497), got:\n${rebuildOut}`,
      );
      assert.doesNotMatch(
        rebuildOut,
        /Creating new sandbox with current image/,
        `rebuild must not recreate without a live policy source (#4497), got:\n${rebuildOut}`,
      );
    },
  );
});
