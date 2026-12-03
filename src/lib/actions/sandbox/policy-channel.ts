// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import {
  getTelemetryTarget,
  isTelemetryOperationActive,
  recordTelemetryTarget,
  finishTelemetryOperation,
} from "../telemetry/operation";
import type { TelemetryOutcome, TelemetryState } from "../../domain/telemetry/event";

import {
  runOpenshell,
  buildSelectedOpenShellSubprocessEnv,
} from "../../adapters/openshell/runtime";
import { type AgentDefinition, loadAgent } from "../../agent/defs";
import { CLI_DISPLAY_NAME, CLI_NAME } from "../../cli/branding";
import { isNonInteractiveEnv, isNonInteractiveSession } from "../../core/non-interactive";
import {
  prompt as askPrompt,
  getCredential,
  normalizeCredentialValue,
} from "../../credentials/store";
import {
  type PolicyAddOptions,
  type PolicyBaselineOptions,
  type PolicyRemoveOptions,
  parsePolicyAddOptions,
} from "../../domain/policy-channel";
import { recoverNamedGatewayRuntime } from "../../gateway-runtime-action";
import { gatewayStartGuidance } from "../../gateway-start-guidance";
import {
  type ChannelManifest,
  createBuiltInChannelManifestRegistry,
  createBuiltInMessagingHookRegistry,
  createBuiltInRenderTemplateResolver,
  createMessagingPreEnableHookInputs,
  planCredentialConflictChecks,
  describeCredentialConflict,
  findChannelConflicts,
  getMessagingManifestAvailabilityContext,
  hasVerifiedCredentialMatch,
  isMessagingChannelSupportedByAgent,
  isMessagingHookConflictError,
  markPlanChannelPendingRemoval,
  MessagingHostStateApplier,
  MessagingSetupApplier,
  MessagingWorkflowPlanner,
  MESSAGING_CREDENTIAL_PROVIDER_TYPE,
  runMessagingHook,
  type MessagingHookRegistry,
  type MessagingOpenShellRunner,
  type SandboxMessagingChannelPlan,
  type SandboxMessagingPlan,
  toMessagingAgentId,
  tryGetMessagingAgentId,
} from "../../messaging";
import type { AcceptedMessagingConflict } from "../../messaging/applier/conflict-detection/accepted-conflicts";
import type { ConflictMatch } from "../../messaging/applier/conflict-detection/types";
import type { GooglechatNonInteractiveAudienceCapability } from "../../messaging/channels/googlechat/hooks/tunnel-audience-gate";
import {
  hydrateMessagingChannelConfig,
  type MessagingChannelConfig,
} from "../../messaging-channel-config";
import { filterSetupPolicyPresetsForAgent } from "../../onboard/agent-policy-presets";
import {
  bridgeProviderNamesForChannel,
  bridgeSecretEnvsForChannel,
  collectMessagingBridgeTokenDefs,
  staticMessagingProviderTypeForChannel,
} from "../../onboard/messaging-bridge-provider";
import {
  getMessagingChannelConfigFromPlan,
  getStoredMessagingChannelConfig,
} from "../../onboard/messaging-config";
import type { MessagingTokenDef } from "../../onboard/messaging-prep";
import { getMessagingToken } from "../../onboard/messaging-token";
import * as policies from "../../policy";
import {
  digestBaselineEntry,
  getBaselineExclusionFeatureImpact,
  isProtectedBaselineExclusionKey,
  listBaselineEntryKeys,
  renderBaselineEntryScope,
} from "../../policy/baseline-exclusion";
import { formatPolicyListPresetRow } from "../../policy/policy-list-display";
import type { PolicyObject } from "../../policy/preset-parsing";
import { redactFullWithUrls, shellQuote } from "../../runner";
import {
  type ChannelDef,
  channelUsesInSandboxQrPairing,
  clearChannelTokens,
  getChannelDef,
  getChannelTokenKeys,
  knownChannelNames,
  persistChannelTokens,
} from "../../sandbox/channels";
import { hashCredential } from "../../security/credential-hash";
import { withSandboxMutationLock } from "../../state/mcp-lifecycle-lock";
import * as onboardSession from "../../state/onboard-session";
import * as registry from "../../state/registry";
import { isDockerRuntimeDown, printDockerRuntimeDownGuidance } from "./gateway-failure-classifier";
import {
  gatewayRegistryCommand,
  getKnownSandboxTargetGatewayName,
  getSandboxRegistryLocation,
  getSandboxTargetGatewayName,
} from "./gateway-target";
import { ensureMessagingHostForwardAfterRebuild } from "./messaging-host-forward-lifecycle";
import { policyChannelDependencies } from "./policy-channel-dependencies";
import { refreshSandboxPolicyContextFile } from "./policy-context-refresh";
import { executeSandboxExecCommand } from "../../adapters/sandbox/command-transport";
import { SandboxCommandTransportError } from "../../adapters/sandbox/command-transport";

const isNonInteractive = () => isNonInteractiveSession();

function telemetryGatewayName(sandboxName: string): string {
  if (!isTelemetryOperationActive()) return "";
  try {
    return getKnownSandboxTargetGatewayName(sandboxName) ?? "";
  } catch {
    return "";
  }
}

function recordConfigurationResult(
  sandboxName: string,
  outcome: TelemetryOutcome,
  state: TelemetryState,
): void {
  if (!isTelemetryOperationActive()) return;
  const gatewayName = telemetryGatewayName(sandboxName);
  const previous = getTelemetryTarget(sandboxName, gatewayName);
  if (outcome === "no_change" && previous?.outcome === "completed") return;
  if (
    outcome !== "completed" &&
    state === "unchanged" &&
    previous &&
    ["applied", "pending", "partial"].includes(previous.state)
  )
    state = "partial";
  recordTelemetryTarget({ scope: "configuration", sandboxName, gatewayName, outcome, state });
}

async function exitConfigurationFailure(sandboxName: string): Promise<never> {
  recordConfigurationResult(sandboxName, "failed", "unchanged");
  await finishTelemetryOperation(1);
  return process.exit(1);
}

function removeDisabledChannelAgentConfigOrExit(
  sandboxName: string,
  channelId: string,
  plan: SandboxMessagingPlan,
): void {
  try {
    const runtime = policyChannelDependencies.resolveConfigRuntimeSelection(sandboxName);
    const runMessagingOpenshell: MessagingOpenShellRunner = (args, options = {}) =>
      runOpenshell(["-g", runtime.gatewayName, ...args], {
        env: buildSelectedOpenShellSubprocessEnv(runtime, options.env),
        replaceEnv: true,
        ignoreError: options.ignoreError,
        input: options.input,
        stdio: options.stdio as never,
      });
    MessagingSetupApplier.removeDisabledChannelAgentConfigAtOpenShell(plan, channelId, {
      runOpenshell: runMessagingOpenshell,
    });
  } catch (error) {
    console.error(
      `  Could not remove '${channelId}' from the sandbox agent config: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    console.error(
      `  Channel '${channelId}' remains disabled; fix the sandbox config error and re-run: ${CLI_NAME} ${sandboxName} channels remove ${channelId}`,
    );
    recordConfigurationResult(sandboxName, "failed", "partial");
    process.exit(1);
  }
}

/**
 * Report that `NEMOCLAW_NON_INTERACTIVE=1` leaves no interactive picker, and
 * exit non-zero.
 */
function exitPresetNameRequired(usage: string): never {
  console.error("  Non-interactive mode requires a preset name.");
  console.error(`  Usage: ${usage}`);
  process.exit(1);
}

/**
 * Report that no picker can run in this session, and exit non-zero.
 *
 * Separate from `exitPresetNameRequired` because the conditions differ. That
 * one means the operator set `NEMOCLAW_NON_INTERACTIVE=1`. This one means
 * stdin is not a terminal, or closed, while that variable was unset, so naming
 * the variable would misdirect whoever reads the boot-unit log.
 */
function exitPromptStdinClosed(usage: string): never {
  console.error("  No input available on stdin, so the preset picker cannot prompt.");
  console.error(`  Usage: ${usage}`);
  process.exit(1);
}

/**
 * Await an interactive preset picker and convert a prompt EOF into exit 1.
 *
 * A boot unit that pipes or closes stdin without setting
 * `NEMOCLAW_NON_INTERACTIVE=1` reaches the picker, and the prompt then hits
 * EOF. Before #7418 the picker promise never settled, so the command exited 0
 * having changed nothing. Automation could not distinguish an applied preset
 * from a no-op. Any other failure propagates unchanged.
 */
async function pickPresetOrExit(
  pick: () => Promise<string | null>,
  usage: string,
): Promise<string | null> {
  try {
    return await pick();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "EOF") throw error;
    exitPromptStdinClosed(usage);
  }
}

type ChannelMutationOptions = {
  channel?: string;
  dryRun?: boolean;
  force?: boolean;
};

function withSandboxMutationLockUnlessPreview<T>(
  sandboxName: string,
  dryRun: boolean | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const run = async () => {
    try {
      return await operation();
    } catch (error) {
      const previous = getTelemetryTarget(sandboxName, telemetryGatewayName(sandboxName));
      recordConfigurationResult(
        sandboxName,
        "failed",
        previous && ["applied", "pending", "partial"].includes(previous.state)
          ? "partial"
          : "unavailable",
      );
      throw error;
    }
  };
  if (dryRun) return run();
  return withSandboxMutationLock(sandboxName, run);
}

/**
 * Internal composition dependencies for channel mutation.
 *
 * The Google Chat capability is intentionally absent from the public CLI
 * composition. The channels stop/start live E2E helper supplies it directly so environment
 * variables and predictable sandbox names cannot enable non-interactive
 * audience enrollment in ordinary production execution.
 */
export interface AddSandboxChannelDependencies {
  readonly googlechatNonInteractiveAudienceCapability?: GooglechatNonInteractiveAudienceCapability;
  readonly preEnableHookRegistry?: MessagingHookRegistry;
  readonly upsertMessagingProviders?: typeof policyChannelDependencies.upsertMessagingProviders;
}

const messagingManifestRegistry = createBuiltInChannelManifestRegistry();

const useColor = !process.env.NO_COLOR && !!process.stdout.isTTY;
const trueColor =
  useColor && (process.env.COLORTERM === "truecolor" || process.env.COLORTERM === "24bit");
const G = useColor ? (trueColor ? "\x1b[38;2;118;185;0m" : "\x1b[38;5;148m") : "";
const R = useColor ? "\x1b[0m" : "";
const YW = useColor ? "\x1b[1;33m" : "";

/**
 * Handle `nemoclaw <sandbox> policy-add [flags]`. Supports three mutually
 * exclusive modes: interactive preset picker (default), `--from-file <path>`
 * for a single custom preset YAML, and `--from-dir <path>` for every
 * `.yaml`/`.yml` file in a directory. `--dry-run` previews without applying,
 * `--yes`/`-y`/`--force` (or `NEMOCLAW_NON_INTERACTIVE=1`) skips the
 * confirmation prompt. `--from-dir` applies non-hidden files in lexicographic
 * order and aborts at the first failure (already-applied presets are not
 * rolled back). Naming an already-applied preset compares the preset content
 * against the live policy: a match is a successful no-op, while drift (an
 * edited preset file) re-applies the preset through the normal path (#7323).
 * Names owned by a custom (--from-file) preset are refused; re-apply those
 * with `--from-file`.
 */
export async function addSandboxPolicy(
  sandboxName: string,
  options: PolicyAddOptions = {},
): Promise<void> {
  return withSandboxMutationLockUnlessPreview(sandboxName, options.dryRun, () =>
    addSandboxPolicyUnlocked(sandboxName, options),
  );
}

async function addSandboxPolicyUnlocked(
  sandboxName: string,
  options: PolicyAddOptions,
): Promise<void> {
  const {
    dryRun,
    skipConfirm,
    source,
    presetArg,
    trustedPrivateHosts,
    commandTrustedPrivateHosts,
  } = parsePolicyAddOptions(options);

  if (source.kind === "error") {
    console.error(`  ${source.message}`);
    return await exitConfigurationFailure(sandboxName);
  }

  if (source.kind === "file") {
    const prepared = await prepareExternalPolicyPresets(
      [source.path],
      trustedPrivateHosts,
      commandTrustedPrivateHosts,
    );
    if (!prepared) {
      return await exitConfigurationFailure(sandboxName);
    }
    const ok = await applyExternalPreset(sandboxName, prepared[0], {
      dryRun,
      yes: skipConfirm,
    });
    if (!ok) {
      return await exitConfigurationFailure(sandboxName);
    }
    return;
  }

  if (source.kind === "dir") {
    const dirPath = source.path;
    const absDir = path.resolve(dirPath);
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
      console.error(`  Directory not found: ${dirPath}`);
      return await exitConfigurationFailure(sandboxName);
    }
    const files = fs
      .readdirSync(absDir, { withFileTypes: true })
      .filter(
        (ent: { name: string; isFile(): boolean }) =>
          ent.isFile() && !ent.name.startsWith(".") && /\.ya?ml$/i.test(ent.name),
      )
      .map((ent: { name: string }) => path.join(absDir, ent.name))
      .sort();
    if (files.length === 0) {
      console.error(`  No .yaml/.yml preset files in ${dirPath}`);
      return await exitConfigurationFailure(sandboxName);
    }
    if (commandTrustedPrivateHosts.length === 0) {
      for (const file of files) {
        const prepared = await prepareExternalPolicyPresets([file], trustedPrivateHosts, []);
        const preset = prepared?.[0];
        if (
          !preset ||
          !(await applyExternalPreset(sandboxName, preset, { dryRun, yes: skipConfirm }))
        ) {
          console.error(`  Aborting --from-dir: ${file} failed. Remaining presets not applied.`);
          return await exitConfigurationFailure(sandboxName);
        }
      }
      return;
    }

    // Command-line declarations are strict and must be consumed exactly once
    // across the whole directory. Prepare that batch before mutating policy so
    // an unused or duplicate declaration cannot partially apply the directory.
    const prepared = await prepareExternalPolicyPresets(files, trustedPrivateHosts, [
      ...commandTrustedPrivateHosts,
    ]);
    if (!prepared) {
      return await exitConfigurationFailure(sandboxName);
    }
    for (const preset of prepared) {
      if (!(await applyExternalPreset(sandboxName, preset, { dryRun, yes: skipConfirm }))) {
        console.error(
          `  Aborting --from-dir: ${preset.filePath} failed. Remaining presets not applied.`,
        );
        return await exitConfigurationFailure(sandboxName);
      }
    }
    return;
  }

  const sandboxAgent = registry.getSandbox(sandboxName)?.agent ?? null;
  const storedMessagingConfig = getStoredMessagingChannelConfig(
    sandboxName,
    safeLoadOnboardSession(),
  );
  const messagingPolicyOptions = storedMessagingConfig
    ? { messagingConfig: storedMessagingConfig }
    : {};
  const allPresets = filterSetupPolicyPresetsForAgent(
    policies.listPresets({ agent: sandboxAgent }),
    sandboxAgent,
  );
  const applied = await policies.getAppliedPresets(sandboxName);

  let answer = null;
  let reapplyState: policies.PresetPolicyState | null = null;
  if (presetArg) {
    const normalized = presetArg.trim().toLowerCase();
    const preset = allPresets.find((item: { name: string }) => item.name === normalized);
    if (!preset) {
      console.error(`  Unknown preset '${presetArg}'.`);
      console.error(
        `  Valid presets: ${allPresets.map((item: { name: string }) => item.name).join(", ")}`,
      );
      return await exitConfigurationFailure(sandboxName);
    }
    if (applied.includes(preset.name)) {
      // #7323: the registry name alone must not block a re-add. Users edit
      // preset files in place (for example to add `tls: skip` endpoints), so
      // compare the preset content against the live gateway policy and fall
      // through to a normal re-apply when it drifted.
      const customNames = (await policies.listCustomPresets(sandboxName)).map(
        (entry) => entry.name,
      );
      if (customNames.includes(preset.name)) {
        // A custom preset owns this name, so the built-in content is the
        // wrong comparison baseline; re-applying it would clobber the custom
        // policy and double-register the name.
        console.error(`  Preset '${preset.name}' was applied as a custom preset (--from-file).`);
        console.error(
          `  Edit and re-apply it with --from-file, or run '${CLI_NAME} ${sandboxName} policy remove ${preset.name}' first.`,
        );
        return await exitConfigurationFailure(sandboxName);
      }
      const appliedContent = await policies.loadPresetForSandbox(
        sandboxName,
        preset.name,
        messagingPolicyOptions,
      );
      if (!appliedContent) {
        console.error(`  Could not read the content of preset '${preset.name}'.`);
        return await exitConfigurationFailure(sandboxName);
      }
      const appliedState = await policies.getPresetContentGatewayState(sandboxName, appliedContent);
      if (appliedState === "match") {
        const needsOpenClawNpmCheck =
          preset.name === "npm" && (sandboxAgent === null || sandboxAgent === "openclaw");
        const npmCompatibilityState = needsOpenClawNpmCheck
          ? await policies.getOpenClawNpmCompatibilityState(sandboxName)
          : "match";
        if (npmCompatibilityState === "repair") {
          reapplyState = "drift";
          console.log(
            "  Preset 'npm' matches the live policy, but its OpenClaw compatibility overlay requires repair.",
          );
        } else if (npmCompatibilityState === "drift" || npmCompatibilityState === null) {
          console.error(
            npmCompatibilityState === null
              ? "  Could not verify the live OpenClaw npm compatibility overlay."
              : "  The live OpenClaw npm compatibility overlay has drifted from its reviewed state.",
          );
          console.error(
            "  No policy changes were made; inspect the live npm policy before retrying.",
          );
          return await exitConfigurationFailure(sandboxName);
        } else {
          // The desired state already holds: exit 0 so converging scripts can
          // call `policy add` idempotently, mirroring how applyPreset treats a
          // byte-identical re-application as a successful no-op.
          console.log(
            `  Preset '${preset.name}' is already applied and matches the live policy; nothing to do.`,
          );
          recordConfigurationResult(sandboxName, "no_change", "unchanged");
          return;
        }
      }
      if (appliedState === null) {
        // Live policy unreadable: drift is unverifiable, so refuse rather
        // than guess.
        console.error(`  Preset '${preset.name}' is already applied.`);
        console.error(
          "  Could not read the live sandbox policy to compare (is the sandbox gateway running?).",
        );
        return await exitConfigurationFailure(sandboxName);
      }
      if (appliedState !== "match") {
        // State-only notice: the downstream flow reports the dry-run,
        // confirmation, and apply outcomes.
        reapplyState = appliedState;
        console.log(
          appliedState === "drift"
            ? `  Preset '${preset.name}' no longer matches the live policy.`
            : `  Preset '${preset.name}' is recorded as applied but missing from the live policy.`,
        );
      }
    }
    answer = preset.name;
  } else {
    const usage = `${CLI_NAME} <sandbox> policy add <preset> [--yes] [--dry-run]`;
    if (isNonInteractiveEnv()) {
      exitPresetNameRequired(usage);
    }
    if (isNonInteractive()) {
      exitPromptStdinClosed(usage);
    }
    answer = await pickPresetOrExit(() => policies.selectFromList(allPresets, { applied }), usage);
  }
  if (!answer) {
    recordConfigurationResult(sandboxName, "cancelled", "unchanged");
    return;
  }

  const presetContent = await policies.loadPresetForSandbox(
    sandboxName,
    answer,
    messagingPolicyOptions,
  );
  if (!presetContent) {
    recordConfigurationResult(sandboxName, "failed", "unchanged");
    return;
  }

  if (reapplyState) {
    // A re-add replaces the recorded entries, so use the state-aware heading
    // instead of the fresh-add "would be opened" preview.
    policies.logPresetScopeForState(answer, presetContent, reapplyState);
  } else {
    policies.logPresetScope(presetContent);
  }
  const needsOpenClawNpmDisclosure =
    answer === "npm" && (sandboxAgent === null || sandboxAgent === "openclaw");
  const npmBaselineExcluded = false;
  if (needsOpenClawNpmDisclosure && !npmBaselineExcluded) {
    policies.logOpenClawNpmCompatibilityDisclosure();
  }

  const messagingAgent =
    sandboxAgent === "openclaw" || sandboxAgent === "hermes" ? sandboxAgent : undefined;
  const presetWarning = policies.getPresetValidationWarning(answer, { agent: messagingAgent });
  if (presetWarning) {
    console.log("");
    console.log(`  ${presetWarning}`);
    console.log("");
  }

  if (dryRun) {
    recordConfigurationResult(sandboxName, "checked", "unchanged");
    console.log("  --dry-run: no changes applied.");
    return;
  }

  if (!skipConfirm) {
    const confirm = await askPrompt(`  Apply '${answer}' to sandbox '${sandboxName}'? [Y/n]: `);
    if (confirm.trim().toLowerCase().startsWith("n")) {
      recordConfigurationResult(sandboxName, "cancelled", "unchanged");
      return;
    }
  }

  if (
    !(await policies.applyPreset(sandboxName, answer, {
      suppressDisclosure: true,
      ...messagingPolicyOptions,
    }))
  ) {
    return await exitConfigurationFailure(sandboxName);
  }
  await refreshSandboxPolicyContextFile(sandboxName);
}

/**
 * Apply one custom preset file (`--from-file`, or one entry of `--from-dir`)
 * to a sandbox. Loads and validates the file via `policies.loadPresetFromFile`,
 * prints the egress endpoints with a warning that custom targets are not
 * vetted, honors `dryRun` and `yes`, and delegates to
 * `policies.applyPresetContent`. Returns `true` on success, `false` on any
 * load/apply failure so the caller can decide whether to abort.
 */
async function prepareExternalPolicyPresets(
  filePaths: readonly string[],
  trustedPrivateHosts: readonly string[],
  commandTrustedPrivateHosts: readonly string[],
): Promise<policies.ExternalPolicyPreset[] | null> {
  const loaded: policies.ExternalPolicyPreset[] = [];
  for (const filePath of filePaths) {
    let preset;
    try {
      preset = policies.loadPresetFromFile(filePath);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`  Failed to load preset ${filePath}: ${message}`);
      return null;
    }
    if (!preset) return null;
    loaded.push({ filePath, ...preset });
  }
  try {
    return await policies.prepareTrustedPrivatePolicyPresets(loaded, trustedPrivateHosts, {
      requiredDeclarations: commandTrustedPrivateHosts,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`  Failed to prepare trusted private policy endpoints: ${message}`);
    return null;
  }
}

async function applyExternalPreset(
  sandboxName: string,
  loaded: policies.ExternalPolicyPreset,
  { dryRun, yes }: { dryRun: boolean; yes: boolean },
): Promise<boolean> {
  const scopeLines = policies.renderPresetScope(loaded.content);
  if (scopeLines.length > 0) {
    console.log(`  [${loaded.presetName}]`);
    for (const line of scopeLines) console.log(line);
    console.log(
      `  ${YW}Warning: custom preset targets are not vetted. Review hosts before applying.${R}`,
    );
  }

  if (dryRun) {
    recordConfigurationResult(sandboxName, "checked", "unchanged");
    console.log(`  --dry-run: '${loaded.presetName}' not applied.`);
    return true;
  }

  if (!yes) {
    const confirm = await askPrompt(
      `  Apply '${loaded.presetName}' from ${loaded.filePath} to sandbox '${sandboxName}'? [Y/n]: `,
    );
    if (confirm.trim().toLowerCase().startsWith("n")) {
      recordConfigurationResult(sandboxName, "cancelled", "unchanged");
      return true; // Preserve the existing batch continuation contract.
    }
  }

  try {
    const result = await policies.applyPresetContent(
      sandboxName,
      loaded.presetName,
      loaded.content,
      {
        custom: {
          sourcePath: path.resolve(loaded.filePath),
          ...(loaded.trustedPrivatePinCapability
            ? { trustedPrivatePinCapability: loaded.trustedPrivatePinCapability }
            : {}),
        },
        suppressDisclosure: true,
      },
    );
    if (result !== false) {
      await refreshSandboxPolicyContextFile(sandboxName);
    }
    return result !== false;
  } catch {
    console.error(`  Failed to apply preset '${loaded.presetName}': validation failed.`);
    return false;
  }
}

export async function listSandboxPolicies(sandboxName: string) {
  const sandboxEntry = registry.getSandbox(sandboxName);
  const builtin = policies.listPresets({ agent: sandboxEntry?.agent ?? null });
  const custom = await policies.listCustomPresets(sandboxName);
  const allPresets = [...builtin, ...custom];

  // getGatewayPresets returns null when gateway is unreachable, or an
  // array of matched preset names when reachable (possibly empty).
  const gatewayPresets = await policies.getGatewayPresets(sandboxName);

  const provenanceContext = {
    agentName: sandboxEntry?.agent ?? null,
  };

  console.log("");
  console.log(`  Policy presets for sandbox '${sandboxName}':`);
  allPresets.forEach((p: { name: string; description: string }) => {
    const observedInOpenShell = gatewayPresets ? gatewayPresets.includes(p.name) : null;
    console.log(
      formatPolicyListPresetRow({
        preset: p,
        provenanceContext,
        observedInOpenShell,
      }),
    );
  });

  if (gatewayPresets === null) {
    console.log("");
    // A null gateway result can be a transient Docker daemon outage rather
    // than a gateway-only problem. Name the runtime outage so the user
    // restarts Docker instead of assuming their local policy state drifted
    // (#4428).
    if (isDockerRuntimeDown(sandboxName)) {
      printDockerRuntimeDownGuidance(sandboxName, {
        writer: console.log,
        retryCommand: "policy-list",
      });
    } else {
      console.log("  ⚠ Could not query OpenShell — applied policy state is unavailable.");
    }
  }
  console.log("");
}

// ── Messaging channels ───────────────────────────────────────────

function resolveAgentForSandbox(sandboxName: string): AgentDefinition {
  const entry = registry.getSandbox(sandboxName);
  const agentName = entry?.agent || "openclaw";
  return loadAgent(agentName);
}

function knownManifestChannelNames(): string[] {
  return messagingManifestRegistry.list().map((manifest) => manifest.id);
}

function resolveChannelManifest(name: string): ChannelManifest | undefined {
  return messagingManifestRegistry.get(name.trim().toLowerCase());
}

function availableManifestChannelsForAgent(agent: AgentDefinition): ChannelManifest[] {
  return messagingManifestRegistry.listAvailable(
    getMessagingManifestAvailabilityContext(agent, messagingManifestRegistry.list()),
  );
}

function channelSupportedByAgent(manifest: ChannelManifest, agent: AgentDefinition): boolean {
  return isMessagingChannelSupportedByAgent(manifest, agent);
}

export function listSandboxChannels(sandboxName: string) {
  const agent = resolveAgentForSandbox(sandboxName);
  const availableChannels = availableManifestChannelsForAgent(agent);
  console.log("");
  console.log(`  Known messaging channels for sandbox '${sandboxName}':`);
  if (availableChannels.length === 0) {
    console.log("    (none supported by this agent)");
  }
  for (const manifest of availableChannels) {
    console.log(`    ${manifest.id} — ${manifest.description ?? manifest.displayName}`);
  }
  console.log("");
}

// Map a channel + token-env-key to the OpenShell provider name onboarding
// uses for it. Mirrors the names in src/lib/onboard.ts:3201-3221 so a
// channels-add upsert collides with (i.e. updates) the same provider that
// a later rebuild would have created from scratch.
function bridgeProviderName(sandboxName: string, channelName: string, envKey: string): string {
  const credential = messagingManifestRegistry
    .get(channelName)
    ?.credentials.find((entry) => entry.providerEnvKey === envKey);
  if (credential) {
    return credential.providerName.replaceAll("{sandboxName}", sandboxName);
  }
  return `${sandboxName}-${channelName}-bridge`;
}

// An ordinary add checks just the acquired credentials, including cached
// host-QR credentials. A forced add decides whether to offer a rebuild of
// the entire plan. Only verified matches for this add can travel with it.
function checkChannelAddConflict(
  sandboxName: string,
  channelName: string,
  acquired: Record<string, string>,
  plan: SandboxMessagingPlan,
  force: boolean,
): Pick<OverriddenChannelConflicts, "accepted" | "credentialRecovery"> {
  const accepted: AcceptedMessagingConflict[] = [];
  const credentialRecovery: string[] = [];
  const registryCli = gatewayRegistryCommand(CLI_NAME);
  let conflicts: ConflictMatch[];
  try {
    if (force) {
      const { incompleteChannels, requests } = planCredentialConflictChecks(plan);
      for (const channel of incompleteChannels) {
        credentialRecovery.push(
          `Refresh the missing credential identity with '${registryCli} ${sandboxName} channels add ${channel}' using its intended credential.`,
        );
      }
      conflicts = findChannelConflicts(sandboxName, requests, registry);
    } else {
      const credentialHashes = Object.fromEntries(
        Object.entries(acquired).map(([key, token]) => [key, hashCredential(token)]),
      );
      conflicts = Object.keys(credentialHashes).length
        ? findChannelConflicts(sandboxName, [{ channel: channelName, credentialHashes }], registry)
        : [];
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`  Could not verify messaging channel conflicts for ${channelName}: ${message}`);
    if (force) {
      console.log("  --force: proceeding without a completed messaging channel conflict check.");
      credentialRecovery.push("Correct the registry read error, then retry the credential check.");
      return { accepted, credentialRecovery };
    }
    console.error(
      `  Aborting: resolve the messaging channel conflict check for ${channelName} or re-run with --force.`,
    );
    process.exit(1);
  }
  let peerNeedsRefresh = false;
  for (const conflict of conflicts) {
    const message = describeCredentialConflict(conflict);
    if (!force) {
      console.error(`  Conflict: ${message}`);
      continue;
    }
    console.log(
      `  ${YW}⚠${R} ${message} Continuing may break both bridges (e.g. Telegram getUpdates 409).`,
    );
    if (hasVerifiedCredentialMatch(conflict)) {
      if (conflict.channel === channelName) accepted.push(conflict);
      else
        credentialRecovery.push(
          `Resolve the ${conflict.channel} credential conflict with '${conflict.sandbox}' before rebuilding. The override applies only to ${channelName}.`,
        );
    } else {
      peerNeedsRefresh = true;
      credentialRecovery.push(
        `Refresh the missing credential identity with '${registryCli} ${conflict.sandbox} channels add ${conflict.channel}' using the peer's intended credential.`,
      );
    }
  }
  if (peerNeedsRefresh) {
    credentialRecovery.push(
      "If the peer confirms a match you intend to share, repeat the peer add with --force to save its credential hash.",
      "If the peer offers a rebuild, decline it. If it queues the change, follow its recovery instructions before retrying here.",
    );
  }
  if (force || conflicts.length === 0) {
    if (conflicts.length)
      console.log("  --force: proceeding despite the messaging channel conflict above.");
    return { accepted, credentialRecovery };
  }
  console.error(
    `  Aborting: resolve the messaging channel conflict above, run \`${CLI_NAME} <sandbox> channels remove ${channelName}\` on the other sandbox, or re-run with --force.`,
  );
  process.exit(1);
}

// Channel-owned pre-enable checks run after `checkChannelAddConflict` so the
// shared credential axis is reported first. Hook failure policy controls
// whether registry read failures or detected conflicts require --force.
// An accepted hook conflict belongs to the channel whose hook ran. The plan
// can include channels that were enabled before this add.
async function checkMessagingPreEnableHooks(
  sandboxName: string,
  channelName: string,
  plan: SandboxMessagingPlan,
  force: boolean,
  injectedHookRegistry?: MessagingHookRegistry,
): Promise<"proceed" | "declined" | { readonly rebuildWarning: string }> {
  const requests = MessagingSetupApplier.listPreEnableChecks(plan);
  if (requests.length === 0) return "proceed";
  const abortOnFailure = requests.some((request) => (request.onFailure ?? "abort") === "abort");

  let registryEntries: ReturnType<typeof registry.listSandboxes>["sandboxes"];
  try {
    registryEntries = registry.listSandboxes().sandboxes;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (abortOnFailure && !force) {
      console.error(`  Could not verify messaging pre-enable checks: ${message}`);
      console.error(
        `  Aborting: resolve the messaging pre-enable check for ${channelName} or re-run with --force.`,
      );
      process.exit(1);
    }
    console.log(`  ${YW}⚠${R} Could not verify messaging pre-enable checks: ${message}`);
    return abortOnFailure
      ? {
          rebuildWarning:
            "A required channel check could not read the registry. Correct the read error before rebuilding.",
        }
      : "proceed";
  }

  const hookRegistry =
    injectedHookRegistry ??
    policyChannelDependencies.createMessagingHostForwardPreEnableHookRegistry();
  const currentGatewayName = getSandboxTargetGatewayName(sandboxName);
  const additionalInputs = createMessagingPreEnableHookInputs({
    currentSandbox: sandboxName,
    currentGatewayName,
    registryEntries,
  });

  try {
    await MessagingSetupApplier.applyPreEnableChecks(plan, {
      additionalInputs,
      runHook: (request) =>
        runMessagingHook(
          {
            id: request.hookId,
            phase: request.phase,
            handler: request.handler,
            inputs: request.inputKeys,
            outputs: request.outputs,
            onFailure: request.onFailure,
          },
          hookRegistry,
          {
            channelId: request.channelId,
            isInteractive: !isNonInteractive(),
            inputs: request.inputs,
          },
        ),
    });
  } catch (err) {
    if (!isMessagingHookConflictError(err)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const failedHookAborts = err.onFailure === "abort";
    for (const line of message.split("\n").filter((line) => line.trim().length > 0)) {
      if (failedHookAborts && !force) {
        console.error(`  Conflict: ${line}`);
      } else {
        console.log(`  ${YW}⚠${R} ${line}`);
      }
    }
    const removeHint =
      err.channelId && err.conflictingSandboxes?.length
        ? `, run \`${CLI_NAME} <sandbox> channels remove ${err.channelId}\` on the other sandbox`
        : "";
    const abortMessage = `  Aborting: resolve the messaging pre-enable conflict above${removeHint}, or re-run with --force.`;
    if (failedHookAborts && !force) {
      console.error(abortMessage);
      process.exit(1);
    }
    const override = {
      rebuildWarning: `Rebuild would stop on the ${err.channelId ?? "pre-enable"} conflict you overrode, so it is not offered.`,
    };
    if (force) {
      console.log("  --force: proceeding despite the messaging pre-enable conflict above.");
      return override;
    }
    if (isNonInteractive()) {
      console.error(abortMessage);
      process.exit(1);
    }
    const answer = (await askPrompt("  Continue anyway? [y/N]: ")).trim().toLowerCase();
    if (answer === "y" || answer === "yes") return override;
    console.log("  Aborting channel add.");
    return "declined";
  }

  return "proceed";
}

// Push channel tokens to the OpenShell gateway. Durable channel state is
// written separately as a compiled messaging plan.
async function applyChannelAddToGatewayAndRegistry(
  sandboxName: string,
  channelName: string,
  acquired: Record<string, string>,
  plan: SandboxMessagingPlan,
  applyPolicyAfterAttachment?: () => Promise<boolean>,
  upsertMessagingProviders = policyChannelDependencies.upsertMessagingProviders,
  cleanupCredentialFreePolicy?: () => Promise<boolean>,
): Promise<boolean | null> {
  const sandboxAgent = registry.getSandbox(sandboxName)?.agent;
  const staticProviderType = staticMessagingProviderTypeForChannel(channelName, sandboxAgent);
  const tokenDefs: MessagingTokenDef[] = Object.entries(acquired).map(([envKey, token]) => ({
    name: bridgeProviderName(sandboxName, channelName, envKey),
    envKey,
    token,
    providerType: staticProviderType ?? MESSAGING_CREDENTIAL_PROVIDER_TYPE,
  }));
  // Bridge channels declare no manifest credentials, so the loop above yields
  // nothing for them. Their provider must be created HERE (same seam onboarding
  // uses): the pasted secret is env-only and gone once this process exits, so a
  // deferred rebuild cannot configure it.
  const bridgeDefs = collectMessagingBridgeTokenDefs({
    sandboxName,
    // Unnormalized: the bridge profile filter owns the unset default and rejects
    // an agent no profile declares.
    agent: sandboxAgent,
    enabledChannels: [channelName],
    disabledChannelNames: new Set<string>(),
    getCredential,
    env: process.env,
    // Env-map values (string | undefined) fit the store helper's input union.
    normalizeCredentialValue: (value) => normalizeCredentialValue(value as string | undefined),
  });
  if (
    bridgeDefs.length === 0 &&
    bridgeProviderNamesForChannel(sandboxName, channelName).length > 0
  ) {
    const secretEnvs = bridgeSecretEnvsForChannel(channelName);
    console.error(
      `  ✗ ${channelName} mints its outbound token gateway-side and needs ${secretEnvs.join(", ")} to configure it.`,
    );
    console.error(
      "  Paste the secret at the enrollment prompt or export the env var, then re-run.",
    );
    await cleanupCredentialFreePolicy?.();
    process.exit(1);
  }
  tokenDefs.push(...bridgeDefs);
  if (tokenDefs.length === 0) return false;

  const gatewayName = getSandboxTargetGatewayName(sandboxName);
  const recovery = await recoverNamedGatewayRuntime({ gatewayName });
  if (!recovery.recovered) {
    console.error(
      `  Could not reach the ${CLI_DISPLAY_NAME} OpenShell gateway. Tokens were staged`,
    );
    console.error("  in env for this run only. Rerun after starting the gateway.");
    console.error(`  ${gatewayStartGuidance(gatewayName)}`);
    await cleanupCredentialFreePolicy?.();
    process.exit(1);
  }
  await policyChannelDependencies.revalidateChannelProviderPolicy(sandboxName, gatewayName);
  try {
    await upsertMessagingProviders(
      tokenDefs,
      gatewayName,
      { replaceExisting: true },
      {
        plan,
        channelName,
        sandboxAgent,
        sandboxName,
        revalidateSandboxIdentity: (operation) => {
          revalidateMessagingProviderAttachmentTarget(sandboxName, gatewayName);
          void operation;
        },
      },
    );
    if (applyPolicyAfterAttachment && !(await applyPolicyAfterAttachment())) {
      return null;
    }
  } catch (err) {
    console.error("  ✗ Failed to register channel providers with the gateway.");
    if (
      policyChannelDependencies.isMessagingProviderBindingConflict(err) ||
      policyChannelDependencies.isMessagingProviderMutationFailure(err)
    ) {
      const createdProviderNames = [...(err.createdProviderNames ?? [])];
      const createdProviders = new Set(createdProviderNames);
      const replacedProviders = new Set(err.replacedProviderNames ?? []);
      const cleanup = await policyChannelDependencies.cleanupMessagingProviders(
        createdProviderNames,
        sandboxName,
        gatewayName,
        () => revalidateMessagingProviderAttachmentTarget(sandboxName, gatewayName),
      );
      const updatedProviderNames = err.mutatedProviderNames.filter(
        (providerName) =>
          !createdProviders.has(providerName) || replacedProviders.has(providerName),
      );
      const originalFailure = redactFullWithUrls(err instanceof Error ? err.message : String(err))
        .replace(/\s+/gu, " ")
        .trim()
        .slice(0, 500);
      if (originalFailure) console.error(`  ${originalFailure}`);
      if (updatedProviderNames.length > 0) {
        const providerNames = updatedProviderNames.map((name) => JSON.stringify(name)).join(", ");
        console.error(
          `  ${YW}⚠${R} Provider state may have changed for ${providerNames}; inspect the named provider, correct the gateway failure, then retry the channel add.`, // lgtm[js/clear-text-logging] Validated provider identifiers only.
        );
      }
      if (cleanup.residualProviders.length > 0) {
        for (const { providerName, error } of cleanup.residualProviders) {
          const diagnostic = redactFullWithUrls(error.message).replace(/\s+/gu, " ").trim();
          console.error(
            `  ${YW}⚠${R} Could not remove newly created provider ${JSON.stringify(providerName)}: ${diagnostic}.`, // lgtm[js/clear-text-logging] Validated provider identifier and fully redacted diagnostic only.
          );
          console.error(
            `  Rerun '${CLI_NAME} ${sandboxName} channels remove ${channelName}' after the gateway recovers.`,
          );
        }
      }
      await cleanupCredentialFreePolicy?.();
      process.exit(1);
    }
    const teardown = await applyChannelRemoveToGatewayAndRegistry(
      sandboxName,
      channelName,
      Object.keys(acquired),
      { bestEffort: true },
    );
    if (!teardown.ok) {
      console.error(
        `  ${YW}⚠${R} Partial provider state may remain; run '${CLI_NAME} ${sandboxName} channels remove ${channelName}' once the gateway is reachable.`,
      );
    }
    await cleanupCredentialFreePolicy?.();
    process.exit(1);
  }
  return true;
}

export function revalidateMessagingProviderAttachmentTarget(
  sandboxName: string,
  gatewayName: string,
): void {
  let expected = registry.getSandbox(sandboxName);
  if (
    expected &&
    (expected.lifecycleGeneration === undefined ||
      expected.lifecycleLiveIdentityFingerprint === undefined)
  ) {
    expected =
      policyChannelDependencies.recoverMessagingProviderAttachmentIdentity(
        expected,
        gatewayName,
        onboardSession,
      ) ?? expected;
  }
  if (!expected || (expected.gatewayName && expected.gatewayName !== gatewayName)) {
    throw new Error(
      `Sandbox '${sandboxName}' has incomplete lifecycle identity for messaging provider attachment.`,
    );
  }
  const lifecycleGeneration = expected.lifecycleGeneration;
  const expectedFingerprint = expected.lifecycleLiveIdentityFingerprint;
  if (typeof lifecycleGeneration !== "string" || typeof expectedFingerprint !== "string") {
    throw new Error(
      `Sandbox '${sandboxName}' has incomplete lifecycle identity for messaging provider attachment. ` +
        `Run \`${CLI_NAME} ${sandboxName} rebuild --yes\` to record its lifecycle identity, then rerun this command.`,
    );
  }
  const liveFingerprint = policyChannelDependencies.inspectMessagingProviderAttachmentTarget(
    sandboxName,
    gatewayName,
  );
  const confirmed = registry.getSandbox(sandboxName);
  if (
    liveFingerprint !== expectedFingerprint ||
    confirmed?.lifecycleGeneration !== lifecycleGeneration ||
    confirmed.lifecycleLiveIdentityFingerprint !== expectedFingerprint ||
    (confirmed.gatewayName && confirmed.gatewayName !== gatewayName)
  ) {
    throw new Error(
      `Sandbox '${sandboxName}' changed before messaging provider attachment completed.`,
    );
  }
}

// Remove a channel's bridge providers from the gateway and drop it from the
// compiled messaging plan. Mirrors applyChannelAddToGatewayAndRegistry.
async function applyChannelRemoveToGatewayAndRegistry(
  sandboxName: string,
  channelName: string,
  channelTokenKeys: string[],
  options: { bestEffort?: boolean } = {},
): Promise<{ ok: boolean; residual: string[] }> {
  const bestEffort = Boolean(options.bestEffort);
  const residual: string[] = [];
  let gatewayReachable = true;

  // Providers to tear down: the per-credential providers PLUS the gateway-minted
  // bridge provider for a bridge-backed channel (which has no channelTokenKeys, so
  // it would otherwise be left dangling — still minting/rotating a token for a
  // removed channel). Discovery is generic (bridge module), by convention.
  const providerNames = [
    ...new Set([
      ...channelTokenKeys.map((envKey) => bridgeProviderName(sandboxName, channelName, envKey)),
      ...bridgeProviderNamesForChannel(sandboxName, channelName),
    ]),
  ];
  const gatewayName = getSandboxTargetGatewayName(sandboxName);

  if (providerNames.length > 0) {
    const recovery = await recoverNamedGatewayRuntime({ gatewayName });
    if (!recovery.recovered) {
      console.error(
        `  Could not reach the ${CLI_DISPLAY_NAME} OpenShell gateway to delete the bridge.`,
      );
      console.error(`  ${gatewayStartGuidance(gatewayName)} Then rerun this command.`);
      if (!bestEffort) process.exit(1);
      gatewayReachable = false;
      residual.push("gateway-providers");
    }
  }

  if (gatewayReachable) {
    const cleanup = await policyChannelDependencies.cleanupMessagingProviders(
      providerNames,
      sandboxName,
      gatewayName,
      () => revalidateMessagingProviderAttachmentTarget(sandboxName, gatewayName),
    );
    if (cleanup.residualProviders.length > 0) {
      console.error(
        `  Failed to remove bridge provider(s) from the OpenShell gateway: ${cleanup.residualProviders.map(({ providerName }) => providerName).join(", ")}.`,
      );
      for (const failure of cleanup.residualProviders) {
        const diagnostic = redactFullWithUrls(failure.error.message).replace(/\s+/gu, " ").trim();
        console.error(`    [${failure.providerName}] ${diagnostic}`);
      }
      if (!bestEffort) {
        console.error("  Registry not updated; re-run after resolving the gateway error.");
        process.exit(1);
      }
      if (!residual.includes("gateway-providers")) residual.push("gateway-providers");
    }
  }

  return { ok: residual.length === 0, residual };
}

// Conflicts a `channels add` overrode. The offered rebuild carries only the
// shared-credential ones; every rebuild rechecks and refuses a pre-enable one.
interface OverriddenChannelConflicts {
  readonly channel: string;
  readonly accepted: readonly AcceptedMessagingConflict[];
  readonly credentialRecovery: readonly string[];
  readonly preEnableWarning: string | null;
}

function deferForcedChannelRebuild(sandboxName: string, actionDesc: string, channel: string) {
  console.log(`  Change queued (${actionDesc}).`);
  console.log(
    `  A standalone '${CLI_NAME} ${sandboxName} rebuild' stops on the ${channel} conflict you overrode.`,
  );
  console.log(
    "  Resolve that conflict and rebuild, or rerun this command in an interactive terminal and accept its rebuild.",
  );
  return false;
}

async function promptAndRebuild(
  sandboxName: string,
  actionDesc: string,
  overridden: OverriddenChannelConflicts | null = null,
): Promise<boolean> {
  recordConfigurationResult(sandboxName, "completed", "pending");
  if (overridden && (overridden.preEnableWarning || overridden.credentialRecovery.length)) {
    console.log("");
    console.log(`  Change queued (${actionDesc}).`);
    if (overridden.preEnableWarning) console.log(`  ${overridden.preEnableWarning}`);
    for (const instruction of overridden.credentialRecovery) console.log(`  ${instruction}`);
    console.log(
      `  Resolve all reported conflicts before running '${CLI_NAME} ${sandboxName} rebuild'.`,
    );
    if (overridden.accepted.length > 0 || overridden.credentialRecovery.length) {
      console.log(
        "  To keep a confirmed shared credential, resolve any other conflicts, then repeat the forced add interactively in the sandbox's owning registry.",
      );
    }
    return false;
  }
  if (overridden) {
    const peers = [...new Set(overridden.accepted.map(({ sandbox }) => `'${sandbox}'`))].join(", ");
    const conflict = `${overridden.channel} conflict with ${peers}`;
    let location: ReturnType<typeof getSandboxRegistryLocation> = null;
    try {
      location = getSandboxRegistryLocation(sandboxName);
    } catch (error) {
      console.error(`  Could not read the owning gateway registry: ${formatErrorMessage(error)}`);
    }
    if (location !== "current") {
      console.log(`  Change queued (${actionDesc}).`);
      console.log(
        typeof location === "number"
          ? "  The sandbox belongs to another gateway registry."
          : "  Restore access to the sandbox's owning gateway registry.",
      );
      console.log(`  Resolve the ${conflict}, then run '${CLI_NAME} ${sandboxName} rebuild'.`);
      return false;
    }
    if (!isNonInteractive()) {
      console.log(
        `  This rebuild keeps the --force override for the ${conflict} in this gateway registry.`,
      );
      console.log(
        "  If the rebuild is interrupted, resolve that conflict before retrying recovery.",
      );
    }
  }
  if (isNonInteractive()) {
    console.log("");
    if (overridden) return deferForcedChannelRebuild(sandboxName, actionDesc, overridden.channel);
    console.log(
      `  Change queued. Run '${CLI_NAME} ${sandboxName} rebuild' to apply (${actionDesc}).`,
    );
    return false;
  }
  const answer = (await askPrompt(`  Rebuild '${sandboxName}' now to apply? [Y/n]: `))
    .trim()
    .toLowerCase();
  if (overridden && !["", "y", "yes"].includes(answer)) {
    return deferForcedChannelRebuild(sandboxName, actionDesc, overridden.channel);
  }
  if (answer === "n" || answer === "no") {
    console.log(
      `  Run '${CLI_NAME} ${sandboxName} rebuild' when you are ready to apply (${actionDesc}).`,
    );
    return false;
  }
  const gatewayName = telemetryGatewayName(sandboxName);
  if (overridden) {
    await policyChannelDependencies.rebuildSandboxAcceptingConflicts(
      sandboxName,
      overridden.accepted,
    );
  } else {
    await policyChannelDependencies.rebuildSandbox(sandboxName, ["--yes"]);
  }
  const rebuilt = getTelemetryTarget(sandboxName, gatewayName);
  if (rebuilt && (rebuilt.outcome !== "completed" || rebuilt.state !== "applied")) {
    recordTelemetryTarget({ ...rebuilt, scope: "configuration" });
    return false;
  }
  return true;
}

// Run manifest-owned post-rebuild health hooks.
// Failures remain best-effort warnings because the rebuild has already
// succeeded; this phase surfaces likely channel startup issues without making
// channel ownership leak back into this action.
async function runMessagingHealthChecksAfterRebuild(
  sandboxName: string,
  plan: SandboxMessagingPlan,
): Promise<void> {
  if (MessagingSetupApplier.listHealthChecks(plan).length === 0) return;

  const hookRegistry = createBuiltInMessagingHookRegistry({
    openclawBridgeHealth: {
      sandboxName,
      executeSandboxCommand: (command, timeoutMs) =>
        executeSandboxExecCommand(sandboxName, command, timeoutMs, {}),
    },
  });
  try {
    await MessagingSetupApplier.applyHealthChecks(plan, {
      runHook: (request) =>
        runMessagingHook(
          {
            id: request.hookId,
            phase: request.phase,
            handler: request.handler,
            inputs: request.inputKeys,
            outputs: request.outputs,
            onFailure: request.onFailure,
          },
          hookRegistry,
          {
            channelId: request.channelId,
            isInteractive: !isNonInteractive(),
            inputs: request.inputs,
          },
        ),
    });
  } catch (err) {
    console.log(`  ${YW}⚠${R} Messaging health check failed: ${formatErrorMessage(err)}`);
  }
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function planSandboxChannelAdd(
  sandboxName: string,
  channelId: string,
  agent: AgentDefinition,
  dependencies: AddSandboxChannelDependencies,
): Promise<SandboxMessagingPlan> {
  const planner = new MessagingWorkflowPlanner(
    messagingManifestRegistry,
    createBuiltInMessagingHookRegistry({
      googlechat: {
        tunnelAudienceGate: {
          nonInteractiveAudienceCapability: dependencies.googlechatNonInteractiveAudienceCapability,
        },
        tunnelRuntime: policyChannelDependencies.googlechatTunnelRuntime(sandboxName),
      },
    }),
    createBuiltInRenderTemplateResolver(),
  );
  const availableChannels = availableManifestChannelsForAgent(agent);
  const supportedChannelIds = availableChannels.map((manifest) => manifest.id);

  hydrateAddChannelEnvFromStoredState(sandboxName);

  try {
    const plan = await planner.buildChannelAddPlanFromSandboxEntry({
      sandboxName,
      agent: toMessagingAgentId(agent, messagingManifestRegistry.list()),
      isInteractive: !isNonInteractive(),
      channelId,
      sandboxEntry: registry.getSandbox(sandboxName),
      supportedChannelIds,
      credentialAvailability: buildCredentialAvailability([channelId]),
    });
    MessagingSetupApplier.writePlanToEnv(plan);
    return plan;
  } catch {
    console.error(`  Failed to plan messaging channel '${channelId}'.`);
    console.error("  Inspect the redacted channel diagnostics for details.");
    process.exit(1);
  }
}

export async function persistManifestChannelDisabledPlan(
  sandboxName: string,
  channelId: string,
  disabled: boolean,
): Promise<SandboxMessagingPlan | null> {
  const entry = registry.getSandbox(sandboxName);
  if (!entry?.messaging?.plan) return null;
  const agent = resolveAgentForSandbox(sandboxName);
  const agentId = tryGetMessagingAgentId(agent, messagingManifestRegistry.list());
  if (agentId === null) return null;
  const planner = new MessagingWorkflowPlanner(
    messagingManifestRegistry,
    undefined,
    createBuiltInRenderTemplateResolver(),
  );
  const context = {
    sandboxName,
    agent: agentId,
    channelId,
    sandboxEntry: entry,
    supportedChannelIds: availableManifestChannelsForAgent(agent).map((manifest) => manifest.id),
  };
  const plan = disabled
    ? await planner.buildChannelStopPlanFromSandboxEntry(context)
    : await planner.buildChannelStartPlanFromSandboxEntry(context);
  if (!plan) return null;
  return MessagingHostStateApplier.applyPlanToRegistry(sandboxName, plan) ? plan : null;
}

export async function persistManifestChannelRemovePlan(
  sandboxName: string,
  channelId: string,
): Promise<boolean> {
  const entry = registry.getSandbox(sandboxName);
  if (!entry) return false;
  const agent = resolveAgentForSandbox(sandboxName);
  const agentId = tryGetMessagingAgentId(agent, messagingManifestRegistry.list());
  if (agentId === null) {
    if (entry.messaging?.plan) {
      return registry.updateSandbox(sandboxName, { messaging: undefined });
    }
    return true;
  }
  const planner = new MessagingWorkflowPlanner(
    messagingManifestRegistry,
    undefined,
    createBuiltInRenderTemplateResolver(),
  );
  const plan = await planner.buildChannelRemovalTombstonePlanFromSandboxEntry({
    sandboxName,
    agent: agentId,
    channelId,
    sandboxEntry: entry,
    supportedChannelIds: availableManifestChannelsForAgent(agent).map((manifest) => manifest.id),
  });
  if (!plan) return !entry.messaging?.plan;
  return MessagingHostStateApplier.applyPlanToRegistry(sandboxName, plan);
}

function buildCredentialAvailability(channelIds: readonly string[]): Record<string, boolean> {
  const availability: Record<string, boolean> = {};
  for (const channelId of channelIds) {
    const manifest = messagingManifestRegistry.get(channelId);
    if (!manifest) continue;
    for (const input of manifest.inputs) {
      if (input.kind !== "secret" || !input.envKey) continue;
      if (!getMessagingToken(input.envKey)) continue;
      availability[`${manifest.id}.${input.id}`] = true;
      availability[input.envKey] = true;
    }
  }
  return availability;
}

function collectManifestCredentials(manifest: ChannelManifest): Record<string, string> {
  const acquired: Record<string, string> = {};
  for (const credential of manifest.credentials) {
    const value = getMessagingToken(credential.providerEnvKey);
    if (value) acquired[credential.providerEnvKey] = value;
  }
  return acquired;
}

function assertAddChannelPlanActive(
  sandboxName: string,
  manifest: ChannelManifest,
  plan: SandboxMessagingPlan,
): SandboxMessagingChannelPlan {
  const channelPlan = plan.channels.find((channel) => channel.channelId === manifest.id);
  if (channelPlan?.active) return channelPlan;

  const missing =
    channelPlan?.inputs.filter((input) => input.required && !inputAvailable(input)) ?? [];
  if (missing.length > 0) {
    console.error("  Missing required inputs for this channel.");
    if (
      manifest.auth.mode === "host-qr" &&
      getMessagingToken(manifest.credentials[0]?.providerEnvKey)
    ) {
      console.error(
        `  Run '${CLI_NAME} ${sandboxName} channels remove ${manifest.id}' then '${CLI_NAME} ${sandboxName} channels add ${manifest.id}' to capture fresh account metadata.`,
      );
    } else if (isNonInteractive()) {
      console.error(
        `  Set the required environment values or run '${CLI_NAME} ${sandboxName} channels add ${manifest.id}' interactively.`,
      );
    }
  } else {
    console.error(`  Channel '${manifest.id}' was skipped during manifest enrollment.`);
  }
  process.exit(1);
}

function inputAvailable(input: SandboxMessagingChannelPlan["inputs"][number]): boolean {
  if (input.kind === "secret") return input.credentialAvailable === true;
  if (input.value === undefined) return false;
  return typeof input.value === "string" ? input.value.trim().length > 0 : true;
}

function hydrateAddChannelEnvFromStoredState(sandboxName: string): void {
  const savedSession = safeLoadOnboardSession();
  hydrateMessagingChannelConfig(getStoredMessagingChannelConfig(sandboxName, savedSession));
}

async function discloseChannelPresetScope(
  sandboxName: string,
  presetName: string,
  presetContent: string,
): Promise<policies.PresetPolicyState | null> {
  const gatewayState = await policies.getPresetContentGatewayState(sandboxName, presetContent);
  policies.logPresetScopeForState(presetName, presetContent, gatewayState);
  return gatewayState;
}

async function loadValidateAndDiscloseChannelPreset(
  sandboxName: string,
  channelName: string,
  verb: "add" | "start",
  messagingConfig?: MessagingChannelConfig | null,
): Promise<policies.PresetPolicyState | null> {
  const presetContent = await policies.loadPresetForSandbox(sandboxName, channelName, {
    messagingConfig,
  });
  const presetPolicyKeys =
    presetContent === null ? [] : policies.parsePresetPolicyKeys(presetContent);
  if (presetContent === null || presetPolicyKeys.length === 0) {
    if (presetContent === null) {
      console.error(`  Cannot load policy preset for channel '${channelName}'.`);
    } else {
      console.error(
        `  Preset YAML for channel '${channelName}' has no parseable entries under 'network_policies:'.`,
      );
    }
    console.error(
      `    Restore the preset YAML and re-run: ${CLI_NAME} ${sandboxName} channels ${verb} ${channelName}`,
    );
    process.exit(1);
  }
  return await discloseChannelPresetScope(sandboxName, channelName, presetContent);
}

function safeLoadOnboardSession(): ReturnType<typeof onboardSession.loadSession> {
  try {
    return onboardSession.loadSession();
  } catch {
    return null;
  }
}

export async function addSandboxChannel(
  sandboxName: string,
  options: ChannelMutationOptions = {},
  dependencies: AddSandboxChannelDependencies = {},
): Promise<void> {
  return withSandboxMutationLockUnlessPreview(sandboxName, options.dryRun, () =>
    addSandboxChannelUnlocked(sandboxName, options, dependencies),
  );
}

async function addSandboxChannelUnlocked(
  sandboxName: string,
  options: ChannelMutationOptions,
  dependencies: AddSandboxChannelDependencies,
): Promise<void> {
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const rawChannelArg = options.channel;
  if (!rawChannelArg) {
    console.error(`  Usage: ${CLI_NAME} <sandbox> channels add <channel> [--dry-run]`);
    console.error(`  Valid channels: ${knownManifestChannelNames().join(", ")}`);
    return await exitConfigurationFailure(sandboxName);
  }

  const manifest = resolveChannelManifest(rawChannelArg);
  if (!manifest) {
    console.error(`  Unknown channel '${rawChannelArg}'.`);
    console.error(`  Valid channels: ${knownManifestChannelNames().join(", ")}`);
    return await exitConfigurationFailure(sandboxName);
  }
  const canonical = manifest.id;

  if (force && !dryRun && !registry.getSandbox(sandboxName)) {
    const owner = getSandboxRegistryLocation(sandboxName);
    if (typeof owner === "number") {
      console.error(`  Sandbox '${sandboxName}' belongs to the registry on gateway port ${owner}.`);
      console.error(
        `  Run '${gatewayRegistryCommand(CLI_NAME, owner)} ${sandboxName} channels add ${canonical} --force'.`,
      );
    } else {
      console.error(
        `  Cannot find sandbox '${sandboxName}' in the current gateway registry. Check its name and gateway port.`,
      );
    }
    return await exitConfigurationFailure(sandboxName);
  }

  const agent = resolveAgentForSandbox(sandboxName);
  if (!channelSupportedByAgent(manifest, agent)) {
    console.error("  This channel does not support the configured agent.");
    return await exitConfigurationFailure(sandboxName);
  }

  // Disclose before credential collection, conflict prompts, or any gateway /
  // registry mutation. The core apply path rechecks immediately before set.
  const initialDisclosedPresetState = await loadValidateAndDiscloseChannelPreset(
    sandboxName,
    canonical,
    "add",
  );

  if (dryRun) {
    recordConfigurationResult(sandboxName, "checked", "unchanged");
    console.log(`  --dry-run: would enable channel '${canonical}' for '${sandboxName}'.`);
    return;
  }

  const plan = await planSandboxChannelAdd(sandboxName, canonical, agent, dependencies);
  const messagingConfig = getMessagingChannelConfigFromPlan(plan);
  const disclosedPresetState =
    canonical === "wechat"
      ? await loadValidateAndDiscloseChannelPreset(sandboxName, canonical, "add", messagingConfig)
      : initialDisclosedPresetState;
  const acquired = collectManifestCredentials(manifest);
  const { accepted, credentialRecovery } = checkChannelAddConflict(
    sandboxName,
    canonical,
    acquired,
    plan,
    force,
  );
  // Run pre-enable checks even after a forced credential match. A shared
  // resource can still require the add to queue without offering a rebuild.
  const preEnable = await checkMessagingPreEnableHooks(
    sandboxName,
    canonical,
    plan,
    force,
    dependencies.preEnableHookRegistry,
  );
  if (preEnable === "declined") {
    recordConfigurationResult(sandboxName, "cancelled", "unchanged");
    return; // user aborted; nothing registered or widened
  }
  const preEnableWarning = preEnable === "proceed" ? null : preEnable.rebuildWarning;
  const overridden: OverriddenChannelConflicts | null =
    accepted.length > 0 || credentialRecovery.length || preEnableWarning
      ? { channel: canonical, accepted, credentialRecovery, preEnableWarning }
      : null;
  assertAddChannelPlanActive(sandboxName, manifest, plan);

  // QR-paired channels that own their session inside the sandbox have no
  // host-side credential to acquire; register the bridge now and let the
  // operator complete pairing after rebuild.
  if (manifest.auth.mode === "in-sandbox-qr") {
    if (
      !(await applyChannelPresetIfAvailable(sandboxName, canonical, "add", {
        disclosedPresetState,
        messagingConfig,
      }))
    ) {
      return await exitConfigurationFailure(sandboxName);
    }
    await applyChannelAddToGatewayAndRegistry(
      sandboxName,
      canonical,
      {},
      plan,
      undefined,
      dependencies.upsertMessagingProviders,
    );
    if (!MessagingHostStateApplier.applyPlanToRegistry(sandboxName, plan)) {
      console.error(`  ${YW}⚠${R} Could not persist messaging plan for '${sandboxName}'.`);
      await removeChannelPresetIfPresent(sandboxName, canonical);
      return await exitConfigurationFailure(sandboxName);
    }
    console.log("");
    const help = manifest.enrollmentHelp ?? manifest.inputs[0]?.prompt?.help;
    if (help) console.log(`  ${help}`);
    console.log(
      `  ${G}✓${R} Enabled ${canonical} channel. Complete QR pairing from inside the sandbox after rebuild.`,
    );
    // Show post-pair guidance (e.g. the channels status hint for WhatsApp)
    // here because the in-sandbox QR branch returns before the shared note
    // loop the non-QR branches use.
    for (const line of manifest.enrollmentNotes ?? []) {
      console.log(`  ${line}`);
    }
    const rebuilt = await promptAndRebuild(sandboxName, `add '${canonical}'`, overridden);
    if (rebuilt) {
      if (!(await ensureMessagingHostForwardAfterRebuild(sandboxName, plan))) {
        throw new Error(
          `Messaging host forward could not be verified for '${sandboxName}'; channel operation is incomplete. Run 'nemoclaw ${sandboxName} recover' to retry forwarding.`,
        );
      }
      await runMessagingHealthChecksAfterRebuild(sandboxName, plan);
      recordConfigurationResult(sandboxName, "completed", "applied");
    }
    return;
  }

  const channelDef = getChannelDef(canonical);
  if (!channelDef) {
    console.error(`  Unknown channel '${canonical}'.`);
    return await exitConfigurationFailure(sandboxName);
  }
  const priorEntry = registry.getSandbox(sandboxName);
  const priorMessagingConfig = getMessagingChannelConfigFromPlan(
    registry.getHydratedMessagingPlanFromEntry(priorEntry),
  );
  const wasAlreadyEnabled = registry
    .getConfiguredMessagingChannelsFromEntry(priorEntry)
    .includes(canonical);
  const channelTokenKeys = getChannelTokenKeys(channelDef);
  const priorCreds: Record<string, string> = {};
  for (const key of channelTokenKeys) {
    const existing = getCredential(key);
    if (existing != null) priorCreds[key] = existing;
  }
  // Confirm credential-free egress before creating or attaching any provider.
  // OpenShell requires providers to exist before the binding can be applied, so
  // the bound policy is applied as a second stage after attachment.
  const cleanupCredentialFreePolicy = wasAlreadyEnabled
    ? undefined
    : async () => await removeChannelPresetIfPresent(sandboxName, canonical);
  if (
    !wasAlreadyEnabled &&
    !(await applyChannelPresetIfAvailable(sandboxName, canonical, "add", {
      disclosedPresetState,
      includeMessagingCredentialBindings: false,
      messagingConfig,
    }))
  ) {
    return await exitConfigurationFailure(sandboxName);
  }
  const registeredBridge = await applyChannelAddToGatewayAndRegistry(
    sandboxName,
    canonical,
    acquired,
    plan,
    async () =>
      await applyChannelPresetIfAvailable(sandboxName, canonical, "add", {
        disclosedPresetState,
        messagingConfig,
      }),
    dependencies.upsertMessagingProviders,
    cleanupCredentialFreePolicy,
  );
  if (registeredBridge === null) {
    await rollbackChannelAdd(sandboxName, channelDef, canonical, plan, {
      wasAlreadyEnabled,
      priorCreds,
      priorMessagingConfig,
    });
    return await exitConfigurationFailure(sandboxName);
  }
  if (registeredBridge) {
    console.log(`  ${G}✓${R} Registered ${canonical} bridge with the OpenShell gateway.`);
  }
  persistChannelTokens(acquired);

  if (!MessagingHostStateApplier.applyPlanToRegistry(sandboxName, plan)) {
    console.error(`  ${YW}⚠${R} Could not persist messaging plan for '${sandboxName}'.`);
    await rollbackChannelAdd(sandboxName, channelDef, canonical, plan, {
      wasAlreadyEnabled,
      priorCreds,
      priorMessagingConfig,
    });
    return await exitConfigurationFailure(sandboxName);
  }

  const rebuilt = await promptAndRebuild(sandboxName, `add '${canonical}'`, overridden);
  if (rebuilt) {
    if (!(await ensureMessagingHostForwardAfterRebuild(sandboxName, plan))) {
      throw new Error(
        `Messaging host forward could not be verified for '${sandboxName}'; channel operation is incomplete. Run 'nemoclaw ${sandboxName} recover' to retry forwarding.`,
      );
    }
    await runMessagingHealthChecksAfterRebuild(sandboxName, plan);
    recordConfigurationResult(sandboxName, "completed", "applied");
  }
}

async function rollbackChannelAdd(
  sandboxName: string,
  channel: ChannelDef,
  canonical: string,
  plan: SandboxMessagingPlan,
  snapshot: {
    wasAlreadyEnabled: boolean;
    priorCreds: Record<string, string>;
    priorMessagingConfig: MessagingChannelConfig | null;
  },
): Promise<{ ok: boolean; residual: string[] }> {
  if (snapshot.wasAlreadyEnabled) {
    console.error(
      `  ${YW}⚠${R} Restoring prior '${canonical}' configuration; new token rotation aborted.`,
    );
    clearChannelTokens(channel);
    if (Object.keys(snapshot.priorCreds).length > 0) {
      persistChannelTokens(snapshot.priorCreds);
    }
    const residual: string[] = ["gateway-providers"];
    if (
      !(await applyChannelPresetIfAvailable(sandboxName, canonical, "add", {
        messagingConfig: snapshot.priorMessagingConfig,
      }))
    ) {
      residual.push("network-policy");
    }
    console.error(
      `  ${YW}⚠${R} Rollback could not fully clean ${residual.join(", ")}; run '${CLI_NAME} ${sandboxName} channels remove ${canonical}' once the gateway is reachable.`,
    );
    // The prior bridge secret is env-only and gone — the failed re-add already
    // overwrote the gateway's refresh material, so a restore is impossible.
    if (bridgeProviderNamesForChannel(sandboxName, canonical).length > 0) {
      console.error(
        `  ${YW}⚠${R} The gateway bridge provider keeps the newly configured key material; re-run '${CLI_NAME} ${sandboxName} channels add ${canonical}' to converge.`,
      );
    }
    if (Object.keys(snapshot.priorCreds).length > 0) {
      try {
        const priorTokenDefs = Object.entries(snapshot.priorCreds).map(([envKey, token]) => ({
          name: bridgeProviderName(sandboxName, canonical, envKey),
          envKey,
          token,
          providerType: MESSAGING_CREDENTIAL_PROVIDER_TYPE,
        }));
        await policyChannelDependencies.upsertMessagingProviders(
          priorTokenDefs,
          getSandboxTargetGatewayName(sandboxName),
          { replaceExisting: true },
          {
            plan,
            channelName: canonical,
            sandboxAgent: registry.getSandbox(sandboxName)?.agent,
            sandboxName,
            revalidateSandboxIdentity: () =>
              revalidateMessagingProviderAttachmentTarget(
                sandboxName,
                getSandboxTargetGatewayName(sandboxName),
              ),
          },
        );
      } catch (err) {
        console.error(
          `  ${YW}⚠${R} Failed to restore gateway providers for '${canonical}': ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    recordConfigurationResult(sandboxName, "failed", "partial");
    return { ok: false, residual };
  }

  console.error(
    `  ${YW}⚠${R} Rolling back '${canonical}' bridge registration to keep messaging plan and policy state aligned.`,
  );
  clearChannelTokens(channel);
  await removeChannelPresetIfPresent(sandboxName, canonical);
  const result = await applyChannelRemoveToGatewayAndRegistry(
    sandboxName,
    canonical,
    getChannelTokenKeys(channel),
    { bestEffort: true },
  );
  if (!result.ok) {
    console.error(
      `  ${YW}⚠${R} Rollback could not fully clean ${result.residual.join(", ")}; run '${CLI_NAME} ${sandboxName} channels remove ${canonical}' once the gateway is reachable.`,
    );
  }
  recordTelemetryTarget({
    scope: "configuration",
    sandboxName,
    gatewayName: telemetryGatewayName(sandboxName),
    outcome: "failed",
    state: result.ok ? "unchanged" : "partial",
  });
  return result;
}

export async function applyChannelPresetIfAvailable(
  sandboxName: string,
  channelName: string,
  retryAction: "add" | "start" = "add",
  options: {
    disclosedPresetState?: policies.PresetPolicyState | null;
    includeMessagingCredentialBindings?: boolean;
    messagingConfig?: MessagingChannelConfig | null;
  } = {},
): Promise<boolean> {
  try {
    const includeMessagingCredentialBindings =
      options.includeMessagingCredentialBindings === undefined
        ? true
        : options.includeMessagingCredentialBindings;
    const applied = Object.prototype.hasOwnProperty.call(options, "disclosedPresetState")
      ? await policies.applyPreset(sandboxName, channelName, {
          disclosedPresetState: options.disclosedPresetState,
          includeMessagingCredentialBindings,
          messagingConfig: options.messagingConfig,
        })
      : await policies.applyPreset(sandboxName, channelName, {
          includeMessagingCredentialBindings,
          messagingConfig: options.messagingConfig,
        });
    if (!applied) {
      console.error(
        `  ${YW}⚠${R} Cannot enable channel '${channelName}': policy preset failed to apply.`,
      );
      console.error(
        `    Restore the preset YAML and re-run: ${CLI_NAME} ${sandboxName} channels ${retryAction} ${channelName}`,
      );
      return false;
    }
    await refreshSandboxPolicyContextFile(sandboxName);
    return true;
  } catch {
    console.error(`  ${YW}⚠${R} Failed to apply '${channelName}' policy preset.`);
    console.error(
      `    Restore the preset YAML and re-run: ${CLI_NAME} ${sandboxName} channels ${retryAction} ${channelName}`,
    );
    return false;
  }
}

function getSandboxChannelStatePaths(
  agent: AgentDefinition,
  channelName: string,
): readonly string[] {
  const configDir = agent.configPaths.dir;
  const manifest = messagingManifestRegistry.get(channelName);
  if (manifest && !isMessagingChannelSupportedByAgent(manifest, agent)) {
    return [];
  }
  const messagingAgentId = tryGetMessagingAgentId(agent, messagingManifestRegistry.list());
  const manifestStateDirs = messagingAgentId ? manifest?.state?.[messagingAgentId] : undefined;
  return (manifestStateDirs ?? []).map((stateDir) => `${configDir}/${stateDir}`);
}

function isSafeChannelStatePath(p: string): boolean {
  if (!p.startsWith("/sandbox/.")) return false;
  if (p.includes("..")) return false;
  return /^\/sandbox\/\.[A-Za-z0-9_./-]+$/.test(p);
}

const CHANNEL_CLEAR_SENTINEL = "NEMOCLAW_CHANNEL_CLEAR_OK";
const STOPPED_WECHAT_CLEANUP_FAILURE_GUIDANCE = {
  "sandbox-registry-unavailable": "Restore the NemoClaw sandbox registry entry.",
  "provider-cleanup-unavailable": "Restore the selected runtime provider's cleanup capability.",
  "state-paths-invalid": "Restore the channel's declared state-path contract.",
  "runtime-discovery-failed": "Restore access to the selected runtime provider.",
  "no-eligible-stopped-runtime": "Restore the registered stopped OpenShell container.",
  "runtime-ownership-invalid": "Reconcile the sandbox registry and runtime resource identity.",
  "runtime-inspection-failed": "Restore inspection access for the stopped runtime resource.",
  "runtime-not-stopped": "Stop the registered sandbox container before retrying removal.",
  "state-resource-unavailable": "Restore the single writable runtime state resource at /sandbox.",
  "cleanup-helper-image-unavailable": "Restore the pinned NemoClaw cleanup image locally.",
  "cleanup-helper-ownership-invalid": "Remove the conflicting cleanup helper container.",
  "cleanup-helper-reconciliation-failed": "Reconcile the named cleanup helper container.",
  "cleanup-state-tree-unsafe":
    "Inspect the stopped sandbox volume; recreate the sandbox if its state tree is untrusted.",
  "cleanup-deletion-unconfirmed": "Restore writable access to the stopped sandbox volume.",
  "cleanup-helper-failed": "Inspect the stopped sandbox and selected runtime provider.",
  "runtime-revalidation-failed": "Reconcile the stopped container identity and state.",
  "lifecycle-authority-unavailable": "Finish the active lifecycle transition or repair its lock.",
} as const;

type StoppedWechatCleanupFailure = Exclude<
  ReturnType<(typeof policyChannelDependencies)["clearStoppedSandboxStateRoots"]>,
  { readonly cleared: true }
>;

function stoppedWechatCleanupFailureGuidance(
  sandboxName: string,
  cleanup: StoppedWechatCleanupFailure,
): string {
  if (
    cleanup.cleanupHelperName &&
    (cleanup.failure === "cleanup-helper-ownership-invalid" ||
      cleanup.failure === "cleanup-helper-reconciliation-failed")
  ) {
    return (
      `Inspect or remove cleanup helper '${cleanup.cleanupHelperName}' ` +
      `for sandbox '${sandboxName}'.`
    );
  }
  return STOPPED_WECHAT_CLEANUP_FAILURE_GUIDANCE[cleanup.failure];
}

/**
 * Wipe durable channel state before rebuild can preserve an obsolete auth blob.
 * OpenShell owns running-sandbox execution.
 * OpenClaw WeChat selects its owned stopped-state cleanup before command execution.
 * Fixes #3998.
 */
async function clearSandboxChannelDurableState(
  sandboxName: string,
  channelName: string,
): Promise<boolean> {
  const agent = resolveAgentForSandbox(sandboxName);
  const paths = getSandboxChannelStatePaths(agent, channelName);
  if (!paths.every(isSafeChannelStatePath)) {
    console.error(`  ${YW}⚠${R} Refusing unsafe '${channelName}' channel state cleanup path.`);
    return false;
  }
  if (paths.length === 0) return true;

  const quoted = paths.map((p) => shellQuote(p)).join(" ");
  const cmd = `rm -rf -- ${quoted} && printf '%s\\n' ${shellQuote(CHANNEL_CLEAR_SENTINEL)}`;
  const sentinelSeen = (result: { status: number; stdout?: string | null } | null): boolean =>
    !!result &&
    result.status === 0 &&
    typeof result.stdout === "string" &&
    result.stdout.includes(CHANNEL_CLEAR_SENTINEL);

  if (agent.name === "openclaw" && channelName === "wechat") {
    const stoppedCleanup = policyChannelDependencies.clearStoppedSandboxStateRoots(
      sandboxName,
      paths,
    );
    if (stoppedCleanup.cleared) {
      console.log(`  ${G}✓${R} Cleared stopped-sandbox '${channelName}' channel state.`);
      return true;
    }
    if (
      ![
        "runtime-not-stopped",
        "provider-cleanup-unavailable",
        "sandbox-registry-unavailable",
        "no-eligible-stopped-runtime",
      ].includes(stoppedCleanup.failure)
    ) {
      console.error(
        `  ${YW}⚠${R} Stopped-runtime cleanup failed (${stoppedCleanup.failure}). ` +
          `${stoppedWechatCleanupFailureGuidance(sandboxName, stoppedCleanup)} Then retry removal.`,
      );
      return false;
    }
  }
  let result: Awaited<ReturnType<typeof executeSandboxExecCommand>>;
  try {
    result = await executeSandboxExecCommand(sandboxName, cmd);
  } catch (error) {
    if (!(error instanceof SandboxCommandTransportError)) throw error;
    console.error(
      `  ${YW}⚠${R} Could not clear in-sandbox '${channelName}' channel state: ${error.message}`,
    );
    console.error(
      `    Restore sandbox lifecycle access, then re-run: ${CLI_NAME} ${sandboxName} channels remove ${channelName}`,
    );
    return false;
  }
  if (!sentinelSeen(result)) {
    console.error(
      `  ${YW}⚠${R} Could not clear in-sandbox '${channelName}' channel state at ${paths.join(", ")}.`,
    );
    return false;
  }
  console.log(`  ${G}✓${R} Cleared in-sandbox '${channelName}' channel state.`);
  return true;
}

// Mirror of applyChannelPresetIfAvailable. When the channel-named built-in
// preset is currently applied to the sandbox, un-apply it so `policy-list`
// no longer reports it active and the L7 proxy stops allow-listing the
// channel's upstream API. Removal marks the channel disabled before this
// policy release, so a later provider failure remains retryable.
export async function removeChannelPresetIfPresent(
  sandboxName: string,
  channelName: string,
): Promise<boolean> {
  const builtinPresets = new Set(policies.listPresets().map((p) => p.name));
  if (!builtinPresets.has(channelName)) {
    return true;
  }
  if (!(await policies.getAppliedPresets(sandboxName)).includes(channelName)) {
    return true;
  }
  try {
    const removed = await policies.removePreset(sandboxName, channelName);
    if (!removed) {
      console.error(`  ${YW}⚠${R} Channel '${channelName}' policy preset failed to un-apply.`);
      console.error(
        `    Run manually after rebuild with: ${CLI_NAME} ${sandboxName} policy remove ${channelName}`,
      );
      return false;
    }
    await refreshSandboxPolicyContextFile(sandboxName);
    return true;
  } catch {
    console.error(`  ${YW}⚠${R} Failed to remove '${channelName}' policy preset.`);
    console.error(
      `    Run manually after rebuild with: ${CLI_NAME} ${sandboxName} policy remove ${channelName}`,
    );
    return false;
  }
}

export async function removeSandboxChannel(
  sandboxName: string,
  options: ChannelMutationOptions = {},
): Promise<void> {
  return withSandboxMutationLockUnlessPreview(sandboxName, options.dryRun, () =>
    removeSandboxChannelUnlocked(sandboxName, options),
  );
}

async function removeSandboxChannelUnlocked(
  sandboxName: string,
  options: ChannelMutationOptions,
): Promise<void> {
  const dryRun = Boolean(options.dryRun);
  const rawChannelArg = options.channel;
  if (!rawChannelArg) {
    console.error(`  Usage: ${CLI_NAME} <sandbox> channels remove <channel> [--dry-run]`);
    console.error(`  Valid channels: ${knownChannelNames().join(", ")}`);
    return await exitConfigurationFailure(sandboxName);
  }

  const channel = getChannelDef(rawChannelArg);
  if (!channel) {
    console.error(`  Unknown channel '${rawChannelArg}'.`);
    console.error(`  Valid channels: ${knownChannelNames().join(", ")}`);
    return await exitConfigurationFailure(sandboxName);
  }
  const canonical = rawChannelArg.trim().toLowerCase();

  if (dryRun) {
    recordConfigurationResult(sandboxName, "checked", "unchanged");
    console.log(`  --dry-run: would remove channel '${canonical}' for '${sandboxName}'.`);
    return;
  }

  const tokenKeys = getChannelTokenKeys(channel);
  const requiresStateCleanupBeforeTeardown =
    channelUsesInSandboxQrPairing(channel) || canonical === "wechat";

  const registryEntry = registry.getSandbox(sandboxName);
  let hasChannelResidue = registry
    .getConfiguredMessagingChannelsFromEntry(registryEntry)
    .includes(canonical);
  const existingPlan = registryEntry?.messaging?.plan;
  if (
    registryEntry &&
    channelUsesInSandboxQrPairing(channel) &&
    !hasChannelResidue &&
    !existingPlan?.channels.some((candidate) => candidate.channelId === canonical)
  ) {
    const gatewayPresets = await policies.getGatewayPresets(sandboxName);
    if (gatewayPresets === null) {
      console.error(`  Could not inspect the applied policy for '${sandboxName}'.`);
      console.error(
        `  Restore gateway access, then retry: ${CLI_NAME} ${sandboxName} channels remove ${canonical}`,
      );
      return await exitConfigurationFailure(sandboxName);
    }
    hasChannelResidue = gatewayPresets.includes(canonical);
    if (!hasChannelResidue) {
      console.log(
        `  Channel '${canonical}' is not configured for '${sandboxName}'. Nothing to do.`,
      );
      recordConfigurationResult(sandboxName, "no_change", "unchanged");
      return;
    }
  } else {
    hasChannelResidue ||= (await policies.getAppliedPresets(sandboxName)).includes(canonical);
  }
  const recoverPhysicalWechatResidue =
    canonical === "wechat" && resolveAgentForSandbox(sandboxName).name === "openclaw";

  // The public Google Chat endpoint must stop before credentials, providers,
  // policy, or durable plan state change. Otherwise a partial teardown leaves
  // a live webhook with no retryable channel record. Attempt this even when
  // registry residue is absent so `channels remove` can recover an orphaned
  // endpoint from an earlier interrupted cleanup.
  if (canonical === "googlechat") {
    try {
      policyChannelDependencies.stopGooglechatWebhookTunnel(sandboxName);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`  ${YW}⚠${R} Could not stop the Google Chat webhook tunnel: ${message}`);
      console.error(
        `  No channel configuration or credentials were changed; fix the tunnel teardown and re-run: ${CLI_NAME} ${sandboxName} channels remove ${canonical}`,
      );
      return await exitConfigurationFailure(sandboxName);
    }
  }

  // Channels with durable account or session state store auth blobs inside
  // the sandbox that survive a rebuild via complete native-home persistence.
  // Tear those down FIRST so a cleanup failure leaves registry/policy untouched.
  // OpenClaw WeChat can additionally recover through a provider-owned stopped-state
  // helper because the same missing account file may block its entrypoint.
  // Bailing here is the only way to keep #3998 from recurring on cleanup
  // error. OpenClaw WeChat also checks for physical residue after an earlier
  // interrupted removal erased its logical plan or policy record. A missing
  // registry or unavailable stopped-state cleanup does not prove durable state is absent.
  if (
    requiresStateCleanupBeforeTeardown &&
    (hasChannelResidue || recoverPhysicalWechatResidue) &&
    !(await clearSandboxChannelDurableState(sandboxName, canonical))
  ) {
    console.error(
      `  Refusing to proceed: '${canonical}' session state is still inside the sandbox.`,
    );
    console.error(
      `    Restore sandbox lifecycle access or follow the cleanup diagnostic above, then re-run: ${CLI_NAME} ${sandboxName} channels remove ${canonical}`,
    );
    return await exitConfigurationFailure(sandboxName);
  }

  const configuredChannels = registry.getConfiguredMessagingChannelsFromEntry(registryEntry);
  let disabledAgentConfigPlan: SandboxMessagingPlan | null = null;
  let removalPlanPersisted = false;
  const existingRemoval = existingPlan?.channels.some(
    (candidate) => candidate.channelId === canonical && candidate.pendingRemoval === true,
  );
  if (existingPlan && existingRemoval) {
    disabledAgentConfigPlan = existingPlan;
    removalPlanPersisted = true;
    recordConfigurationResult(sandboxName, "completed", "pending");
    removeDisabledChannelAgentConfigOrExit(sandboxName, canonical, existingPlan);
  } else if (
    registryEntry?.messaging?.plan &&
    configuredChannels.includes(canonical) &&
    !registry.getDisabledChannels(sandboxName).includes(canonical)
  ) {
    const disabledPlan = await persistManifestChannelDisabledPlan(sandboxName, canonical, true);
    if (!disabledPlan) {
      console.error(`  Could not mark '${canonical}' disabled before removing it.`);
      return await exitConfigurationFailure(sandboxName);
    }
    recordConfigurationResult(sandboxName, "completed", "pending");
    const removalPlan = markPlanChannelPendingRemoval(disabledPlan, canonical);
    if (!MessagingHostStateApplier.applyPlanToRegistry(sandboxName, removalPlan)) {
      console.error(`  ${YW}⚠${R} Could not persist messaging removal for '${sandboxName}'.`);
      return await exitConfigurationFailure(sandboxName);
    }
    disabledAgentConfigPlan = removalPlan;
    removalPlanPersisted = true;
    recordConfigurationResult(sandboxName, "completed", "pending");
    removeDisabledChannelAgentConfigOrExit(sandboxName, canonical, disabledAgentConfigPlan);
  }

  if (!(await removeChannelPresetIfPresent(sandboxName, canonical))) {
    console.error(
      `  ${YW}⚠${R} Channel '${canonical}' remains disabled while policy cleanup is incomplete.`,
    );
    console.error(
      `  Resolve the policy error, then re-run: ${CLI_NAME} ${sandboxName} channels remove ${canonical}`,
    );
    return await exitConfigurationFailure(sandboxName);
  }
  const teardown = await applyChannelRemoveToGatewayAndRegistry(sandboxName, canonical, tokenKeys, {
    bestEffort: true,
  });
  if (!teardown.ok) {
    console.error(
      `  ${YW}⚠${R} Channel '${canonical}' remains disabled while ${teardown.residual.join(", ")} cleanup is incomplete.`,
    );
    console.error(
      `  Resolve the gateway error, then re-run: ${CLI_NAME} ${sandboxName} channels remove ${canonical}`,
    );
    return await exitConfigurationFailure(sandboxName);
  }
  clearChannelTokens(channel);
  if (tokenKeys.length > 0) {
    console.log(`  ${G}✓${R} Removed ${canonical} bridge from the OpenShell gateway.`);
  } else {
    console.log(`  ${G}✓${R} Removed ${canonical} channel.`);
  }

  if (!removalPlanPersisted && !(await persistManifestChannelRemovePlan(sandboxName, canonical))) {
    console.error(`  ${YW}⚠${R} Could not persist messaging plan for '${sandboxName}'.`);
    return await exitConfigurationFailure(sandboxName);
  }

  // Token-based channels: best-effort tidy of any leftover dir. Token
  // revocation already prevents the bot from authenticating, so a
  // failure here is a warning, not a bail.
  if (!requiresStateCleanupBeforeTeardown) {
    await clearSandboxChannelDurableState(sandboxName, canonical);
  }

  const rebuilt = await promptAndRebuild(sandboxName, `remove '${canonical}'`);
  if (rebuilt && disabledAgentConfigPlan) {
    removeDisabledChannelAgentConfigOrExit(sandboxName, canonical, disabledAgentConfigPlan);
  }
  if (rebuilt) recordConfigurationResult(sandboxName, "completed", "applied");
}

async function sandboxChannelsSetEnabled(
  sandboxName: string,
  options: ChannelMutationOptions,
  disabled: boolean,
): Promise<void> {
  const verb = disabled ? "stop" : "start";
  const dryRun = Boolean(options.dryRun);
  const channelArg = options.channel;
  if (!channelArg) {
    console.error(`  Usage: ${CLI_NAME} <sandbox> channels ${verb} <channel> [--dry-run]`);
    console.error(`  Valid channels: ${knownChannelNames().join(", ")}`);
    return await exitConfigurationFailure(sandboxName);
  }

  const manifest = resolveChannelManifest(channelArg);
  if (!manifest) {
    console.error(`  Unknown channel '${channelArg}'.`);
    console.error(`  Valid channels: ${knownManifestChannelNames().join(", ")}`);
    return await exitConfigurationFailure(sandboxName);
  }

  const registryEntry = registry.getSandbox(sandboxName);
  if (!registryEntry) {
    console.error(`  Sandbox '${sandboxName}' not found in the registry.`);
    return await exitConfigurationFailure(sandboxName);
  }

  const canonical = manifest.id;
  const agent = resolveAgentForSandbox(sandboxName);
  const availableChannels = availableManifestChannelsForAgent(agent);
  if (!availableChannels.some((candidate) => candidate.id === canonical)) {
    console.error("  This channel does not support the configured agent.");
    return await exitConfigurationFailure(sandboxName);
  }

  const configuredChannels = registry.getConfiguredMessagingChannelsFromEntry(registryEntry);
  if (!configuredChannels.includes(canonical)) {
    console.error(`  Channel '${canonical}' is not configured for '${sandboxName}'.`);
    return await exitConfigurationFailure(sandboxName);
  }
  const alreadyDisabled = registry.getDisabledChannels(sandboxName).includes(canonical);
  if (alreadyDisabled === disabled) {
    console.log(
      `  Channel '${canonical}' is already ${disabled ? "disabled" : "enabled"} for '${sandboxName}'. Nothing to do.`,
    );
    recordConfigurationResult(sandboxName, "no_change", "unchanged");
    return;
  }

  if (!disabled) {
    await loadValidateAndDiscloseChannelPreset(sandboxName, canonical, "start");
  }

  if (dryRun) {
    recordConfigurationResult(sandboxName, "checked", "unchanged");
    console.log(`  --dry-run: would ${verb} channel '${canonical}' for '${sandboxName}'.`);
    return;
  }

  const plan = await persistManifestChannelDisabledPlan(sandboxName, canonical, disabled);
  if (!plan) {
    console.error(`  Could not persist messaging plan for '${sandboxName}'.`);
    return await exitConfigurationFailure(sandboxName);
  }
  // A rebuild that disabled every channel can leave its providers on the
  // gateway but detached from the current sandbox. The enabled plan carries
  // the preset into rebuild, where sandbox creation attaches each provider
  // before OpenShell accepts its credential-bound policy.
  const state = disabled ? "disabled" : "enabled";
  console.log(`  ${G}✓${R} Marked ${canonical} ${state} for '${sandboxName}'.`);
  const rebuilt = await promptAndRebuild(sandboxName, `${verb} '${canonical}'`);
  if (rebuilt && !disabled) {
    if (!(await ensureMessagingHostForwardAfterRebuild(sandboxName, plan))) {
      throw new Error(
        `Messaging host forward could not be verified for '${sandboxName}'; channel operation is incomplete. Run 'nemoclaw ${sandboxName} recover' to retry forwarding.`,
      );
    }
  }
  if (rebuilt) recordConfigurationResult(sandboxName, "completed", "applied");
}

export async function stopSandboxChannel(
  sandboxName: string,
  options: ChannelMutationOptions = {},
): Promise<void> {
  await withSandboxMutationLockUnlessPreview(sandboxName, options.dryRun, () =>
    sandboxChannelsSetEnabled(sandboxName, options, true),
  );
}

export async function startSandboxChannel(
  sandboxName: string,
  options: ChannelMutationOptions = {},
): Promise<void> {
  await withSandboxMutationLockUnlessPreview(sandboxName, options.dryRun, () =>
    sandboxChannelsSetEnabled(sandboxName, options, false),
  );
}

export async function removeSandboxPolicy(
  sandboxName: string,
  options: PolicyRemoveOptions = {},
): Promise<void> {
  return withSandboxMutationLockUnlessPreview(sandboxName, options.dryRun, () =>
    removeSandboxPolicyUnlocked(sandboxName, options),
  );
}

async function removeSandboxPolicyUnlocked(
  sandboxName: string,
  options: PolicyRemoveOptions,
): Promise<void> {
  const dryRun = Boolean(options.dryRun);
  const skipConfirm = Boolean(options.yes || options.force || isNonInteractive());

  // Custom preset names are decoded from their namespaced live OpenShell keys.
  const builtinPresets = policies.listPresets();
  const customPresets = await policies.listCustomPresets(sandboxName);
  const allPresets = [...builtinPresets, ...customPresets];
  // Active preset names come from the current OpenShell policy.
  const applied = await policies.getAppliedPresets(sandboxName);
  const gatewayPresets = await policies.getGatewayPresets(sandboxName);
  const removable = gatewayPresets ? [...new Set([...applied, ...gatewayPresets])] : applied;

  const presetArg = options.preset;
  let answer = null;
  if (presetArg) {
    const normalized = presetArg.trim().toLowerCase();
    const preset = allPresets.find((item: { name: string }) => item.name === normalized);
    if (!preset) {
      console.error(`  Unknown preset '${presetArg}'.`);
      console.error(
        `  Valid presets: ${allPresets.map((item: { name: string }) => item.name).join(", ") || "(none)"}`,
      );
      return await exitConfigurationFailure(sandboxName);
    }
    if (!removable.includes(preset.name)) {
      console.error(`  Preset '${preset.name}' is not applied.`);
      if (gatewayPresets === null) {
        console.error("  Could not query the gateway, so only local state was checked.");
      }
      return await exitConfigurationFailure(sandboxName);
    }
    answer = preset.name;
  } else {
    const usage = `${CLI_NAME} <sandbox> policy remove <preset> [--yes] [--dry-run]`;
    if (isNonInteractiveEnv()) {
      exitPresetNameRequired(usage);
    }
    if (isNonInteractive()) {
      exitPromptStdinClosed(usage);
    }
    answer = await pickPresetOrExit(
      () => policies.selectForRemoval(allPresets, { applied: removable }),
      usage,
    );
  }
  if (!answer) {
    recordConfigurationResult(sandboxName, "cancelled", "unchanged");
    return;
  }

  const presetContent = await policies.loadPresetForSandbox(sandboxName, answer);
  if (!presetContent) {
    recordConfigurationResult(sandboxName, "failed", "unchanged");
    return;
  }

  const endpoints = policies.getPresetEndpoints(presetContent);
  if (endpoints.length > 0) {
    console.log(`  Endpoints that would be removed: ${endpoints.join(", ")}`);
  }

  if (dryRun) {
    recordConfigurationResult(sandboxName, "checked", "unchanged");
    console.log("  --dry-run: no changes applied.");
    return;
  }

  if (!skipConfirm) {
    const confirm = await askPrompt(`  Remove '${answer}' from sandbox '${sandboxName}'? [Y/n]: `);
    if (confirm.trim().toLowerCase().startsWith("n")) {
      recordConfigurationResult(sandboxName, "cancelled", "unchanged");
      return;
    }
  }

  if (!(await policies.removePreset(sandboxName, answer))) {
    return await exitConfigurationFailure(sandboxName);
  }
  await refreshSandboxPolicyContextFile(sandboxName);
}

function printBaselineEntryScope(prefix: string, key: string, entry: PolicyObject): void {
  console.log(prefix);
  for (const line of renderBaselineEntryScope(key, entry)) {
    console.log(line);
  }
}

export async function excludeSandboxBaseline(
  sandboxName: string,
  options: PolicyBaselineOptions = {},
): Promise<void> {
  return withSandboxMutationLockUnlessPreview(sandboxName, options.dryRun, () =>
    excludeSandboxBaselineUnlocked(sandboxName, options),
  );
}

async function excludeSandboxBaselineUnlocked(
  sandboxName: string,
  options: PolicyBaselineOptions,
): Promise<void> {
  const dryRun = Boolean(options.dryRun);
  const explicitAck = Boolean(options.yes || options.force);
  const key = options.key?.trim();
  if (!key) {
    console.error("  A baseline key is required.");
    console.error(`  Usage: ${CLI_NAME} <sandbox> policy exclude <key> [--force] [--dry-run]`);
    return await exitConfigurationFailure(sandboxName);
  }

  const baseline = policies.resolveSandboxBaselinePolicy(sandboxName);
  if (!baseline) {
    console.error(`  Could not read the baseline policy for sandbox '${sandboxName}'.`);
    return await exitConfigurationFailure(sandboxName);
  }

  const entry = policies.getSandboxBaselineEntry(sandboxName, key);
  if (!entry) {
    console.error(`  Unknown baseline entry '${key}'.`);
    console.error(
      `  Valid baseline keys: ${listBaselineEntryKeys(baseline.content).join(", ") || "(none)"}`,
    );
    return await exitConfigurationFailure(sandboxName);
  }

  if (isProtectedBaselineExclusionKey(key)) {
    console.error(
      `  Baseline entry '${key}' is required for managed inference and cannot be excluded.`,
    );
    return await exitConfigurationFailure(sandboxName);
  }

  const featureImpact = getBaselineExclusionFeatureImpact(baseline.agent, key);
  if (!featureImpact) {
    console.error(
      `  Baseline entry '${key}' has no supported-feature impact disclosure and cannot be excluded safely.`,
    );
    return await exitConfigurationFailure(sandboxName);
  }

  printBaselineEntryScope(
    `  Excluding baseline entry '${key}' from '${sandboxName}' removes:`,
    key,
    entry,
  );
  console.log(`  ${YW}Support impact: ${featureImpact}${R}`);

  const digest = digestBaselineEntry(entry);
  if (dryRun) {
    recordConfigurationResult(sandboxName, "checked", "unchanged");
    console.log("  --dry-run: no changes applied.");
    return;
  }

  if (isNonInteractive() && !explicitAck) {
    console.error(
      "  Non-interactive exclusion requires explicit acknowledgement: pass --force (or --yes).",
    );
    recordConfigurationResult(sandboxName, "skipped", "unchanged");
    await finishTelemetryOperation(1);
    process.exit(1);
  }
  if (!explicitAck) {
    const confirm = await askPrompt(`  Exclude '${key}' from sandbox '${sandboxName}'? [y/N]: `);
    if (!confirm.trim().toLowerCase().startsWith("y")) {
      recordConfigurationResult(sandboxName, "cancelled", "unchanged");
      return;
    }
  }

  if (!(await policies.excludeBaselineEntry(sandboxName, key, digest))) {
    await refreshSandboxPolicyContextFile(sandboxName);
    return await exitConfigurationFailure(sandboxName);
  }
  console.log(`  ${G}✓${R} Excluded baseline entry '${key}' for '${sandboxName}'.`);
  await refreshSandboxPolicyContextFile(sandboxName);
}

export async function restoreSandboxBaseline(
  sandboxName: string,
  options: PolicyBaselineOptions = {},
): Promise<void> {
  return withSandboxMutationLockUnlessPreview(sandboxName, options.dryRun, () =>
    restoreSandboxBaselineUnlocked(sandboxName, options),
  );
}

async function restoreSandboxBaselineUnlocked(
  sandboxName: string,
  options: PolicyBaselineOptions,
): Promise<void> {
  const dryRun = Boolean(options.dryRun);
  const explicitAck = Boolean(options.yes || options.force);
  const key = options.key?.trim();
  const usage = `  Usage: ${CLI_NAME} <sandbox> policy restore <key> [--yes|-y] [--force] [--dry-run]`;
  if (!key) {
    console.error("  A baseline key is required.");
    console.error(usage);
    return await exitConfigurationFailure(sandboxName);
  }

  const baseline = policies.resolveSandboxBaselinePolicy(sandboxName);
  if (!baseline) {
    console.error(`  Could not read the baseline policy for sandbox '${sandboxName}'.`);
    return await exitConfigurationFailure(sandboxName);
  }

  const entry = policies.getSandboxBaselineEntry(sandboxName, key);
  const expectedTargetDigest = entry ? digestBaselineEntry(entry) : null;
  if (entry) {
    printBaselineEntryScope(
      `  Restoring baseline entry '${key}' for '${sandboxName}' re-allows:`,
      key,
      entry,
    );
  } else {
    console.log(
      `  ${YW}⚠${R} The current baseline no longer defines '${key}'; no change is needed.`,
    );
  }

  if (dryRun) {
    recordConfigurationResult(sandboxName, "checked", "unchanged");
    console.log("  --dry-run: no changes applied.");
    return;
  }

  if (isNonInteractive() && !explicitAck) {
    console.error(
      "  Non-interactive restore requires explicit acknowledgement: pass --force (or --yes).",
    );
    console.error(usage);
    recordConfigurationResult(sandboxName, "skipped", "unchanged");
    await finishTelemetryOperation(1);
    process.exit(1);
  }
  if (!explicitAck) {
    let confirm: string;
    try {
      confirm = await askPrompt(`  Restore '${key}' for sandbox '${sandboxName}'? [y/N]: `);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "EOF") throw error;
      console.error("  No input available on stdin, so policy restore cannot prompt.");
      console.error(usage);
      return await exitConfigurationFailure(sandboxName);
    }
    if (!confirm.trim().toLowerCase().startsWith("y")) {
      console.log("  Cancelled.");
      recordConfigurationResult(sandboxName, "cancelled", "unchanged");
      return;
    }
  }

  if (!(await policies.restoreBaselineEntry(sandboxName, key, { expectedTargetDigest }))) {
    await refreshSandboxPolicyContextFile(sandboxName);
    return await exitConfigurationFailure(sandboxName);
  }
  console.log(`  ${G}✓${R} Restored baseline entry '${key}' for '${sandboxName}'.`);
  await refreshSandboxPolicyContextFile(sandboxName);
}
