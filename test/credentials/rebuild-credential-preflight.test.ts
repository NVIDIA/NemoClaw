// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Thin real-process contracts for atomic rebuild (#2273).
 *
 * Rebuild decision branches live in the direct rebuild-flow and focused source
 * suites. This file intentionally retains only behavior whose contract crosses
 * a process boundary: interactive stdin/exit, DCode liveness after a failed
 * preflight, and the CLI exit status.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { customProviderRebuildEntry } from "../../src/lib/actions/sandbox/rebuild-flow-test-fixtures";
import { OPENSHELL_V0113_QUALIFICATION } from "../e2e/fixtures/openshell-v0116-qualification";
import { execTimeout, testTimeoutOptions } from "../helpers/timeouts";

const REPO_ROOT = path.join(import.meta.dirname, "../..");
const NODE_BIN = path.dirname(process.execPath);
const IS_WSL = os.release().toLowerCase().includes("microsoft");
const DOCKER_OPERATING_SYSTEM =
  process.platform === "darwin" || IS_WSL ? "Docker Desktop" : "Docker Engine";
const tmpFixtures: string[] = [];
const gatewayProcesses: ReturnType<typeof spawn>[] = [];

afterEach(() => {
  for (const child of gatewayProcesses.splice(0)) child.kill();
  for (const dir of tmpFixtures.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

function createFixture(opts: {
  agent?: string | null;
  provider?: string;
  credentialEnv?: string;
  providerRegistered?: boolean;
  credentialExpiresAtMs?: number;
  inferenceProbeHttpStatus?: number | null;
}) {
  const {
    agent = null,
    provider = "nvidia-prod",
    credentialEnv = "NVIDIA_INFERENCE_API_KEY",
    providerRegistered = true,
    inferenceProbeHttpStatus = null,
  } = opts;
  const nativeSelection =
    provider === "compatible-endpoint" ? customProviderRebuildEntry() : undefined;
  const attachment = nativeSelection?.nativeHostedProviderAttachment;
  const providerName = attachment?.providerName ?? provider;
  const providerMetadata = [
    `Name: ${providerName}`,
    `Type: ${attachment?.profileId ?? "openai"}`,
    `Credential keys: ${credentialEnv}`,
    `Config keys: ${attachment ? "<none>" : "OPENAI_BASE_URL"}`,
    ...(attachment ? [`Id: ${attachment.providerId}`, "Resource version: 1"] : []),
  ].join("\n");
  const sandboxName = "my-assistant";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-2273-"));
  tmpFixtures.push(tmpDir);

  const gatewayReadyMarker = path.join(tmpDir, "gateway-ready");
  const gatewayProcess = spawn(
    process.execPath,
    [path.join(REPO_ROOT, "test", "helpers", "ephemeral-gateway-listener.ts"), gatewayReadyMarker],
    { stdio: "ignore" },
  );
  gatewayProcesses.push(gatewayProcess);
  const gatewayWait = spawnSync(
    process.execPath,
    [
      "-e",
      `const fs = require("node:fs");
const marker = process.argv[1];
const deadline = Date.now() + 5_000;
const wait = () => fs.existsSync(marker) ? process.exit(0) : Date.now() >= deadline ? process.exit(1) : setTimeout(wait, 10);
wait();`,
      gatewayReadyMarker,
    ],
    { stdio: "ignore", timeout: 6_000 },
  );
  expect(gatewayWait.status).toBe(0);
  const gatewayPortText = fs.readFileSync(gatewayReadyMarker, "utf-8").trim();
  expect(gatewayPortText).toMatch(/^[1-9][0-9]{0,4}$/);
  const gatewayPort = Number(gatewayPortText);
  expect(gatewayPort).toBeLessThanOrEqual(65_535);
  const gatewayName = `nemoclaw-${gatewayPort}`;
  const nemoclawDir = path.join(tmpDir, ".nemoclaw", "gateways", String(gatewayPort));
  fs.mkdirSync(nemoclawDir, { recursive: true, mode: 0o700 });

  fs.writeFileSync(
    path.join(nemoclawDir, "sandboxes.json"),
    JSON.stringify({
      defaultSandbox: sandboxName,
      sandboxes: {
        [sandboxName]: {
          name: sandboxName,
          model: "meta/llama-3.3-70b-instruct",
          provider,
          gpuEnabled: false,
          sandboxGpuMode: "0",
          gatewayName,
          gatewayPort,
          dashboardPort: agent === "langchain-deepagents-code" ? 0 : 18789,
          fromDockerfile: null,
          agent,
          ...nativeSelection,
          ...(agent === "langchain-deepagents-code"
            ? {
                credentialEnv,
                preferredInferenceApi: "openai-completions",
                endpointUrl: "https://inference-api.nvidia.com/v1",
                nemoclawVersion: "0.0.72",
              }
            : {}),
        },
      },
    }),
    { mode: 0o600 },
  );

  fs.writeFileSync(
    path.join(nemoclawDir, "onboard-session.json"),
    JSON.stringify({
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
      provider,
      model: "meta/llama-3.3-70b-instruct",
      endpointUrl: null,
      credentialEnv,
      preferredInferenceApi: null,
      nimContainer: null,
      webSearchConfig: null,
      messagingPlan: null,
      metadata: { gatewayName, fromDockerfile: null },
      steps: {
        preflight: { status: "complete", startedAt: null, completedAt: null, error: null },
        gateway: { status: "complete", startedAt: null, completedAt: null, error: null },
        sandbox: { status: "complete", startedAt: null, completedAt: null, error: null },
        provider_selection: {
          status: "complete",
          startedAt: null,
          completedAt: null,
          error: null,
        },
        inference: { status: "complete", startedAt: null, completedAt: null, error: null },
        openclaw: { status: "complete", startedAt: null, completedAt: null, error: null },
        agent_setup: { status: "pending", startedAt: null, completedAt: null, error: null },
        policies: { status: "complete", startedAt: null, completedAt: null, error: null },
      },
    }),
    { mode: 0o600 },
  );

  const fakeRoot = path.join(tmpDir, "fake-sandbox-root");
  const workspaceDir = path.join(fakeRoot, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "marker.txt"), "test-workspace");
  const deleteMarker = path.join(tmpDir, "sandbox-delete-invoked");
  const atomicityMarker = path.join(fakeRoot, "rebuild-atomicity-marker.txt");
  fs.writeFileSync(atomicityMarker, "dcode-atomicity-marker\n");

  const sshConfig = [
    `Host openshell-${sandboxName}.default`,
    "  HostName 127.0.0.1",
    "  Port 2222",
    "  User sandbox",
    "  StrictHostKeyChecking no",
    "  UserKnownHostsFile /dev/null",
  ].join("\\n");
  fs.writeFileSync(
    path.join(tmpDir, "openshell"),
    `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
const requiredFeatures = "request-body-credential-rewrite websocket-credential-rewrite allow_all_known_mcp_methods";
if (a[0] === "-V" || a[0] === "--version") { process.stdout.write("openshell 0.1.13\\n"); process.exit(0); }
if (a[0] === "sandbox" && a[1] === "list") { process.stdout.write("${sandboxName} Ready\\n"); process.exit(0); }
if (a[0] === "sandbox" && a[1] === "ssh-config") { process.stdout.write("${sshConfig}\\n"); process.exit(0); }
if (a[0] === "sandbox" && a[1] === "provider" && a[2] === "list") {
  process.stdout.write(${JSON.stringify(
    attachment
      ? `NAME TYPE CREDENTIAL_KEYS CONFIG_KEYS
${providerName} ${attachment.profileId} 1 0
`
      : `No providers attached to sandbox ${sandboxName}.
`,
  )});
  process.exit(0);
}
if (a[0] === "sandbox" && a[1] === "get") {
  if (fs.existsSync(${JSON.stringify(deleteMarker)})) {
    process.stderr.write("sandbox ${sandboxName} not found\\n");
    process.exit(1);
  }
  process.stdout.write("Sandbox: ${sandboxName}\\nPhase: Ready\\n");
  process.exit(0);
}
if (a[0] === "sandbox" && a[1] === "delete") { fs.writeFileSync(${JSON.stringify(deleteMarker)}, "deleted\\n"); process.exit(0); }
if (a[0] === "sandbox" && a[1] === "exec") {
  const command = a.join(" ");
  if (command.includes("rebuild-atomicity-marker.txt")) {
    process.stdout.write(fs.readFileSync(${JSON.stringify(atomicityMarker)}, "utf-8"));
    process.exit(0);
  }
  if (command.includes(${JSON.stringify(nativeSelection?.endpointUrl ?? "https://inference.local/")})) {
    const probeStatus = ${String(inferenceProbeHttpStatus ?? 200)};
    const isManagedDcodeProbe = command.includes("/usr/local/lib/nemoclaw/dcode-managed-exec");
    process.stdout.write((isManagedDcodeProbe ? "" : "__NEMOCLAW_SANDBOX_EXEC_STARTED__\\n") + probeStatus + "\\n");
    if (probeStatus >= 200 && probeStatus < 300) {
      process.stdout.write(JSON.stringify({choices:[{message:{content:"OK"}}]}) + "\\n");
      process.exit(0);
    }
    if (!isManagedDcodeProbe) process.stderr.write("upstream rejected stored provider credential\\n");
    process.exit(1);
  }
  process.exit(0);
}
if (a[0] === "status") { process.stdout.write("Server Status\\n  Gateway: ${gatewayName}\\n  Status: Connected\\n"); process.exit(0); }
if (a[0] === "gateway" && a[1] === "info") { process.stdout.write("Gateway Info\\n\\nGateway: ${gatewayName}\\nGateway endpoint: https://127.0.0.1:${gatewayPort}\\n"); process.exit(0); }
if (a[0] === "gateway" && a[1] === "list") { process.stdout.write(JSON.stringify([{name:"${gatewayName}",endpoint:"https://127.0.0.1:${gatewayPort}",active:true}]) + "\\n"); process.exit(0); }
if (a[0] === "gateway" && a[1] === "select") process.exit(0);
if (a[0] === "inference" && a[1] === "get") { process.stdout.write("Gateway inference:\\n  Provider: ${provider}\\n  Model: meta/llama-3.3-70b-instruct\\n"); process.exit(0); }
if (a[0] === "inference" && a[1] === "set") process.exit(0);
if (a[0] === "provider" && a[1] === "profile") {
  const stored = ${JSON.stringify(path.join(tmpDir, "provider-profile.yaml"))};
  if (a.includes("import")) {
    fs.copyFileSync(a[a.indexOf("--file") + 1], stored);
    process.exit(0);
  }
  if (a.includes("export")) {
    if (!fs.existsSync(stored)) {
      process.stderr.write("provider profile '" + a[a.indexOf("export") + 1] + "' not found\\n");
      process.exit(1);
    }
    const yaml = require(${JSON.stringify(path.join(REPO_ROOT, "node_modules/yaml"))});
    process.stdout.write(JSON.stringify(yaml.parse(fs.readFileSync(stored, "utf8"))));
    process.exit(0);
  }
}
if (a[0] === "provider" && a[1] === "get") {
  if (!${providerRegistered ? "true" : "false"}) {
    process.stderr.write("Error: provider '${provider}' not found\\n");
    process.exit(1);
  }
  process.stdout.write(${JSON.stringify(providerMetadata + "\n")});
  process.exit(0);
}
if (a[0] === "provider" && a[1] === "list") {
  process.stdout.write(${JSON.stringify(JSON.stringify({ providers: providerRegistered ? [{ name: providerName, credential_keys: [credentialEnv], credential_expires_at_ms: { [credentialEnv]: opts.credentialExpiresAtMs } }] : [], next_page_token: "" }) + "\n")});
  process.exit(0);
}
if (a[0] === "provider") process.exit(0);
if (a[0] === "forward" && a[1] === "list") { process.stdout.write("SANDBOX BIND PORT PID STATUS\\n${sandboxName} 127.0.0.1 18789 4242 running\\n"); process.exit(0); }
if (a[0] === "forward") process.exit(0);
process.exit(0);
`,
    { mode: 0o755 },
  );

  for (const component of [
    "openshell-gateway",
    "openshell-sandbox",
    "openshell-driver-docker",
    "openshell-driver-podman",
  ]) {
    fs.writeFileSync(
      path.join(tmpDir, component),
      `#!/usr/bin/env node
const requiredFeatures = "request-body-credential-rewrite websocket-credential-rewrite allow_all_known_mcp_methods";
if (process.argv[2] === "-V" || process.argv[2] === "--version") process.stdout.write("${component} ${component.startsWith("openshell-driver-") ? "0.1.12" : "0.1.13"}\\n");
process.exit(0);
`,
      { mode: 0o755 },
    );
  }

  fs.writeFileSync(path.join(tmpDir, "lsof"), "#!/usr/bin/env node\nprocess.exit(1);\n", {
    mode: 0o755,
  });

  fs.writeFileSync(path.join(tmpDir, "ps"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });

  fs.writeFileSync(
    path.join(tmpDir, "docker"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
const { isOpenClawSecurityInventoryProbe } = require(${JSON.stringify(
      path.join(REPO_ROOT, "test", "helpers", "onboard-script-mocks.cjs"),
    )});
const provenancePath = ${JSON.stringify(path.join(tmpDir, "docker-base-provenance"))};
const readProvenance = () => fs.existsSync(provenancePath) ? JSON.parse(fs.readFileSync(provenancePath, "utf8")) : {};
if (a[0] === "info") { process.stdout.write(JSON.stringify({ServerVersion:"27.0.0", OperatingSystem:"${DOCKER_OPERATING_SYSTEM}", NCPU:8, MemTotal:17179869184}) + "\\n"); process.exit(0); }
if (a[0] === "build") {
  const labelIndex = a.indexOf("--label");
  const tagIndex = a.indexOf("-t");
  if (labelIndex >= 0 && tagIndex >= 0) {
    const label = a[labelIndex + 1] || "";
    const provenance = readProvenance();
    const value = label.slice(label.indexOf("=") + 1);
    provenance[a[tagIndex + 1]] = value;
    provenance["sha256:${"a".repeat(64)}"] = value;
    fs.writeFileSync(provenancePath, JSON.stringify(provenance));
  }
  process.exit(0);
}
if (a[0] === "tag") {
  const provenance = readProvenance();
  if (provenance[a[1]]) provenance[a[2]] = provenance[a[1]];
  fs.writeFileSync(provenancePath, JSON.stringify(provenance));
  process.exit(0);
}
if (a[0] === "image" && a[1] === "inspect") {
  const formatIndex = a.indexOf("--format");
  const format = formatIndex >= 0 ? a[formatIndex + 1] : "";
  if (format === "{{.Id}}") process.stdout.write("sha256:${"a".repeat(64)}\\n");
  if (format === "{{json .RepoDigests}}") process.stdout.write("[]\\n");
  if (format === "{{json .}}") {
    const provenance = readProvenance()[a[formatIndex + 2]] || "";
    process.stdout.write(JSON.stringify({Id:"sha256:${"a".repeat(64)}", RepoDigests:[], Os:"linux", Architecture:"amd64", Config:{Labels:provenance ? {"com.nvidia.nemoclaw.base-build-provenance":provenance} : {}}}) + "\\n");
  }
  process.exit(0);
}
if (a[0] === "rmi") process.exit(0);
if (a[0] === "run") {
  if (a.includes("nslookup")) process.stdout.write("Server: 127.0.0.11\\n** server can't find nemoclaw.invalid: NXDOMAIN\\n");
  else if (isOpenClawSecurityInventoryProbe(a)) process.stdout.write("nemoclaw-security-inventory-ok\\n");
  else if (a.includes("/usr/bin/ldd")) process.stdout.write("ldd (GNU libc) 2.41\\n");
  else process.stdout.write("nemoclaw-hermes-mcp-runtime-ok\\n");
  process.exit(0);
}
if (a[0] === "inspect") {
  const formatIndex = a.indexOf("--format");
  const format = formatIndex >= 0 ? a[formatIndex + 1] : "";
  if (format === "{{.State.Running}}") process.stdout.write("true\\n");
  if (format === "{{json .NetworkSettings.Ports}}") process.stdout.write(JSON.stringify({"${gatewayPort}/tcp":[{HostPort:"${gatewayPort}"}]}) + "\\n");
  if (format === "{{.Config.Image}}") {
    const image = a.includes("openshell-cluster-${gatewayName}")
      ? "nvcr.io/nvidia/openshell/cluster:${OPENSHELL_V0113_QUALIFICATION.version}"
      : "${OPENSHELL_V0113_QUALIFICATION.supervisorImage}";
    process.stdout.write(image + "\\n");
  }
  process.exit(0);
}
if (a[0] === "ps") process.exit(0);
process.stderr.write("unexpected docker call: " + a.join(" ") + "\\n");
process.exit(1);
`,
    { mode: 0o755 },
  );

  fs.writeFileSync(
    path.join(tmpDir, "ssh"),
    `#!/usr/bin/env node
const { spawnSync } = require("child_process");
const cmd = process.argv[process.argv.length - 1] || "";
if (cmd.includes("[ -d")) { process.stdout.write("workspace\\n"); process.exit(0); }
if (cmd.startsWith("src=")) { process.exit(2); }
if (cmd.includes("tar")) {
  const result = spawnSync("tar", ["-cf", "-", "-C", ${JSON.stringify(fakeRoot)}, "workspace"], { stdio: ["ignore", "pipe", "pipe"] });
  if (result.stdout) process.stdout.write(result.stdout);
  process.exit(result.status || 0);
}
process.exit(0);
`,
    { mode: 0o755 },
  );

  return { tmpDir, nemoclawDir, sandboxName, deleteMarker, gatewayPort };
}

function runCli(
  fixture: ReturnType<typeof createFixture>,
  args: string[],
  extraEnv: Record<string, string> = {},
  input?: string,
) {
  return spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "nemoclaw.js"), ...args], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
    input,
    env: {
      HOME: fixture.tmpDir,
      TMPDIR: fixture.tmpDir,
      NEMOCLAW_GATEWAY_PORT: String(fixture.gatewayPort),
      PATH: fixture.tmpDir + ":" + NODE_BIN + ":/usr/bin:/bin",
      NEMOCLAW_ACCEPT_THIRD_PARTY_SOFTWARE: "1",
      NEMOCLAW_SKIP_HOST_DNS_PREFLIGHT: "1",
      NEMOCLAW_NON_INTERACTIVE: "1",
      NEMOCLAW_NO_CONNECT_HINT: "1",
      NO_COLOR: "1",
      ...extraEnv,
    },
    timeout: execTimeout(60_000),
  });
}

function runRebuild(
  fixture: ReturnType<typeof createFixture>,
  extraEnv: Record<string, string> = {},
  options: { yes?: boolean; input?: string } = {},
) {
  const args = [fixture.sandboxName, "rebuild"];
  if (options.yes !== false) args.push("--yes");
  return runCli(fixture, args, extraEnv, options.input);
}

function registryHasSandbox(fixture: ReturnType<typeof createFixture>): boolean {
  const registryPath = path.join(fixture.nemoclawDir, "sandboxes.json");
  const registry = JSON.parse(fs.readFileSync(registryPath, "utf-8"));
  return Boolean(registry.sandboxes?.[fixture.sandboxName]);
}

describe("atomic rebuild process contracts (#2273)", () => {
  it("rejects an invalid host key before rebuilding a healthy DCode sandbox (#12742)", () => {
    const fixture = createFixture({
      agent: "langchain-deepagents-code",
      provider: "nvidia-prod",
      credentialEnv: "NVIDIA_INFERENCE_API_KEY",
      providerRegistered: true,
      inferenceProbeHttpStatus: 200,
    });
    const registryPath = path.join(fixture.nemoclawDir, "sandboxes.json");
    const originalRegistry = fs.readFileSync(registryPath, "utf-8");
    const invalidKey = "invalid-rebuild-test-credential";

    const result = runRebuild(fixture, { NVIDIA_INFERENCE_API_KEY: invalidKey });
    const output = `${result.stderr || ""}${result.stdout || ""}`;

    expect(result.status, output).not.toBe(0);
    expect(output).toContain("host inference credential could not be validated");
    expect(output).toContain("Sandbox is untouched");
    expect(output).not.toContain(invalidKey);
    expect(output).not.toContain("Backing up sandbox state");
    expect(fs.existsSync(fixture.deleteMarker)).toBe(false);
    expect(fs.readFileSync(registryPath, "utf-8")).toBe(originalRegistry);
  });

  it(
    "rejects expired credentials through the CLI before backup or deletion (#10394)",
    testTimeoutOptions(30_000),
    () => {
      const fixture = createFixture({
        agent: "langchain-deepagents-code",
        credentialExpiresAtMs: 1,
      });
      const result = runCli(fixture, [fixture.sandboxName, "rebuild", "--yes", "--force"]);
      const output = `${result.stderr || ""}${result.stdout || ""}`;
      expect(result.status, output).not.toBe(0);
      expect(output).toContain("expired");
      expect(output).not.toContain("Backing up sandbox state");
      expect(output).not.toContain("Deleting old sandbox");
      expect(fs.existsSync(fixture.deleteMarker)).toBe(false);
      expect(registryHasSandbox(fixture)).toBe(true);
      const marker = runCli(fixture, [
        fixture.sandboxName,
        "exec",
        "--",
        "cat",
        "/sandbox/rebuild-atomicity-marker.txt",
      ]);
      expect(marker.status, marker.stderr).toBe(0);
      expect(marker.stdout).toContain("dcode-atomicity-marker");
    },
  );

  it(
    "cancels interactive rebuild through stdin without entering preflight or backup",
    testTimeoutOptions(30_000),
    () => {
      const fixture = createFixture({ providerRegistered: false });
      const providerGet = spawnSync(
        process.execPath,
        [path.join(fixture.tmpDir, "openshell"), "provider", "get", "nvidia-prod"],
        { encoding: "utf-8", timeout: execTimeout(5_000) },
      );

      expect(providerGet.status, providerGet.stderr).toBe(1);
      expect(providerGet.stderr).toBe("Error: provider 'nvidia-prod' not found\n");

      const result = runRebuild(fixture, {}, { yes: false, input: "n\n" });
      const output = `${result.stderr || ""}${result.stdout || ""}`;

      expect(result.status, output).toBe(0);
      expect(output).toContain("Proceed? [y/N]:");
      expect(output).toContain("Cancelled.");
      expect(output).not.toContain("preflight failed");
      expect(output).not.toContain("Backing up sandbox state");
      expect(registryHasSandbox(fixture)).toBe(true);
    },
  );

  it(
    "keeps a Ready DCode sandbox usable when its stored route returns 401 (#6195)",
    testTimeoutOptions(30_000),
    () => {
      const fixture = createFixture({
        agent: "langchain-deepagents-code",
        provider: "compatible-endpoint",
        credentialEnv: "COMPATIBLE_API_KEY",
        providerRegistered: true,
        inferenceProbeHttpStatus: 401,
      });

      const result = runRebuild(fixture, {
        NEMOCLAW_PROVIDER_KEY: "obviously-invalid-ambient-credential",
      });
      const output = `${result.stderr || ""}${result.stdout || ""}`;

      expect(result.status).not.toBe(0);
      expect(output).toContain("HTTP 401");
      expect(output).toContain("Sandbox is untouched");
      expect(output).not.toContain("Backing up sandbox state");
      expect(output).not.toContain("Deleting old sandbox");
      expect(output).not.toContain("Creating new sandbox with current image");
      expect(fs.existsSync(fixture.deleteMarker)).toBe(false);
      expect(registryHasSandbox(fixture)).toBe(true);

      const marker = runCli(fixture, [
        fixture.sandboxName,
        "exec",
        "--",
        "cat",
        "/sandbox/rebuild-atomicity-marker.txt",
      ]);
      expect(marker.status, marker.stderr).toBe(0);
      expect(marker.stdout).toContain("dcode-atomicity-marker");
    },
  );
});
