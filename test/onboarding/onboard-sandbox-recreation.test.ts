// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, it } from "vitest";
import { RECREATION_RESTORE_CASES } from "./dcode-recreation-identity.fixture";
import { runOnboardProcessAsync } from "../helpers/onboard-child-process-harness";
import { prepareNativeBackupFixture } from "../helpers/onboard-native-backup-fixture";
import { writeOkOpenshell } from "../helpers/onboard-openshell-fixture";
import { type CommandEntry, onboardScriptMocksPath } from "../helpers/onboard-split-context";

const ONBOARD_TEST_ENV = {
  NEMOCLAW_SANDBOX_PREBUILD: "1",
  NEMOCLAW_TEST_FORWARD_SERVICE_FIXTURE: "1",
  NEMOCLAW_TEST_MANAGED_IMAGE_CATALOG: "1",
} as const;

function isolatedDashboardPort(tmpDir: string): string {
  const offset = createHash("sha256").update(tmpDir).digest().readUInt16BE(0) % 10_000;
  return String(20_000 + offset);
}

describe.concurrent("onboard helpers", () => {
  it(
    "non-interactive exits with error when existing sandbox is not ready",
    {
      timeout: 60_000,
    },
    async (context) => {
      const repoRoot = path.join(import.meta.dirname, "../..");
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "nemoclaw-onboard-noninteractive-notready-"),
      );
      const fakeBin = path.join(tmpDir, "bin");
      const scriptPath = path.join(tmpDir, "noninteractive-notready.js");
      const onboardPath = JSON.stringify(path.join(repoRoot, "src", "lib", "onboard.ts"));
      const runnerPath = JSON.stringify(path.join(repoRoot, "src", "lib", "runner.ts"));
      const registryPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "registry.ts"),
      );

      fs.mkdirSync(fakeBin, { recursive: true });
      writeOkOpenshell(fakeBin);

      const script = String.raw`
const runner = require(${runnerPath});
	const fixtureMocks = require(${onboardScriptMocksPath});
	fixtureMocks.mockStandaloneGatewayTeardownAuthority();
	fixtureMocks.mockManagedStateVolumeOnboardLifecycle();
const _n = (c) => (Array.isArray(c) ? c.join(" ") : String(c)).replace(/'/g, "");
const registry = require(${registryPath});
const childProcess = require("node:child_process");
const createdSandbox = fixtureMocks.createCreatedSandboxFixture({
  lifecycleState: "created",
  phase: "NotReady",
});

runner.run = (command) => {
  if (_n(command).includes("sandbox delete")) {
    throw new Error("unexpected sandbox delete");
  }
  return createdSandbox.run(command) ?? { status: 0 };
};
	runner.runCapture = (command) => {
	  const cmd = _n(command);
	  if (cmd.includes("gateway info")) return "Gateway endpoint: http://127.0.0.1:8080";
	  if (cmd.includes("policy get") && cmd.includes("--output json")) return JSON.stringify({ scope: "sandbox", sandbox: "my-assistant", status: "effective", policy_source: "sandbox", hash: "fixture-policy", active_version: 1, policy: {} });
	  const createdIdentity = createdSandbox.capture(command);
	  if (createdIdentity !== null) return createdIdentity;
	  if (cmd.includes("forward list")) return "SANDBOX BIND PORT PID STATUS";
	  return "";
	};
	registry.getSandbox = () => fixtureMocks.sandboxLifecycleFixture({
	  name: "my-assistant",
	  toolDisclosure: "progressive",
	}, { sandboxId: createdSandbox.state.sandboxId });
childProcess.spawn = () => {
  throw new Error("unexpected sandbox create");
};

const { createSandbox } = require(${onboardPath});

(async () => {
  process.env.OPENSHELL_GATEWAY = "nemoclaw";
  await createSandbox(null, "gpt-5.4", "nvidia-prod", null, "my-assistant");
  console.log("ERROR_DID_NOT_EXIT");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;
      fs.writeFileSync(scriptPath, script);

      const env: Record<string, string | undefined> = {
        ...process.env,
        ...ONBOARD_TEST_ENV,
        NEMOCLAW_DASHBOARD_PORT: isolatedDashboardPort(tmpDir),
        HOME: tmpDir,
        PATH: `${fakeBin}:${process.env.PATH || ""}`,
        NEMOCLAW_NON_INTERACTIVE: "1",
      };
      delete env["NEMOCLAW_RECREATE_SANDBOX"];
      const result = await runOnboardProcessAsync([scriptPath], {
        cwd: repoRoot,
        env,
        timeoutMs: 45_000,
        context,
      });

      assert.notEqual(result.status, 0, "expected non-zero exit for not-ready sandbox");
      assert.ok(
        !result.stdout.includes("ERROR_DID_NOT_EXIT"),
        "should have exited before reaching sandbox create",
      );
      const output = (result.stdout || "") + (result.stderr || "");
      assert.ok(
        output.includes("--recreate-sandbox") || output.includes("NEMOCLAW_RECREATE_SANDBOX"),
        "should hint about --recreate-sandbox flag",
      );
    },
  );

  it.for(["balanced", "restricted"])(
    "recreate-sandbox uses the requested %s tier without recording it",
    {
      timeout: 60_000,
    },
    async (policyTier, context) => {
      const repoRoot = path.join(import.meta.dirname, "../..");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-onboard-recreate-flag-"));
      const fakeBin = path.join(tmpDir, "bin");
      const scriptPath = path.join(tmpDir, "recreate-flag.js");
      const onboardPath = JSON.stringify(path.join(repoRoot, "src", "lib", "onboard.ts"));
      const runnerPath = JSON.stringify(path.join(repoRoot, "src", "lib", "runner.ts"));
      const registryPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "registry.ts"),
      );

      fs.mkdirSync(fakeBin, { recursive: true });
      writeOkOpenshell(fakeBin);

      const script = String.raw`
const runner = require(${runnerPath});
	const fixtureMocks = require(${onboardScriptMocksPath});
	fixtureMocks.mockStandaloneGatewayTeardownAuthority();
	fixtureMocks.mockManagedStateVolumeOnboardLifecycle();
const _n = (c) => (Array.isArray(c) ? c.join(" ") : String(c)).replace(/'/g, "");
const registry = require(${registryPath});
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

const commands = []; let registeredSandbox = null;
	const createdSandbox = fixtureMocks.createCreatedSandboxFixture({ lifecycleState: "created" });
	const sourceSandboxId = createdSandbox.state.sandboxId;
	const sourceSandbox = fixtureMocks.sandboxLifecycleFixture({
	  name: "my-assistant",
	  gpuEnabled: false,
	  openshellDriver: "docker",
  imageTag: "openshell/sandbox-from:source",
  workload: {
    schemaVersion: 1,
    kind: "legacy-dockerfile",
    reference: "openshell/sandbox-from:source",
    shared: false,
  },
	}, { sandboxId: sourceSandboxId });
runner.run = (command, opts = {}) => {
  const cmd = _n(command);
  const profileResult = fixtureMocks.mockProviderPreparationRun(command, "nemoclaw", "nemoclaw-mcp-v1", false);
  if (profileResult !== null) return profileResult;
  if (cmd.includes("sandbox delete") && createdSandbox.state.lifecycleState === "created") createdSandbox.delete();
  commands.push({ command: cmd, env: opts.env || null });
  return createdSandbox.run(command) ?? { status: 0 };
};
	runner.runCapture = (command) => {
	  const cmd = _n(command);
	  if (cmd.includes("gateway info")) return "Gateway endpoint: http://127.0.0.1:8080";
	  if (cmd.includes("policy get") && cmd.includes("--output json")) return JSON.stringify({ scope: "sandbox", sandbox: "my-assistant", status: "effective", policy_source: "sandbox", hash: "fixture-policy", active_version: 1, policy: {} });
	  const createdIdentity = createdSandbox.capture(command);
	  if (createdIdentity !== null) return createdIdentity;
	  if (cmd.includes("forward list")) return "SANDBOX BIND PORT PID STATUS";
  {
    const mockedCapture = require(${onboardScriptMocksPath}).mockOnboardRunCapture(command, {
      defaultCurlOutput: "ok",
    });
    if (mockedCapture !== null) return mockedCapture;
  }
  return "";
};
	const getSandbox = () => registeredSandbox || sourceSandbox;
	registry.getSandbox = getSandbox;
	const createFixture = fixtureMocks.installVerifiedSandboxCreateFixture(registry, {
	  sandboxName: "my-assistant",
	  provider: "nvidia-prod",
	  model: "gpt-5.4",
	  getSandbox,
	  registerSandbox: (entry) => { registeredSandbox = entry; },
	});

const preflight = require(${JSON.stringify(path.join(repoRoot, "src", "lib", "onboard", "preflight.ts"))});
preflight.checkPortAvailable = async () => ({ ok: true });

childProcess.spawn = (...args) => {
  const command = _n([args[0], ...(Array.isArray(args[1]) ? args[1] : [])]);
  if (command.includes("sandbox create") && createdSandbox.state.lifecycleState === "deleted") createdSandbox.recreate(args.flat());
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.unref = () => {};
  child.pid = 4242;
  commands.push({ command, env: args[2]?.env || null });
  process.nextTick(() => {
    child.stdout.emit("data", Buffer.from("Created sandbox: my-assistant\n"));
    child.emit("close", 0);
  });
  return child;
};

const { createSandbox } = require(${onboardPath});

(async () => {
  process.env.OPENSHELL_GATEWAY = "nemoclaw";
  process.env.NEMOCLAW_RECREATE_SANDBOX = "1";
  process.env.NEMOCLAW_RECREATE_WITHOUT_BACKUP = "1";
	  const sandboxName = await createSandbox(...fixtureMocks.sandboxCreateArgsWithVerifiedReservation(
	    [null, "gpt-5.4", "nvidia-prod", null, "my-assistant", null, null, null, null, null, null, null, []],
	    createFixture,
	  ));
  console.log(JSON.stringify({ sandboxName, commands, registeredSandbox, sourceSandboxId, replacementSandboxId: createdSandbox.state.sandboxId }));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;
      fs.writeFileSync(scriptPath, script);

      const result = await runOnboardProcessAsync([scriptPath], {
        cwd: repoRoot,
        env: {
          ...process.env,
          ...ONBOARD_TEST_ENV,
          NEMOCLAW_DASHBOARD_PORT: isolatedDashboardPort(tmpDir),
          HOME: tmpDir,
          PATH: `${fakeBin}:${process.env.PATH || ""}`,
          NEMOCLAW_NON_INTERACTIVE: "1",
          NEMOCLAW_POLICY_TIER: policyTier,
        },
        timeoutMs: 45_000,
        context,
      });

      assert.equal(result.status, 0, result.stderr);
      const payloadLine = result.stdout
        .trim()
        .split("\n")
        .slice()
        .reverse()
        .find((line) => line.startsWith("{") && line.endsWith("}"));
      assert.ok(payloadLine, `expected JSON payload in stdout:\n${result.stdout}`);
      const payload = JSON.parse(payloadLine);
      assert.ok(
        payload.commands.some((entry: CommandEntry) => entry.command.includes("sandbox delete")),
        "should delete existing sandbox when --recreate-sandbox is set",
      );
      assert.ok(
        payload.commands.some((entry: CommandEntry) => entry.command.includes("sandbox create")),
        "should create a replacement sandbox",
      );
      assert.ok(payload.registeredSandbox, "should register the replacement sandbox");
      assert.ok(
        !("policyTier" in payload.registeredSandbox),
        "the registry must not persist a policy tier",
      );
      assert.ok(
        !payload.commands.some((entry: CommandEntry) =>
          entry.command.includes("docker rmi openshell/sandbox-from:source"),
        ),
        "must defer source image retirement until replacement registration is proven",
      );
      const sourceFingerprint = createHash("sha256").update(payload.sourceSandboxId).digest("hex");
      const replacementFingerprint = createHash("sha256")
        .update(payload.replacementSandboxId)
        .digest("hex");
      assert.match(payload.registeredSandbox?.lifecycleGeneration ?? "", /^[0-9a-f-]{36}$/);
      assert.equal(
        payload.registeredSandbox?.lifecycleLiveIdentityFingerprint,
        replacementFingerprint,
        "replacement registration must read the live identity after creation",
      );
      assert.notEqual(
        payload.registeredSandbox?.lifecycleLiveIdentityFingerprint,
        sourceFingerprint,
      );
    },
  );
  it.for(RECREATION_RESTORE_CASES)(
    "$scenario restores native state with its recorded selection authority (#12667)",
    {
      timeout: 60_000,
    },
    async (row, context) => {
      const { force = false, marked = false, primary = "openai/gpt-4o" } = row;
      const { agent = "openclaw", drift = false } = row;
      const repoRoot = path.join(import.meta.dirname, "../..");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-onboard-recreate-backup-"));
      const backupManifest = prepareNativeBackupFixture(tmpDir, agent);
      const fakeBin = path.join(tmpDir, "bin");
      const scriptPath = path.join(tmpDir, "recreate-backup.js");
      const onboardPath = JSON.stringify(path.join(repoRoot, "src", "lib", "onboard.ts"));
      const runnerPath = JSON.stringify(path.join(repoRoot, "src", "lib", "runner.ts"));
      const registryPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "registry.ts"),
      );
      const sandboxStatePath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "sandbox.ts"),
      );
      const processRecoveryPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "actions", "sandbox", "process-recovery.ts"),
      );
      fs.mkdirSync(fakeBin, { recursive: true });
      writeOkOpenshell(fakeBin);

      const script = String.raw`
	const runner = require(${runnerPath});
	const fixtureMocks = require(${onboardScriptMocksPath});
	fixtureMocks.mockStandaloneGatewayTeardownAuthority();
	fixtureMocks.mockManagedStateVolumeOnboardLifecycle();
	const _n = (c) => (Array.isArray(c) ? c.join(" ") : String(c)).replace(/'/g, "");
const registry = require(${registryPath});
const sandboxState = require(${sandboxStatePath});
const processRecovery = require(${processRecoveryPath});
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const sessions = require(${JSON.stringify(path.join(repoRoot, "src/lib/state/onboard-session.ts"))});
let sourceDeleted = false;
const dcodeFixture = require(${JSON.stringify(path.join(repoRoot, "test/onboarding/dcode-recreation-identity.fixture.ts"))}).installDcodeRecreationIdentityFixture(require(${JSON.stringify(path.join(repoRoot, "src/lib/onboard/dcode-selection-drift.ts"))}), ${JSON.stringify(drift)}, () => sourceDeleted, sandboxState, ${JSON.stringify(tmpDir)}, ${JSON.stringify(backupManifest.backupPath)});
const events = [];
let nativeConfig = { agents: { defaults: { model: { primary: "openai/gpt-4o" } } }, models: { providers: {} }, custom: { retained: true } };
let registered = null;
const sandboxConfig = require(${JSON.stringify(path.join(repoRoot, "src/lib/sandbox/config.ts"))});
sandboxConfig.readSandboxConfig = () => structuredClone(nativeConfig);
sandboxConfig.setOpenClawConfigValues = (_name, updates) => {
  for (const { dotpath, value } of updates) {
    const keys = dotpath.split(".");
    const leaf = keys.pop();
    let current = nativeConfig;
    for (const key of keys) current = current[key] ??= {};
    current[leaf] = structuredClone(value);
  }
};
processRecovery.beginUnregisteredOpenClawBackupQuiesce = async (sandboxName) => ({ ok: true, window: { sandboxName, kind: "backup" } });
processRecovery.prepareUnregisteredOpenClawPostRestoreDoctor = async ({ sandboxName, runtimeSelection }) => ({
  ok: true,
  window: { sandboxName, ...(runtimeSelection ? { runtimeSelection } : {}) },
});
processRecovery.finishUnregisteredOpenClawPostRestoreDoctor = async () => {
  events.push({ kind: "restart", primary: nativeConfig.agents.defaults.model.primary });
  return { ok: true };
};
processRecovery.abortUnregisteredOpenClawPostRestoreDoctor = async () => ({ ok: true });
processRecovery.restartSandboxGateway = async (sandboxName) => {
  events.push({ kind: "gateway-restart", name: sandboxName });
  return { ok: true };
};
const hermesGatewayHint = require(${JSON.stringify(path.join(repoRoot, "src/lib/actions/sandbox/snapshot-hermes-gateway-hint.ts"))});
hermesGatewayHint.migrateHermesLegacyDashboardState = async () => ({ status: 0, stdout: "", stderr: "" });
const createdSandbox = fixtureMocks.createCreatedSandboxFixture({ lifecycleState: "created" });
runner.run = (command) => {
  const cmd = _n(command);
  const profileResult = fixtureMocks.mockProviderPreparationRun(command, "nemoclaw", "nemoclaw-mcp-v1", false);
  if (profileResult !== null) return profileResult;
  if (cmd.includes("sandbox delete") && createdSandbox.state.lifecycleState === "created") {
    sourceDeleted = true;
    events.push({ kind: "delete", preflight: dcodeFixture.preflight, reconcile: sessions.loadSession()?.checkpoint?.sandboxRecreate?.reconcileOpenClawInference ?? null });
    createdSandbox.delete();
  }
  events.push({ kind: "run", cmd });
  return createdSandbox.run(command) ?? { status: 0 };
};
	runner.runCapture = (command) => {
	  const cmd = _n(command);
	  if (cmd.includes("gateway info")) return "Gateway endpoint: http://127.0.0.1:8080";
	  if (cmd.includes("policy get") && cmd.includes("--output json")) return JSON.stringify({ scope: "sandbox", sandbox: "my-assistant", status: "effective", policy_source: "sandbox", hash: "fixture-policy", active_version: 1, policy: {} });
	  const createdIdentity = createdSandbox.capture(command);
	  if (createdIdentity !== null) return createdIdentity;
  if (cmd.includes("forward list")) return "SANDBOX BIND PORT PID STATUS";
  {
    const mockedCapture = require(${onboardScriptMocksPath}).mockOnboardRunCapture(command, {
      defaultCurlOutput: "ok",
    });
    if (mockedCapture !== null) return mockedCapture;
  }
  return "";
};
	const sourceSandbox = fixtureMocks.sandboxLifecycleFixture({
	  name: "my-assistant",
	  gpuEnabled: false,
	  ...(${JSON.stringify(agent)} === "openclaw" ? {} : { agent: ${JSON.stringify(agent)} }),
	  ...(${JSON.stringify(drift)} ? { provider: "nvidia-prod", nativeNvidiaProviderAttachment: { schemaVersion: 1, profileId: "nemoclaw-nvidia-inference-v1", providerName: "nemoclaw-nvidia-prod-v1", providerId: "11111111-2222-4333-8444-555555555555" } } : {}),
	}, { sandboxId: createdSandbox.state.sandboxId });
	registry.getSandbox = () => sourceSandbox;
	const createFixture = fixtureMocks.installVerifiedSandboxCreateFixture(registry, {
	  sandboxName: "my-assistant",
	  provider: ${JSON.stringify(drift ? "compatible-endpoint" : "nvidia-prod")},
	  model: "gpt-5.4",
      ...(${JSON.stringify(drift)} ? { endpointUrl: "https://api.example/v1", credentialEnv: "COMPATIBLE_API_KEY" } : {}),
	  getSandbox: registry.getSandbox,
      registerSandbox: (entry) => { registered = entry; },
	});
sandboxState.backupSandboxState = (name) => {
  events.push({ kind: "backup", name });
  const latestBackup = ${JSON.stringify(backupManifest)};
  require("node:fs").writeFileSync(require("node:path").join(latestBackup.backupPath, "rebuild-manifest.json"), JSON.stringify(latestBackup));
  return {
    success: true,
    backedUpDirs: ["workspace", "skills"],
    failedDirs: [],
    backedUpFiles: ["UPGRADE_MARKER.md"],
    failedFiles: [],
    manifest: latestBackup,
  };
};
sandboxState.restoreRecreatedSandboxState = (name, backupPath, options) => {
  events.push({ kind: "restore", name, backupPath, options });
  nativeConfig.agents.defaults.model.primary = "openai/gpt-4o";
  return {
    success: true,
    restoredDirs: ["workspace", "skills"],
    failedDirs: [],
    restoredFiles: ["UPGRADE_MARKER.md"],
    failedFiles: [],
  };
};
const preflight = require(${JSON.stringify(path.join(repoRoot, "src", "lib", "onboard", "preflight.ts"))});
preflight.checkPortAvailable = async () => ({ ok: true });
	childProcess.spawn = (...args) => {
	  const command = _n([args[0], ...(Array.isArray(args[1]) ? args[1] : [])]);
	  if (command.includes("sandbox create") && createdSandbox.state.lifecycleState === "deleted") createdSandbox.recreate(args.flat());
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.unref = () => {};
  child.pid = 4243;
  events.push({ kind: "spawn", cmd: command });
  process.nextTick(() => {
    child.stdout.emit("data", Buffer.from("Created sandbox: my-assistant\n"));
    child.emit("close", 0);
  });
  return child;
};
const { createSandbox } = require(${onboardPath});
(async () => {
  process.env.OPENSHELL_GATEWAY = "nemoclaw";
  process.env.NEMOCLAW_RECREATE_SANDBOX = ${JSON.stringify(force || drift ? "1" : "0")};
  const createArgs = fixtureMocks.sandboxCreateArgsWithVerifiedReservation(
    [null, "gpt-5.4", ${JSON.stringify(drift ? "compatible-endpoint" : "nvidia-prod")}, null, "my-assistant", null, null, null, ${JSON.stringify(agent)} === "openclaw" ? null : require(${JSON.stringify(path.join(repoRoot, "src/lib/agent/defs.ts"))}).loadAgent(${JSON.stringify(agent)}), null, null, null, []],
    createFixture,
  );
  if (${JSON.stringify(drift)}) createArgs[15] = { ...createArgs[15], endpointUrl: "https://api.example/v1", credentialEnv: "COMPATIBLE_API_KEY" };
  if (${JSON.stringify(agent)} !== "openclaw" && !${JSON.stringify(marked)}) createArgs[15] = { ...createArgs[15], recreateTransaction: { ...createArgs[15].recreateTransaction, freshSelection: true } };
  // Seed the durable checkpoint left by the interrupted invocation. The resumed
  // request carries only its existing transaction identity, never fresh authority.
  const interrupted = sessions.loadSession();
  if (${JSON.stringify(marked)}) interrupted.checkpoint.sandboxRecreate.reconcileOpenClawInference = true;
  sessions.saveSession(interrupted);
  const sandboxName = await createSandbox(...createArgs);
  console.log(JSON.stringify({ sandboxName, events, nativeConfig, registered, sourceId: sourceSandbox.lifecycleLiveIdentityFingerprint, replacementId: createdSandbox.state.sandboxId }));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;
      fs.writeFileSync(scriptPath, script);

      const result = await runOnboardProcessAsync([scriptPath], {
        cwd: repoRoot,
        env: {
          ...process.env,
          ...ONBOARD_TEST_ENV,
          NEMOCLAW_DASHBOARD_PORT: isolatedDashboardPort(tmpDir),
          HOME: tmpDir,
          PATH: `${fakeBin}:${process.env.PATH || ""}`,
          NEMOCLAW_NON_INTERACTIVE: "1",
        },
        timeoutMs: 45_000,
        context,
      });

      assert.equal(result.status, 0, result.stderr);
      const payloadLine = result.stdout
        .trim()
        .split("\n")
        .slice()
        .reverse()
        .find((line) => line.startsWith("{") && line.endsWith("}"));
      assert.ok(payloadLine, `expected JSON payload in stdout:\n${result.stdout}`);
      const payload = JSON.parse(payloadLine);

      const events = payload.events as Array<{
        kind: string;
        cmd?: string;
        name?: string;
        backupPath?: string;
        options?: { targetAgentType?: string; keepReplacementDeepAgentsConfig?: boolean };
        primary?: string;
        reconcile?: true | null;
        preflight?: boolean;
      }>;
      const backupIndex = events.findIndex((e) => e.kind === "backup");
      const deleteIndex = events.findIndex(
        (e) => e.kind === "run" && (e.cmd || "").includes("sandbox delete"),
      );
      const restoreIndex = events.findIndex((e) => e.kind === "restore");

      assert.ok(backupIndex >= 0, "should call backupSandboxState before delete");
      assert.ok(deleteIndex > backupIndex, "backup must happen before sandbox delete");
      assert.ok(restoreIndex > deleteIndex, "restore must happen after sandbox recreate");
      const backupEvent = events[backupIndex];
      assert.equal(backupEvent?.name, "my-assistant", "backup target must match sandbox name");
      const restoreEvent = events[restoreIndex];
      assert.equal(
        restoreEvent?.backupPath,
        backupManifest.backupPath,
        "restore must use backup path",
      );
      assert.equal(restoreEvent?.options?.targetAgentType, agent);
      const deleteEvent = events.find((event) => event.kind === "delete");
      assert.equal(deleteEvent?.reconcile, drift || marked || null);
      const keepDcodeConfig = agent === "langchain-deepagents-code" && (drift || marked);
      assert.equal(deleteEvent?.preflight, keepDcodeConfig);
      assert.equal(
        restoreEvent?.options?.keepReplacementDeepAgentsConfig,
        keepDcodeConfig || undefined,
      );
      assert.equal(payload.nativeConfig.agents.defaults.model.primary, primary);
      const restart = events.find((event) => event.kind === "restart")?.primary;
      assert.equal(restart, agent === "openclaw" ? primary : undefined);
      // A Hermes recreate restarts the gateway after the restore so it mints an API key (#14661).
      const gatewayRestarts = events.filter((event) => event.kind === "gateway-restart");
      assert.equal(gatewayRestarts.length, agent === "hermes" ? 1 : 0);
      assert.deepEqual(payload.nativeConfig.custom, { retained: true });
      assert.equal(payload.registered.model, "gpt-5.4");
      assert.equal(
        payload.registered.lifecycleLiveIdentityFingerprint,
        createHash("sha256").update(payload.replacementId).digest("hex"),
      );
      assert.notEqual(payload.registered.lifecycleLiveIdentityFingerprint, payload.sourceId);
    },
  );

  it(
    "recreate-sandbox with NEMOCLAW_RECREATE_WITHOUT_BACKUP=1 skips backup",
    {
      timeout: 60_000,
    },
    async (context) => {
      const repoRoot = path.join(import.meta.dirname, "../..");
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "nemoclaw-onboard-recreate-skip-backup-"),
      );
      const fakeBin = path.join(tmpDir, "bin");
      const scriptPath = path.join(tmpDir, "recreate-skip-backup.js");
      const onboardPath = JSON.stringify(path.join(repoRoot, "src", "lib", "onboard.ts"));
      const runnerPath = JSON.stringify(path.join(repoRoot, "src", "lib", "runner.ts"));
      const registryPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "registry.ts"),
      );
      const sandboxStatePath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "sandbox.ts"),
      );
      fs.mkdirSync(fakeBin, { recursive: true });
      writeOkOpenshell(fakeBin);

      const script = String.raw`
	const runner = require(${runnerPath});
	const fixtureMocks = require(${onboardScriptMocksPath});
	fixtureMocks.mockStandaloneGatewayTeardownAuthority();
	fixtureMocks.mockManagedStateVolumeOnboardLifecycle();
	const _n = (c) => (Array.isArray(c) ? c.join(" ") : String(c)).replace(/'/g, "");
const registry = require(${registryPath});
const sandboxState = require(${sandboxStatePath});
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

const events = [];
const createdSandbox = fixtureMocks.createCreatedSandboxFixture({ lifecycleState: "created" });
runner.run = (command) => {
  const cmd = _n(command);
  const profileResult = fixtureMocks.mockProviderPreparationRun(command, "nemoclaw", "nemoclaw-mcp-v1", false);
  if (profileResult !== null) return profileResult;
  if (cmd.includes("sandbox delete") && createdSandbox.state.lifecycleState === "created") createdSandbox.delete();
  events.push({ kind: "run", cmd });
  return createdSandbox.run(command) ?? { status: 0 };
};
	runner.runCapture = (command) => {
	  const cmd = _n(command);
	  if (cmd.includes("gateway info")) return "Gateway endpoint: http://127.0.0.1:8080";
	  if (cmd.includes("policy get") && cmd.includes("--output json")) return JSON.stringify({ scope: "sandbox", sandbox: "my-assistant", status: "effective", policy_source: "sandbox", hash: "fixture-policy", active_version: 1, policy: {} });
	  const createdIdentity = createdSandbox.capture(command);
	  if (createdIdentity !== null) return createdIdentity;
  if (cmd.includes("forward list")) return "SANDBOX BIND PORT PID STATUS";
  {
    const mockedCapture = require(${onboardScriptMocksPath}).mockOnboardRunCapture(command, {
      defaultCurlOutput: "ok",
    });
    if (mockedCapture !== null) return mockedCapture;
  }
  return "";
};
	const sourceSandbox = fixtureMocks.sandboxLifecycleFixture({
	  name: "my-assistant",
	  gpuEnabled: false,
	}, { sandboxId: createdSandbox.state.sandboxId });
	registry.getSandbox = () => sourceSandbox;
	const createFixture = fixtureMocks.installVerifiedSandboxCreateFixture(registry, {
	  sandboxName: "my-assistant",
	  provider: "nvidia-prod",
	  model: "gpt-5.4",
	  getSandbox: registry.getSandbox,
	});

sandboxState.backupSandboxState = () => {
  events.push({ kind: "backup" });
  return { success: true, backedUpDirs: [], failedDirs: [], backedUpFiles: [], failedFiles: [] };
};
sandboxState.restoreRecreatedSandboxState = () => {
  events.push({ kind: "restore" });
  return { success: true, restoredDirs: [], failedDirs: [], restoredFiles: [], failedFiles: [] };
};

const preflight = require(${JSON.stringify(path.join(repoRoot, "src", "lib", "onboard", "preflight.ts"))});
preflight.checkPortAvailable = async () => ({ ok: true });

	childProcess.spawn = (...args) => {
	  const command = _n([args[0], ...(Array.isArray(args[1]) ? args[1] : [])]);
	  if (command.includes("sandbox create") && createdSandbox.state.lifecycleState === "deleted") createdSandbox.recreate(args.flat());
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.unref = () => {};
  child.pid = 4244;
  events.push({ kind: "spawn", cmd: command });
  process.nextTick(() => {
    child.stdout.emit("data", Buffer.from("Created sandbox: my-assistant\n"));
    child.emit("close", 0);
  });
  return child;
};

const { createSandbox } = require(${onboardPath});

(async () => {
  process.env.OPENSHELL_GATEWAY = "nemoclaw";
  process.env.NEMOCLAW_RECREATE_SANDBOX = "1";
  process.env.NEMOCLAW_RECREATE_WITHOUT_BACKUP = "1";
	  const sandboxName = await createSandbox(...fixtureMocks.sandboxCreateArgsWithVerifiedReservation(
	    [null, "gpt-5.4", "nvidia-prod", null, "my-assistant", null, null, null, null, null, null, null, []],
	    createFixture,
	  ));
  console.log(JSON.stringify({ sandboxName, events }));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;
      fs.writeFileSync(scriptPath, script);

      const result = await runOnboardProcessAsync([scriptPath], {
        cwd: repoRoot,
        env: {
          ...process.env,
          ...ONBOARD_TEST_ENV,
          NEMOCLAW_DASHBOARD_PORT: isolatedDashboardPort(tmpDir),
          HOME: tmpDir,
          PATH: `${fakeBin}:${process.env.PATH || ""}`,
          NEMOCLAW_NON_INTERACTIVE: "1",
        },
        timeoutMs: 45_000,
        context,
      });

      assert.equal(result.status, 0, result.stderr);
      const payloadLine = result.stdout
        .trim()
        .split("\n")
        .slice()
        .reverse()
        .find((line) => line.startsWith("{") && line.endsWith("}"));
      assert.ok(payloadLine, `expected JSON payload in stdout:\n${result.stdout}`);
      const payload = JSON.parse(payloadLine);
      const events = payload.events as Array<{ kind: string }>;
      assert.ok(
        !events.some((e) => e.kind === "backup"),
        "should not call backupSandboxState when NEMOCLAW_RECREATE_WITHOUT_BACKUP=1",
      );
      assert.ok(
        !events.some((e) => e.kind === "restore"),
        "should not call restoreRecreatedSandboxState when no backup occurred",
      );
    },
  );

  it(
    "recreate-sandbox flag backs up and restores when existing sandbox is not ready",
    {
      timeout: 60_000,
    },
    async (context) => {
      const repoRoot = path.join(import.meta.dirname, "../..");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-onboard-recreate-notready-"));
      const backupManifest = prepareNativeBackupFixture(tmpDir, "openclaw");
      const fakeBin = path.join(tmpDir, "bin");
      const scriptPath = path.join(tmpDir, "recreate-notready.js");
      const onboardPath = JSON.stringify(path.join(repoRoot, "src", "lib", "onboard.ts"));
      const runnerPath = JSON.stringify(path.join(repoRoot, "src", "lib", "runner.ts"));
      const registryPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "registry.ts"),
      );
      const sandboxStatePath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "sandbox.ts"),
      );
      const processRecoveryPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "actions", "sandbox", "process-recovery.ts"),
      );

      fs.mkdirSync(fakeBin, { recursive: true });
      writeOkOpenshell(fakeBin);

      const script = String.raw`
	const runner = require(${runnerPath});
	const fixtureMocks = require(${onboardScriptMocksPath});
	fixtureMocks.mockStandaloneGatewayTeardownAuthority();
	fixtureMocks.mockManagedStateVolumeOnboardLifecycle();
	const _n = (c) => (Array.isArray(c) ? c.join(" ") : String(c)).replace(/'/g, "");
const registry = require(${registryPath});
const sandboxState = require(${sandboxStatePath});
const processRecovery = require(${processRecoveryPath});
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

const events = [];
processRecovery.beginUnregisteredOpenClawBackupQuiesce = async (sandboxName) => ({ ok: true, window: { sandboxName, kind: "backup" } });
processRecovery.prepareUnregisteredOpenClawPostRestoreDoctor = async ({ sandboxName, runtimeSelection }) => ({
  ok: true,
  window: { sandboxName, ...(runtimeSelection ? { runtimeSelection } : {}) },
});
processRecovery.finishUnregisteredOpenClawPostRestoreDoctor = async () => ({ ok: true });
processRecovery.abortUnregisteredOpenClawPostRestoreDoctor = async () => ({ ok: true });
const createdSandbox = fixtureMocks.createCreatedSandboxFixture({
  lifecycleState: "created",
  phase: "NotReady",
});
runner.run = (command) => {
  const cmd = _n(command);
  const profileResult = fixtureMocks.mockProviderPreparationRun(command, "nemoclaw", "nemoclaw-mcp-v1", false);
  if (profileResult !== null) return profileResult;
  if (cmd.includes("sandbox delete") && createdSandbox.state.lifecycleState === "created") createdSandbox.delete();
  events.push({ kind: "run", cmd });
  return createdSandbox.run(command) ?? { status: 0 };
};
	runner.runCapture = (command) => {
	  const cmd = _n(command);
	  if (cmd.includes("gateway info")) return "Gateway endpoint: http://127.0.0.1:8080";
	  if (cmd.includes("policy get") && cmd.includes("--output json")) return JSON.stringify({ scope: "sandbox", sandbox: "my-assistant", status: "effective", policy_source: "sandbox", hash: "fixture-policy", active_version: 1, policy: {} });
	  const createdIdentity = createdSandbox.capture(command);
	  if (createdIdentity !== null) return createdIdentity;
  if (cmd.includes("forward list")) return "SANDBOX BIND PORT PID STATUS";
  {
    const mockedCapture = require(${onboardScriptMocksPath}).mockOnboardRunCapture(command, {
      defaultCurlOutput: "ok",
    });
    if (mockedCapture !== null) return mockedCapture;
  }
  return "";
};
	const sourceSandbox = fixtureMocks.sandboxLifecycleFixture({
	  name: "my-assistant",
	  gpuEnabled: false,
	}, { sandboxId: createdSandbox.state.sandboxId });
	registry.getSandbox = () => sourceSandbox;
	const createFixture = fixtureMocks.installVerifiedSandboxCreateFixture(registry, {
	  sandboxName: "my-assistant",
	  provider: "nvidia-prod",
	  model: "gpt-5.4",
	  getSandbox: registry.getSandbox,
	});

sandboxState.backupSandboxState = (name) => {
  events.push({ kind: "backup", name });
  const latestBackup = ${JSON.stringify(backupManifest)};
  require("node:fs").writeFileSync(require("node:path").join(latestBackup.backupPath, "rebuild-manifest.json"), JSON.stringify(latestBackup));
  return {
    success: true,
    backedUpDirs: ["workspace"],
    failedDirs: [],
    backedUpFiles: ["UPGRADE_MARKER.md"],
    failedFiles: [],
    manifest: latestBackup,
  };
};
sandboxState.restoreRecreatedSandboxState = (name, backupPath) => {
  events.push({ kind: "restore", name, backupPath });
  return {
    success: true,
    restoredDirs: ["workspace"],
    failedDirs: [],
    restoredFiles: ["UPGRADE_MARKER.md"],
    failedFiles: [],
  };
};

const preflight = require(${JSON.stringify(path.join(repoRoot, "src", "lib", "onboard", "preflight.ts"))});
preflight.checkPortAvailable = async () => ({ ok: true });

	childProcess.spawn = (...args) => {
	  const command = _n([args[0], ...(Array.isArray(args[1]) ? args[1] : [])]);
	  if (command.includes("sandbox create") && createdSandbox.state.lifecycleState === "deleted") {
	    createdSandbox.recreate(args.flat());
	    createdSandbox.setPhase("Ready");
	  }
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.unref = () => {};
  child.pid = 4245;
  events.push({ kind: "spawn", cmd: command });
  process.nextTick(() => {
    child.stdout.emit("data", Buffer.from("Created sandbox: my-assistant\n"));
    child.emit("close", 0);
  });
  return child;
};

const { createSandbox } = require(${onboardPath});

(async () => {
  process.env.OPENSHELL_GATEWAY = "nemoclaw";
  process.env.NEMOCLAW_RECREATE_SANDBOX = "1";
	  const sandboxName = await createSandbox(...fixtureMocks.sandboxCreateArgsWithVerifiedReservation(
	    [null, "gpt-5.4", "nvidia-prod", null, "my-assistant", null, null, null, null, null, null, null, []],
	    createFixture,
	  ));
  console.log(JSON.stringify({ sandboxName, events }));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;
      fs.writeFileSync(scriptPath, script);

      const result = await runOnboardProcessAsync([scriptPath], {
        cwd: repoRoot,
        env: {
          ...process.env,
          ...ONBOARD_TEST_ENV,
          NEMOCLAW_DASHBOARD_PORT: isolatedDashboardPort(tmpDir),
          HOME: tmpDir,
          PATH: `${fakeBin}:${process.env.PATH || ""}`,
          NEMOCLAW_NON_INTERACTIVE: "1",
        },
        timeoutMs: 45_000,
        context,
      });

      assert.equal(result.status, 0, result.stderr);
      const payloadLine = result.stdout
        .trim()
        .split("\n")
        .slice()
        .reverse()
        .find((line) => line.startsWith("{") && line.endsWith("}"));
      assert.ok(payloadLine, `expected JSON payload in stdout:\n${result.stdout}`);
      const payload = JSON.parse(payloadLine);

      const events = payload.events as Array<{
        kind: string;
        cmd?: string;
        name?: string;
        backupPath?: string;
      }>;
      const backupIndex = events.findIndex((e) => e.kind === "backup");
      const deleteIndex = events.findIndex(
        (e) => e.kind === "run" && (e.cmd || "").includes("sandbox delete"),
      );
      const restoreIndex = events.findIndex((e) => e.kind === "restore");
      const providerDetachCommands = events.filter(
        (event) => event.kind === "run" && event.cmd?.includes("sandbox provider detach"),
      );

      assert.ok(
        providerDetachCommands.length > 0,
        "should inspect providers for the existing sandbox",
      );
      assert.ok(backupIndex >= 0, "should call backupSandboxState for not-ready sandbox");
      assert.ok(deleteIndex > backupIndex, "backup must happen before sandbox delete");
      assert.ok(restoreIndex > deleteIndex, "restore must happen after sandbox recreate");
    },
  );

  it(
    "interactive mode prompts before reusing an existing ready sandbox",
    {
      timeout: 60_000,
    },
    async (context) => {
      const repoRoot = path.join(import.meta.dirname, "../..");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-onboard-interactive-reuse-"));
      const fakeBin = path.join(tmpDir, "bin");
      const scriptPath = path.join(tmpDir, "interactive-reuse.js");
      const onboardPath = JSON.stringify(path.join(repoRoot, "src", "lib", "onboard.ts"));
      const runnerPath = JSON.stringify(path.join(repoRoot, "src", "lib", "runner.ts"));
      const registryPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "registry.ts"),
      );
      const credentialsPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "credentials", "store.ts"),
      );

      fs.mkdirSync(fakeBin, { recursive: true });
      writeOkOpenshell(fakeBin);

      const script = String.raw`
	const runner = require(${runnerPath});
	const fixtureMocks = require(${onboardScriptMocksPath});
	fixtureMocks.mockStandaloneGatewayTeardownAuthority();
	fixtureMocks.mockManagedStateVolumeOnboardLifecycle();
const forwardService = fixtureMocks.installForwardServiceReachabilityFixture();
const _n = (c) => (Array.isArray(c) ? c.join(" ") : String(c)).replace(/'/g, "");
const registry = require(${registryPath});
const credentials = require(${credentialsPath});
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

const commands = [];
const createdSandbox = fixtureMocks.createCreatedSandboxFixture({ lifecycleState: "created" });
runner.run = (command, opts = {}) => {
  const cmd = _n(command);
  const profileResult = fixtureMocks.mockProviderPreparationRun(command, "nemoclaw", "nemoclaw-mcp-v1", false);
  if (profileResult !== null) return profileResult;
  if (cmd.includes("sandbox delete") && createdSandbox.state.lifecycleState === "created") createdSandbox.delete();
  const commandString = Array.isArray(command) ? command.join(" ") : String(command);
  if (cmd.includes("sandbox download")) {
    const parts = commandString.match(/'([^']*)'/g) || [];
    const downloadDir = Array.isArray(command)
      ? String(command[command.length - 1] || "")
      : parts.length
        ? parts[parts.length - 1].slice(1, -1)
        : null;
    if (downloadDir) {
      fs.mkdirSync(downloadDir, { recursive: true });
      fs.writeFileSync(
        path.join(downloadDir, "config.json"),
        JSON.stringify({ provider: "nvidia-prod", model: "gpt-5.4" }),
      );
    }
  }
  commands.push({ command: cmd, env: opts.env || null });
  return createdSandbox.run(command) ?? { status: 0 };
};
runner.runFile = (file, args = [], opts = {}) => {
  commands.push({ type: "runFile", command: _n([file, ...args]), file, args, env: opts.env || null });
  return { status: 0 };
};
	runner.runCapture = (command) => {
	  const cmd = _n(command);
	  if (cmd.includes("gateway info")) return "Gateway endpoint: http://127.0.0.1:8080";
	  if (cmd.includes("policy get") && cmd.includes("--output json")) return JSON.stringify({ scope: "sandbox", sandbox: "my-assistant", status: "effective", policy_source: "sandbox", hash: "fixture-policy", active_version: 1, policy: {} });
	  if (cmd.includes("openclaw config get agents.defaults.model.primary --json")) return JSON.stringify("inference/gpt-5.4");
	  const createdIdentity = createdSandbox.capture(command);
	  if (createdIdentity !== null) return createdIdentity;
	  if (cmd.includes("forward list")) return "SANDBOX BIND PORT PID STATUS";
	  return "";
	};
	registry.getSandbox = () => fixtureMocks.sandboxLifecycleFixture({
	  name: "my-assistant",
	  toolDisclosure: "progressive",
	}, { sandboxId: createdSandbox.state.sandboxId });

// Mock prompt to return "y" (reuse)
credentials.prompt = async () => "y";

childProcess.spawn = (...args) => {
  forwardService.recordSpawn(args);
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.unref = () => {};
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  commands.push({ command: _n([args[0], ...(Array.isArray(args[1]) ? args[1] : [])]), env: args[2]?.env || null });
  process.nextTick(() => {
    child.stdout.emit("data", Buffer.from("Created sandbox: my-assistant\n"));
    child.emit("close", 0);
  });
  return child;
};

const { createSandbox } = require(${onboardPath});

(async () => {
  process.env.OPENSHELL_GATEWAY = "nemoclaw";
  const sandboxName = await createSandbox(null, "gpt-5.4", "nvidia-prod", null, "my-assistant");
  console.log(JSON.stringify({ sandboxName, commands }));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;
      fs.writeFileSync(scriptPath, script);

      // Run WITHOUT NEMOCLAW_NON_INTERACTIVE to exercise interactive path
      const env: Record<string, string | undefined> = {
        ...process.env,
        ...ONBOARD_TEST_ENV,
        NEMOCLAW_DASHBOARD_PORT: isolatedDashboardPort(tmpDir),
        HOME: tmpDir,
        PATH: `${fakeBin}:${process.env.PATH || ""}`,
      };
      delete env["NEMOCLAW_NON_INTERACTIVE"];
      delete env["NEMOCLAW_RECREATE_SANDBOX"];
      const result = await runOnboardProcessAsync([scriptPath], {
        cwd: repoRoot,
        env,
        timeoutMs: 45_000,
        context,
      });

      assert.equal(result.status, 0, result.stderr);
      const payloadLine = result.stdout
        .trim()
        .split("\n")
        .slice()
        .reverse()
        .find((line) => line.startsWith("{") && line.endsWith("}"));
      assert.ok(payloadLine, `expected JSON payload in stdout:\n${result.stdout}`);
      const payload = JSON.parse(payloadLine);

      assert.equal(payload.sandboxName, "my-assistant", "should reuse when user answers y");
      assert.ok(
        payload.commands.every((entry: CommandEntry) => !entry.command.includes("sandbox create")),
        "should NOT recreate sandbox when user chooses to reuse",
      );
      assert.ok(
        payload.commands.every((entry: CommandEntry) => !entry.command.includes("sandbox delete")),
        "should NOT delete sandbox when user chooses to reuse",
      );
      assert.ok(
        result.stdout.includes("already exists"),
        "should show 'already exists' message in interactive mode",
      );
    },
  );

  it.for([
    { mode: "interactive", answer: "y", recreate: true, reconciliation: null },
    { mode: "interactive", answer: "n", recreate: false, reconciliation: null },
    { mode: "non-interactive", answer: "", recreate: true, reconciliation: null },
    {
      mode: "planned recreation",
      answer: "",
      recreate: true,
      journalOnly: true,
      forced: false,
      reconciliation: true,
    },
    {
      mode: "fresh preopened journal",
      answer: "",
      recreate: true,
      journalOnly: true,
      preopened: true,
      fresh: true,
      reconciliation: true,
    },
    {
      mode: "legacy preopened journal",
      answer: "",
      recreate: true,
      journalOnly: true,
      preopened: true,
      fresh: false,
      reconciliation: false,
    },
    {
      mode: "forced preopened journal",
      answer: "",
      recreate: true,
      journalOnly: true,
      preopened: true,
      fresh: true,
      forced: true,
      reconciliation: false,
    },
    {
      mode: "forced recreation",
      answer: "",
      recreate: true,
      journalOnly: true,
      forced: true,
      reconciliation: false,
    },
  ])(
    "$mode drift recreation with answer '$answer' preserves confirmation and reconciliation authority (#12667)",
    {
      timeout: 60_000,
    },
    async (
      {
        mode,
        answer,
        recreate,
        reconciliation,
        journalOnly = false,
        forced = false,
        preopened = false,
        fresh = false,
      },
      context,
    ) => {
      const repoRoot = path.join(import.meta.dirname, "../..");
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-onboard-selection-drift-"));
      const fakeBin = path.join(tmpDir, "bin");
      const scriptPath = path.join(tmpDir, "selection-drift.js");
      const onboardPath = JSON.stringify(path.join(repoRoot, "src", "lib", "onboard.ts"));
      const runnerPath = JSON.stringify(path.join(repoRoot, "src", "lib", "runner.ts"));
      const registryPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "registry.ts"),
      );
      const credentialsPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "credentials", "store.ts"),
      );

      fs.mkdirSync(fakeBin, { recursive: true });
      writeOkOpenshell(fakeBin);

      const script = String.raw`
	const runner = require(${runnerPath});
	const fixtureMocks = require(${onboardScriptMocksPath});
	fixtureMocks.mockStandaloneGatewayTeardownAuthority();
	fixtureMocks.mockManagedStateVolumeOnboardLifecycle();
	const _n = (c) => (Array.isArray(c) ? c.join(" ") : String(c)).replace(/'/g, "");
const registry = require(${registryPath});
const credentials = require(${credentialsPath});
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

const commands = [];
const createdSandbox = fixtureMocks.createCreatedSandboxFixture({ lifecycleState: "created" });
const sourceSandboxId = createdSandbox.state.sandboxId;
const prompts = [];
let reconciliationRecorded = null;
process.on("exit", () => console.log(JSON.stringify({ commands, prompts, reconciliationRecorded, sourceSandboxId, sandboxId: createdSandbox.state.sandboxId })));
runner.run = (command, opts = {}) => {
  const cmd = _n(command);
  const profileResult = fixtureMocks.mockProviderPreparationRun(command, "nemoclaw", "nemoclaw-mcp-v1", false);
  if (profileResult !== null) return profileResult;
  if (cmd.includes("sandbox delete") && ${journalOnly}) {
    reconciliationRecorded = require(${JSON.stringify(path.join(repoRoot, "src/lib/state/onboard-session.ts"))}).loadSession()?.checkpoint?.sandboxRecreate?.reconcileOpenClawInference === true;
    throw new Error("fixture: stop after journal persistence before deletion");
  }
  if (cmd.includes("sandbox delete") && createdSandbox.state.lifecycleState === "created") createdSandbox.delete();
  const commandString = Array.isArray(command) ? command.join(" ") : String(command);
  if (cmd.includes("sandbox download")) {
    const parts = commandString.match(/'([^']*)'/g) || [];
    const downloadDir = Array.isArray(command)
      ? String(command[command.length - 1] || "")
      : parts.length
        ? parts[parts.length - 1].slice(1, -1)
        : null;
    if (downloadDir) {
      fs.mkdirSync(downloadDir, { recursive: true });
      fs.writeFileSync(
        path.join(downloadDir, "config.json"),
        JSON.stringify({ provider: "openai-prod", model: "gpt-4o" }),
      );
    }
  }
  commands.push({ command: cmd, env: opts.env || null });
  return createdSandbox.run(command) ?? { status: 0 };
};
runner.runFile = (file, args = [], opts = {}) => {
  commands.push({ type: "runFile", command: _n([file, ...args]), file, args, env: opts.env || null });
  return { status: 0 };
};
	runner.runCapture = (command) => {
	  const cmd = _n(command);
	  if (cmd.includes("gateway info")) return "Gateway endpoint: http://127.0.0.1:8080";
	  if (cmd.includes("policy get") && cmd.includes("--output json")) return JSON.stringify({ scope: "sandbox", sandbox: "my-assistant", status: "effective", policy_source: "sandbox", hash: "fixture-policy", active_version: 1, policy: {} });
	  if (cmd.includes("openclaw config get agents.defaults.model.primary --json")) return JSON.stringify("openai/gpt-4o");
	  const createdIdentity = createdSandbox.capture(command);
	  if (createdIdentity !== null) return createdIdentity;
	  if (cmd.includes("forward list")) return "SANDBOX BIND PORT PID STATUS";
  {
    const mockedCapture = require(${onboardScriptMocksPath}).mockOnboardRunCapture(command, {
      defaultCurlOutput: "ok",
    });
    if (mockedCapture !== null) return mockedCapture;
  }
  return "";
};
	const sourceSandbox = fixtureMocks.sandboxLifecycleFixture({
	  name: "my-assistant",
	  toolDisclosure: "progressive",
	}, { sandboxId: createdSandbox.state.sandboxId });
	registry.getSandbox = () => sourceSandbox;
	const createFixture = fixtureMocks.installVerifiedSandboxCreateFixture(registry, {
	  sandboxName: "my-assistant",
	  provider: "nvidia-prod",
	  model: "gpt-5.4",
	  getSandbox: registry.getSandbox,
	});

const preflight = require(${JSON.stringify(path.join(repoRoot, "src", "lib", "onboard", "preflight.ts"))});
preflight.checkPortAvailable = async () => ({ ok: true });

credentials.prompt = async (question) => {
  prompts.push(question);
  return ${JSON.stringify(answer)};
};

	childProcess.spawn = (...args) => {
	  const command = _n([args[0], ...(Array.isArray(args[1]) ? args[1] : [])]);
	  if (command.includes("sandbox create") && createdSandbox.state.lifecycleState === "deleted") createdSandbox.recreate(args.flat());
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.unref = () => {};
  child.pid = 4242;
  commands.push({ command, env: args[2]?.env || null });
  process.nextTick(() => {
    child.stdout.emit("data", Buffer.from("Created sandbox: my-assistant\n"));
    child.emit("close", 0);
  });
  return child;
};

const { createSandbox } = require(${onboardPath});

(async () => {
  process.env.OPENSHELL_GATEWAY = "nemoclaw";
	  const createArgs = fixtureMocks.sandboxCreateArgsWithVerifiedReservation(
	    [null, "gpt-5.4", "nvidia-prod", null, "my-assistant", null, null, null, null, null, null, null, []],
	    createFixture,
	  );
  if (${preopened}) {
    createArgs[15].recreateTransaction = { ...createArgs[15].recreateTransaction, ...(${fresh} ? { freshSelection: true } : {}) };
  }
  if (${journalOnly} && !${preopened}) {
    // Exercise a new lower-layer journal, with recreation planned but not necessarily forced.
    createArgs[15] = { ...createArgs[15], recreate: true, recreateTransaction: undefined };
    const sessions = require(${JSON.stringify(path.join(repoRoot, "src/lib/state/onboard-session.ts"))});
    sessions.updateSession((session) => {
      delete session.checkpoint.sandboxRecreate;
      return session;
    });
  }
  const sandboxName = await createSandbox(...createArgs);
  console.log(JSON.stringify({ sandboxName, commands }));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;
      fs.writeFileSync(scriptPath, script);

      const env: Record<string, string | undefined> = {
        ...process.env,
        ...ONBOARD_TEST_ENV,
        NEMOCLAW_DASHBOARD_PORT: isolatedDashboardPort(tmpDir),
        HOME: tmpDir,
        PATH: `${fakeBin}:${process.env.PATH || ""}`,
        NEMOCLAW_RECREATE_WITHOUT_BACKUP: "1",
      };
      env["NEMOCLAW_NON_INTERACTIVE"] = mode !== "interactive" ? "1" : undefined;
      env["NEMOCLAW_RECREATE_SANDBOX"] = forced ? "1" : undefined;
      const result = await runOnboardProcessAsync([scriptPath], {
        cwd: repoRoot,
        env,
        timeoutMs: 45_000,
        context,
      });

      assert.equal(result.status, journalOnly ? 1 : recreate ? 0 : 1, result.stderr);
      const payloadLine = result.stdout
        .trim()
        .split("\n")
        .slice()
        .reverse()
        .find((line) => line.startsWith("{") && line.endsWith("}"));
      assert.ok(payloadLine, `expected JSON payload in stdout:\n${result.stdout}`);
      const payload = JSON.parse(payloadLine);
      assert.equal(payload.reconciliationRecorded, reconciliation);
      const completedRecreation = recreate && !journalOnly;

      assert.equal(
        payload.commands.some((entry: CommandEntry) =>
          /sandbox.*delete/.test(String(entry.command)),
        ),
        completedRecreation,
        "sandbox delete must match the confirmation decision",
      );
      assert.equal(
        payload.commands.some((entry: CommandEntry) =>
          /sandbox.*create/.test(String(entry.command)),
        ),
        completedRecreation,
        "sandbox create must match the confirmation decision",
      );
      assert.equal(payload.sandboxId !== payload.sourceSandboxId, completedRecreation);
      assert.equal(
        result.stdout.includes("requested inference selection changed"),
        mode === "interactive",
      );
      assert.equal(
        payload.prompts.some((question: string) => question.includes("Recreate sandbox")),
        mode === "interactive",
      );
    },
  );

  it(
    "interactive mode auto-recreates when existing sandbox is not ready",
    {
      timeout: 60_000,
    },
    async (context) => {
      const repoRoot = path.join(import.meta.dirname, "../..");
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "nemoclaw-onboard-interactive-notready-"),
      );
      const fakeBin = path.join(tmpDir, "bin");
      const scriptPath = path.join(tmpDir, "interactive-notready.js");
      const onboardPath = JSON.stringify(path.join(repoRoot, "src", "lib", "onboard.ts"));
      const runnerPath = JSON.stringify(path.join(repoRoot, "src", "lib", "runner.ts"));
      const registryPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "state", "registry.ts"),
      );
      const credentialsPath = JSON.stringify(
        path.join(repoRoot, "src", "lib", "credentials", "store.ts"),
      );

      fs.mkdirSync(fakeBin, { recursive: true });
      writeOkOpenshell(fakeBin);

      const script = String.raw`
	const runner = require(${runnerPath});
	const fixtureMocks = require(${onboardScriptMocksPath});
	fixtureMocks.mockStandaloneGatewayTeardownAuthority();
	fixtureMocks.mockManagedStateVolumeOnboardLifecycle();
	const _n = (c) => (Array.isArray(c) ? c.join(" ") : String(c)).replace(/'/g, "");
const registry = require(${registryPath});
const credentials = require(${credentialsPath});
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

const commands = [];
const createdSandbox = fixtureMocks.createCreatedSandboxFixture({
  lifecycleState: "created",
  phase: "NotReady",
});
runner.run = (command, opts = {}) => {
  const cmd = _n(command);
  const profileResult = fixtureMocks.mockProviderPreparationRun(command, "nemoclaw", "nemoclaw-mcp-v1", false);
  if (profileResult !== null) return profileResult;
  if (cmd.includes("sandbox delete") && createdSandbox.state.lifecycleState === "created") createdSandbox.delete();
  commands.push({ command: cmd, env: opts.env || null });
  return createdSandbox.run(command) ?? { status: 0 };
};
	runner.runCapture = (command) => {
	  // Existing sandbox that is NOT ready initially, becomes Ready after recreation
	  const cmd = _n(command);
	  if (cmd.includes("gateway info")) return "Gateway endpoint: http://127.0.0.1:8080";
	  if (cmd.includes("policy get") && cmd.includes("--output json")) return JSON.stringify({ scope: "sandbox", sandbox: "my-assistant", status: "effective", policy_source: "sandbox", hash: "fixture-policy", active_version: 1, policy: {} });
	  const createdIdentity = createdSandbox.capture(command);
	  if (createdIdentity !== null) return createdIdentity;
	  if (cmd.includes("forward list")) return "SANDBOX BIND PORT PID STATUS";
  {
    const mockedCapture = require(${onboardScriptMocksPath}).mockOnboardRunCapture(command, {
      defaultCurlOutput: "ok",
    });
    if (mockedCapture !== null) return mockedCapture;
  }
  return "";
};
	const sourceSandbox = fixtureMocks.sandboxLifecycleFixture({
	  name: "my-assistant",
	  toolDisclosure: "progressive",
	}, { sandboxId: createdSandbox.state.sandboxId });
	registry.getSandbox = () => sourceSandbox;
	const createFixture = fixtureMocks.installVerifiedSandboxCreateFixture(registry, {
	  sandboxName: "my-assistant",
	  provider: "nvidia-prod",
	  model: "gpt-5.4",
	  getSandbox: registry.getSandbox,
	});

const preflight = require(${JSON.stringify(path.join(repoRoot, "src", "lib", "onboard", "preflight.ts"))});
preflight.checkPortAvailable = async () => ({ ok: true });

// User confirms recreation when prompted
credentials.prompt = async () => "y";

const fakeSpawn = (...args) => {
  const command = _n([args[0], ...(Array.isArray(args[1]) ? args[1] : [])]);
  if (command.includes("sandbox create") && createdSandbox.state.lifecycleState === "deleted") {
    createdSandbox.recreate(args.flat());
    createdSandbox.setPhase("Ready");
  }
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.unref = () => {};
  child.pid = 4242;
  commands.push({ command, env: args[2]?.env || null });
  process.nextTick(() => {
    child.stdout.emit("data", Buffer.from("Created sandbox: my-assistant\n"));
    child.emit("close", 0);
  });
  return child;
};
	childProcess.spawn = (...args) => {
	  return fakeSpawn(...args);
	};

// Also patch spawn inside the compiled sandbox-create-stream module.
// It imports spawn at load time from "node:child_process", so patching the
// childProcess object above does not reach it. Patch the cached module
// directly so streamSandboxCreate (called by createSandbox) doesn't spawn
// a real bash process that tries to hit a live gateway.
const sandboxCreateStreamMod = require(${JSON.stringify(path.join(repoRoot, "src", "lib", "sandbox", "create-stream.ts"))});
const _origStreamCreate = sandboxCreateStreamMod.streamSandboxCreate;
sandboxCreateStreamMod.streamSandboxCreate = (command, env, options = {}) => {
  return _origStreamCreate(command, env, { ...options, spawnImpl: fakeSpawn });
};

const { createSandbox } = require(${onboardPath});

(async () => {
  process.env.OPENSHELL_GATEWAY = "nemoclaw";
	  const sandboxName = await createSandbox(...fixtureMocks.sandboxCreateArgsWithVerifiedReservation(
	    [null, "gpt-5.4", "nvidia-prod", null, "my-assistant", null, null, null, null, null, null, null, []],
	    createFixture,
	  ));
  console.log(JSON.stringify({ sandboxName, commands }));
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;
      fs.writeFileSync(scriptPath, script);

      // Run WITHOUT NEMOCLAW_NON_INTERACTIVE to exercise interactive path
      const env: Record<string, string | undefined> = {
        ...process.env,
        ...ONBOARD_TEST_ENV,
        NEMOCLAW_DASHBOARD_PORT: isolatedDashboardPort(tmpDir),
        HOME: tmpDir,
        PATH: `${fakeBin}:${process.env.PATH || ""}`,
        NEMOCLAW_RECREATE_WITHOUT_BACKUP: "1",
      };
      delete env["NEMOCLAW_NON_INTERACTIVE"];
      delete env["NEMOCLAW_RECREATE_SANDBOX"];
      const result = await runOnboardProcessAsync([scriptPath], {
        cwd: repoRoot,
        env,
        timeoutMs: 45_000,
        context,
      });

      assert.equal(result.status, 0, result.stderr);
      const payloadLine = result.stdout
        .trim()
        .split("\n")
        .slice()
        .reverse()
        .find((line) => line.startsWith("{") && line.endsWith("}"));
      assert.ok(payloadLine, `expected JSON payload in stdout:\n${result.stdout}`);
      const payload = JSON.parse(payloadLine);

      assert.ok(
        payload.commands.some((entry: CommandEntry) => entry.command.includes("sandbox delete")),
        "should delete not-ready sandbox after user confirms",
      );
      assert.ok(
        payload.commands.some((entry: CommandEntry) => entry.command.includes("sandbox create")),
        "should recreate sandbox when existing one is not ready",
      );
      assert.ok(result.stdout.includes("not ready"), "should mention sandbox is not ready");
    },
  );
});
