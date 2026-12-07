// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// `channels add --force` must not offer a rebuild that always aborts on the
// conflict --force just overrode (#14072).

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  discordBinding,
  discordChannel,
  makePlan,
  planEntry,
  slackBindings,
  slackChannel,
  tgBinding,
  tgChannel,
} from "../../../../test/helpers/messaging-conflict-fixtures";
import {
  createRebuildFlowHarness,
  installRebuildFlowTestHooks,
} from "../../../../test/helpers/rebuild-flow-generic-harness";
import { registry as rebuildRegistry } from "../../../../test/helpers/rebuild-flow-harness";
import { prepareSandboxMessagingPreflight } from "../../onboard/sandbox-messaging-preflight";
import { listChannels } from "../../sandbox/channels";
import * as runtime from "../../adapters/openshell/runtime";
import * as commandTransport from "../../adapters/sandbox/command-transport";
import * as defs from "../../agent/defs";
import * as ports from "../../core/ports";
import * as store from "../../credentials/store";
import * as gatewayRuntime from "../../gateway-runtime-action";
import {
  createBuiltInMessagingHookRegistry,
  MessagingSetupApplier,
  type MessagingOpenShellRunner,
} from "../../messaging";
import * as policy from "../../policy";
import { hashCredential } from "../../security/credential-hash";
import * as onboardSession from "../../state/onboard-session";
import * as registry from "../../state/registry";
import type { SandboxEntry } from "../../state/registry";
import * as crossPortRegistry from "../../state/registry/cross-port";
import { addSandboxChannel } from "./policy-channel";
import { policyChannelDependencies } from "./policy-channel-dependencies";
import { preflightRebuildMessagingConflicts } from "./rebuild-messaging-conflict-preflight";
import { stageMessagingManifestPlanForRebuild } from "./rebuild-messaging-stage";

vi.mock("../../state/mcp-lifecycle-lock", () => ({
  withSandboxMutationLock: async (_name: string, operation: () => Promise<void>) => operation(),
}));

const TELEGRAM_TOKEN = "123456:AAH-force-rebuild-token";
const CREDENTIALS: Record<string, string> = {
  TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN,
  SLACK_BOT_TOKEN: "xoxb-alpha-bot-token",
  SLACK_APP_TOKEN: "xapp-alpha-app-token",
};
const BOB_TELEGRAM_HASH = hashCredential(TELEGRAM_TOKEN) as string;
const BOB_TELEGRAM = planEntry(
  "bob",
  makePlan("bob", { channels: [tgChannel()], credentialBindings: [tgBinding(BOB_TELEGRAM_HASH)] }),
) as SandboxEntry;
const BOB_SLACK = planEntry(
  "bob",
  makePlan("bob", {
    channels: [slackChannel()],
    credentialBindings: slackBindings("bob-bot-hash", "bob-app-hash", "bob"),
  }),
) as SandboxEntry;

const ALPHA_SLACK = planEntry(
  "alpha",
  makePlan("alpha", {
    channels: [slackChannel()],
    credentialBindings: slackBindings("alpha-bot-hash", "alpha-app-hash", "alpha"),
  }),
) as SandboxEntry;

let alpha: SandboxEntry;

function arrangeSandboxes(other: SandboxEntry, messaging?: SandboxEntry["messaging"]): void {
  alpha = { name: "alpha", agent: "openclaw", messaging } as SandboxEntry;
  const all = () => [alpha, other];
  vi.spyOn(registry, "listSandboxes").mockImplementation(() => ({
    sandboxes: all(),
    defaultSandbox: "alpha",
  }));
  vi.spyOn(registry, "getSandbox").mockImplementation(
    (name: string) => all().find((entry) => entry.name === name) ?? null,
  );
  vi.spyOn(registry, "updateSandbox").mockImplementation((_name, updates) => {
    Object.assign(alpha, updates);
    return true;
  });
}

function rebuildRunsMessagingPreflight(): void {
  vi.stubEnv("NEMOCLAW_MESSAGING_PLAN_B64", undefined);
  vi.mocked(policyChannelDependencies.rebuildSandbox).mockImplementation(async (sandboxName) => {
    const name = String(sandboxName);
    const plan = await stageMessagingManifestPlanForRebuild(name, alpha, "openclaw", console.log);
    await preflightRebuildMessagingConflicts(plan, {
      sandboxName: name,
      gatewayName: "nemoclaw",
      registry,
      cliName: () => "nemoclaw",
      log: (message) => console.log(message),
      error: (message) => console.error(message),
      preEnableHookRegistry: createBuiltInMessagingHookRegistry(),
      bail: (message) => {
        throw new Error(message);
      },
    });
  });
}

function output(): string {
  return [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls]
    .map((call) => call.map(String).join(" "))
    .join("\n");
}

describe("channels add --force rebuild offer (#14072)", () => {
  let stdinIsTty: PropertyDescriptor | undefined;

  beforeEach(() => {
    stdinIsTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    vi.stubEnv("NEMOCLAW_NON_INTERACTIVE", "");
    vi.stubEnv("NEMOCLAW_SKIP_TELEGRAM_REACHABILITY", "1");
    vi.stubEnv("NEMOCLAW_SKIP_SLACK_AUTH_VALIDATION", "1");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
    vi.spyOn(crossPortRegistry, "findSandboxAcrossGatewayRoots").mockImplementation((name) => {
      const entry = registry.getSandbox(name);
      return entry ? { entry, gatewayPort: null, registryFile: registry.REGISTRY_FILE } : null;
    });
    vi.spyOn(registry, "getDisabledChannels").mockReturnValue([]);
    vi.spyOn(defs, "loadAgent").mockReturnValue({ name: "openclaw" } as defs.AgentDefinition);
    vi.spyOn(store, "getCredential").mockImplementation((key: string) => CREDENTIALS[key] ?? null);
    vi.spyOn(store, "saveCredential").mockImplementation(() => undefined);
    vi.spyOn(store, "prompt").mockResolvedValue("");
    vi.spyOn(onboardSession, "loadSession").mockReturnValue(null);
    vi.spyOn(policy, "loadPreset").mockReturnValue("network_policies:\n  stub: {}\n");
    vi.spyOn(policy, "parsePresetPolicyKeys").mockReturnValue(["stub"]);
    vi.spyOn(policy, "listPresets").mockReturnValue([]);
    vi.spyOn(policy, "getPresetContentGatewayState").mockResolvedValue("absent");
    vi.spyOn(policy, "logPresetScopeForState").mockImplementation(() => undefined);
    vi.spyOn(policy, "getAppliedPresets").mockResolvedValue([]);
    vi.spyOn(policy, "applyPreset").mockResolvedValue(true);
    vi.spyOn(policyChannelDependencies, "upsertMessagingProviders").mockReturnValue([]);
    vi.spyOn(policyChannelDependencies, "revalidateChannelProviderPolicy").mockResolvedValue();
    vi.spyOn(policyChannelDependencies, "rebuildSandbox").mockResolvedValue();
    vi.spyOn(
      policyChannelDependencies,
      "createMessagingHostForwardPreEnableHookRegistry",
    ).mockReturnValue(createBuiltInMessagingHookRegistry());
    const healthy = {
      state: "healthy_named",
      activeGateway: "nemoclaw",
      diagnostic: "",
      recoveryBlocked: false,
      unavailable: false,
    } as const;
    vi.spyOn(gatewayRuntime, "recoverNamedGatewayRuntime").mockResolvedValue({
      recovered: true,
      before: healthy,
      after: healthy,
      attempted: false,
    });
    vi.spyOn(runtime, "runOpenshell").mockReturnValue({
      pid: 0,
      output: [null, "", ""],
      stdout: "",
      stderr: "",
      status: 0,
      signal: null,
    });
    vi.spyOn(commandTransport, "executeSandboxExecCommand").mockRejectedValue(
      new commandTransport.SandboxCommandTransportError("unavailable"),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    stdinIsTty
      ? Object.defineProperty(process.stdin, "isTTY", stdinIsTty)
      : Reflect.deleteProperty(process.stdin, "isTTY");
  });

  describe("offered rebuild through recreation", () => {
    installRebuildFlowTestHooks();
    it("applies Telegram to the replacement and refuses the same match on a standalone rebuild", async () => {
      arrangeSandboxes(BOB_TELEGRAM);
      const writeConfig = vi.fn<MessagingOpenShellRunner>().mockReturnValue({ status: 0 });
      vi.mocked(policyChannelDependencies.rebuildSandbox).mockImplementation(async (name, args) => {
        const harness = createRebuildFlowHarness({
          sandboxEntry: { messaging: alpha.messaging },
          buildMessagingRebuildPlan: () => alpha.messaging?.plan,
          onboard: async (_session, options) => {
            expect(options.resume).toBe(true);
            const staged = MessagingSetupApplier.readPlanFromEnv();
            assert.ok(staged, "Missing replacement messaging plan");
            expect(staged.sandboxName).toBe(name);
            await prepareSandboxMessagingPreflight(
              {
                sandboxName: staged.sandboxName,
                agentName: staged.agent,
                channels: listChannels(),
                enabledChannels: staged.channels.map(({ channelId }) => channelId),
                webSearchConfig: null,
                env: process.env,
              },
              {
                readMessagingPlanFromEnv: () => MessagingSetupApplier.readPlanFromEnv(),
                resolveDisabledChannels: () => [],
                gatewayName: () => "nemoclaw",
                registry: rebuildRegistry,
                isNonInteractive: () => true,
                promptYesNoOrDefault: async () => false,
                cliName: () => "nemoclaw",
                log: console.log,
                error: console.error,
                exitProcess: (code) => {
                  throw new Error(`onboard exit ${code}`);
                },
                providerExistsInGateway: () => false,
                providerMatchesGatewayCredential: () => false,
                getValidatedMessagingTokenByEnvKey: (_channels, key) => CREDENTIALS[key] ?? null,
                getCredential: (key) => CREDENTIALS[key] ?? null,
                normalizeCredentialValue: store.normalizeCredentialValue,
                registerExtraPlaceholderProviders: () => [],
                getMessagingChannelForEnvKey: () => "telegram",
              },
            );
            await MessagingSetupApplier.applyAgentConfigAtOpenShell(staged, {
              runOpenshell: writeConfig,
            });
          },
        });
        harness.preflightMessagingConflictsSpy.mockImplementation(
          preflightRebuildMessagingConflicts,
        );
        vi.mocked(rebuildRegistry.listSandboxes).mockReturnValue({ sandboxes: [BOB_TELEGRAM] });
        await harness.rebuildSandbox(name, args, { throwOnError: true });
        expect(harness.backupSandboxStateSpy).toHaveBeenCalledOnce();
        expect(harness.onboardSpy).toHaveBeenCalledOnce();
      });

      await addSandboxChannel("alpha", { channel: "telegram", force: true });

      const patch = writeConfig.mock.calls.find(([args]) => args.includes("patch"));
      expect(patch?.[0]).toContain("alpha");
      expect(JSON.parse(patch?.[1]?.input ?? "{}")).toMatchObject({
        channels: { telegram: { enabled: true } },
      });
      await expect(policyChannelDependencies.rebuildSandbox("alpha", ["--yes"])).rejects.toThrow(
        "Rebuild aborted: messaging channel conflict.",
      );
    });
  });

  it("queues a conflict-free forced add after an unrecognized rebuild answer", async () => {
    arrangeSandboxes(BOB_SLACK);
    vi.mocked(store.prompt).mockResolvedValue("nope");
    const offeredRebuild = vi.spyOn(policyChannelDependencies, "rebuildSandboxAcceptingConflicts");

    await addSandboxChannel("alpha", { channel: "telegram", force: true });

    expect(alpha.messaging?.plan.channels.map(({ channelId }) => channelId)).toContain("telegram");
    expect(policyChannelDependencies.rebuildSandbox).not.toHaveBeenCalled();
    expect(offeredRebuild).not.toHaveBeenCalled();
    expect(output()).toContain("Run 'nemoclaw alpha rebuild' when you are ready to apply");
  });

  it.each([
    { mode: "non-interactive", env: "1", answer: "" },
    { mode: "declined", env: "", answer: "n" },
    { mode: "answered with nope", env: "", answer: "nope" },
  ])(
    "explains how to apply a forced telegram channel when the rebuild is $mode",
    async ({ env, answer }) => {
      vi.stubEnv("NEMOCLAW_NON_INTERACTIVE", env);
      vi.mocked(store.prompt).mockResolvedValue(answer);
      arrangeSandboxes(BOB_TELEGRAM);
      const offeredRebuild = vi.spyOn(
        policyChannelDependencies,
        "rebuildSandboxAcceptingConflicts",
      );

      await addSandboxChannel("alpha", { channel: "telegram", force: true });

      expect(offeredRebuild).not.toHaveBeenCalled();
      expect(policyChannelDependencies.rebuildSandbox).not.toHaveBeenCalled();
      expect(output()).toContain("Change queued (add 'telegram').");
      expect(output()).toContain(
        "A standalone 'nemoclaw alpha rebuild' stops on the telegram conflict you overrode.",
      );
      expect(output()).toContain("rerun this command in an interactive terminal");
      expect(output()).not.toContain("when you are ready to apply");
    },
  );

  it.each([
    { channel: "slack", messaging: undefined },
    { channel: "telegram", messaging: ALPHA_SLACK.messaging },
  ])(
    "names the Slack gateway conflict when adding $channel with --force",
    async ({ channel, messaging }) => {
      arrangeSandboxes(BOB_SLACK, messaging);
      vi.mocked(store.prompt).mockResolvedValue("y");

      await addSandboxChannel("alpha", { channel, force: true });

      expect(output()).toContain("Slack Socket Mode is already enabled for sandbox 'bob'");
      expect(output()).toContain("Rebuild would stop on the slack conflict you overrode");
      expect(store.prompt).not.toHaveBeenCalledWith(expect.stringContaining("Rebuild 'alpha' now"));
      expect(policyChannelDependencies.rebuildSandbox).not.toHaveBeenCalled();
    },
  );

  it("queues a forced Telegram add when the peer credential hash is missing", async () => {
    const peer = planEntry(
      "bob",
      makePlan("bob", {
        channels: [tgChannel()],
        credentialBindings: [tgBinding()],
      }),
    ) as SandboxEntry;
    arrangeSandboxes(peer);
    rebuildRunsMessagingPreflight();
    await addSandboxChannel("alpha", { channel: "telegram", force: true });

    expect(alpha.messaging?.plan.channels.map(({ channelId }) => channelId)).toContain("telegram");
    expect(store.prompt).not.toHaveBeenCalledWith(expect.stringContaining("Rebuild 'alpha' now"));
    expect(policyChannelDependencies.rebuildSandbox).not.toHaveBeenCalled();
    expect(output()).toContain("Refresh the missing credential identity");
    expect(output()).toContain("repeat the peer add with --force");
    expect(alpha.messaging?.plan.credentialBindings).toContainEqual(
      expect.objectContaining({ channelId: "telegram", credentialHash: BOB_TELEGRAM_HASH }),
    );
    await expect(policyChannelDependencies.rebuildSandbox("alpha", ["--yes"])).rejects.toThrow(
      "Rebuild aborted: messaging channel conflict.",
    );
  });

  it.each([
    {
      reason: "the peer hash is missing",
      local: discordBinding("local"),
      peer: discordBinding(),
      recovery: "NEMOCLAW_GATEWAY_PORT=9000 nemoclaw bob channels add discord",
    },
    {
      reason: "the local hash is missing",
      local: discordBinding(),
      peer: discordBinding("peer"),
      recovery: "NEMOCLAW_GATEWAY_PORT=9000 nemoclaw alpha channels add discord",
    },
    {
      reason: "the local token is unavailable despite its saved hash",
      local: { ...discordBinding("local"), credentialAvailable: false },
      peer: discordBinding("peer"),
      recovery: "NEMOCLAW_GATEWAY_PORT=9000 nemoclaw alpha channels add discord",
    },
    {
      reason: "the peer token is unavailable despite its saved hash",
      local: discordBinding("local"),
      peer: { ...discordBinding("peer"), credentialAvailable: false },
      recovery: "NEMOCLAW_GATEWAY_PORT=9000 nemoclaw bob channels add discord",
    },
    {
      reason: "both Discord tokens match",
      local: discordBinding("shared"),
      peer: discordBinding("shared"),
      recovery: "Sandbox 'bob' uses the same discord credential",
    },
  ])("queues the Telegram match when $reason", async ({ local, peer, recovery }) => {
    vi.spyOn(ports, "GATEWAY_PORT", "get").mockReturnValue(9000);
    const other = planEntry(
      "bob",
      makePlan("bob", {
        channels: [tgChannel(), discordChannel()],
        credentialBindings: [tgBinding(BOB_TELEGRAM_HASH), peer],
      }),
    ) as SandboxEntry;
    const plan = makePlan("alpha", {
      channels: [discordChannel()],
      credentialBindings: [local],
    });
    arrangeSandboxes(other, { schemaVersion: 1, plan });

    await addSandboxChannel("alpha", { channel: "telegram", force: true });

    expect(alpha.messaging?.plan.channels.map(({ channelId }) => channelId)).toContain("telegram");
    expect(store.prompt).not.toHaveBeenCalledWith(expect.stringContaining("Rebuild 'alpha' now"));
    expect(policyChannelDependencies.rebuildSandbox).not.toHaveBeenCalled();
    expect(output()).toContain("Change queued (add 'telegram').");
    expect(output()).toContain(recovery);
    expect(output()).toContain("Sandbox 'bob' uses the same telegram credential");
  });

  it.each([
    {
      channel: discordChannel(),
      bindings: [{ ...discordBinding("local"), credentialAvailable: false }],
    },
    {
      channel: slackChannel(),
      bindings: slackBindings("local-bot", "local-app").map((binding) =>
        binding.providerEnvKey === "SLACK_APP_TOKEN"
          ? { ...binding, credentialAvailable: false }
          : binding,
      ),
    },
  ])(
    "explains rebuild recovery when $channel.channelId is incomplete and Telegram is shared",
    async ({ channel, bindings }) => {
      vi.spyOn(ports, "GATEWAY_PORT", "get").mockReturnValue(9000);
      vi.stubEnv("DISCORD_BOT_TOKEN", "intended-discord-token");
      const plan = makePlan("alpha", {
        channels: [channel, tgChannel()],
        credentialBindings: [...bindings, tgBinding(BOB_TELEGRAM_HASH)],
      });
      arrangeSandboxes(BOB_TELEGRAM, { schemaVersion: 1, plan });
      rebuildRunsMessagingPreflight();

      await expect(policyChannelDependencies.rebuildSandbox("alpha", ["--yes"])).rejects.toThrow(
        "Rebuild aborted: messaging channel conflict.",
      );
      const target = "NEMOCLAW_GATEWAY_PORT=9000 nemoclaw alpha";
      const refusal = output();
      expect(refusal).toContain(`credential hashes are unavailable for ${channel.channelId}`);
      expect(refusal).toContain(
        `'${target} channels add ${channel.channelId}' with its intended credentials`,
      );
      expect(refusal).toContain(
        `Resolve all remaining peer conflicts before running '${target} rebuild'`,
      );
      expect(refusal).toContain(
        `run '${target} channels add <channel> --force' interactively for that channel and accept the offered rebuild`,
      );
    },
  );

  it("offers the Telegram rebuild when a stopped Discord channel lacks a hash", async () => {
    const other = planEntry(
      "bob",
      makePlan("bob", {
        channels: [tgChannel(), discordChannel()],
        credentialBindings: [tgBinding(BOB_TELEGRAM_HASH), discordBinding()],
      }),
    ) as SandboxEntry;
    const plan = makePlan("alpha", {
      channels: [{ ...discordChannel(), active: false, disabled: true }],
      credentialBindings: [discordBinding()],
      disabledChannels: ["discord"],
    });
    arrangeSandboxes(other, { schemaVersion: 1, plan });
    rebuildRunsMessagingPreflight();

    await addSandboxChannel("alpha", { channel: "telegram", force: true });

    expect(alpha.messaging?.plan.disabledChannels).toContain("discord");
    expect(alpha.messaging?.plan.channels).toContainEqual(
      expect.objectContaining({ channelId: "discord", active: false, disabled: true }),
    );
    expect(policyChannelDependencies.rebuildSandbox).toHaveBeenCalledOnce();
  });

  it("queues a confirmed Slack bot match when the peer app hash is missing", async () => {
    const peer = planEntry(
      "bob",
      makePlan("bob", {
        channels: [slackChannel()],
        credentialBindings: slackBindings(
          hashCredential(CREDENTIALS.SLACK_BOT_TOKEN) ?? undefined,
          undefined,
          "bob",
        ),
      }),
    );
    arrangeSandboxes({ ...peer, gatewayName: "another-gateway" } as SandboxEntry);
    await addSandboxChannel("alpha", { channel: "slack", force: true });
    expect(output()).toContain(
      "uses the same slack credential, but another credential hash is unavailable",
    );
    expect(output()).toContain("Refresh the missing credential identity");
    expect(store.prompt).not.toHaveBeenCalledWith(expect.stringContaining("Rebuild 'alpha' now"));
    expect(policyChannelDependencies.rebuildSandbox).not.toHaveBeenCalled();
  });

  it("refreshes a legacy peer's hash only after it accepts the confirmed credential match", async () => {
    const missing = makePlan("alpha", {
      channels: [tgChannel()],
      credentialBindings: [tgBinding()],
    });
    arrangeSandboxes(BOB_TELEGRAM, { schemaVersion: 1, plan: missing });
    await expect(addSandboxChannel("alpha", { channel: "telegram" })).rejects.toThrow(
      "process.exit(1)",
    );
    expect(alpha.messaging?.plan.credentialBindings[0]?.credentialHash).toBeUndefined();

    vi.mocked(store.prompt).mockResolvedValue("n");
    await addSandboxChannel("alpha", { channel: "telegram", force: true });

    expect(alpha.messaging?.plan.credentialBindings).toContainEqual(
      expect.objectContaining({ channelId: "telegram", credentialHash: BOB_TELEGRAM_HASH }),
    );
    expect(policyChannelDependencies.rebuildSandbox).not.toHaveBeenCalled();
  });

  it("requires both conflicts to be resolved before a standalone rebuild", async () => {
    const peer = planEntry(
      "bob",
      makePlan("bob", {
        channels: [slackChannel(), tgChannel()],
        credentialBindings: [
          ...slackBindings("bob-bot", "bob-app", "bob"),
          tgBinding(BOB_TELEGRAM_HASH),
        ],
      }),
    ) as SandboxEntry;
    arrangeSandboxes(peer, ALPHA_SLACK.messaging);
    await addSandboxChannel("alpha", { channel: "telegram", force: true });

    expect(output()).toContain("uses the same telegram credential");
    expect(output()).toContain("Rebuild would stop on the slack conflict");
    expect(output()).toContain(
      "Resolve all reported conflicts before running 'nemoclaw alpha rebuild'",
    );
    expect(policyChannelDependencies.rebuildSandbox).not.toHaveBeenCalled();
    Object.assign(peer, BOB_TELEGRAM);
    rebuildRunsMessagingPreflight();
    await expect(policyChannelDependencies.rebuildSandbox("alpha", ["--yes"])).rejects.toThrow(
      "Rebuild aborted: messaging channel conflict.",
    );
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("same telegram credential"));

    vi.mocked(console.error).mockClear();
    Object.assign(peer, BOB_SLACK);
    await expect(policyChannelDependencies.rebuildSandbox("alpha", ["--yes"])).rejects.toThrow(
      "Rebuild aborted: messaging channel conflict.",
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Slack Socket Mode is already enabled for sandbox 'bob'"),
    );
  });

  it("suggests removing Slack when its hook blocks adding Telegram without --force", async () => {
    arrangeSandboxes(BOB_SLACK, ALPHA_SLACK.messaging);

    await expect(addSandboxChannel("alpha", { channel: "telegram" })).rejects.toThrow(
      "process.exit(1)",
    );

    expect(output()).toContain("channels remove slack` on the other sandbox");
    expect(policyChannelDependencies.rebuildSandbox).not.toHaveBeenCalled();
  });
});
