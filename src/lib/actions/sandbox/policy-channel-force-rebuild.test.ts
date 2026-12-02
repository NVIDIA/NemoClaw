// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

// `channels add --force` must not offer a rebuild that always aborts on the
// conflict --force just overrode (#14072).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  makePlan,
  planEntry,
  slackBindings,
  slackChannel,
  tgBinding,
  tgChannel,
} from "../../../../test/helpers/messaging-conflict-fixtures";
import * as runtime from "../../adapters/openshell/runtime";
import * as commandTransport from "../../adapters/sandbox/command-transport";
import * as defs from "../../agent/defs";
import * as store from "../../credentials/store";
import * as gatewayRuntime from "../../gateway-runtime-action";
import { createBuiltInMessagingHookRegistry } from "../../messaging";
import * as policy from "../../policy";
import { hashCredential } from "../../security/credential-hash";
import * as onboardSession from "../../state/onboard-session";
import * as registry from "../../state/registry";
import type { SandboxEntry } from "../../state/registry";
import * as crossPortRegistry from "../../state/registry/cross-port";
import { addSandboxChannel } from "./policy-channel";
import { policyChannelDependencies } from "./policy-channel-dependencies";
import { preflightRebuildMessagingConflicts } from "./rebuild-messaging-conflict-preflight";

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
  vi.mocked(policyChannelDependencies.rebuildSandbox).mockImplementation(async (sandboxName) =>
    preflightRebuildMessagingConflicts(alpha.messaging?.plan ?? null, {
      sandboxName: String(sandboxName),
      gatewayName: "nemoclaw",
      registry,
      cliName: () => "nemoclaw",
      log: (message) => console.log(message),
      error: (message) => console.error(message),
      preEnableHookRegistry: createBuiltInMessagingHookRegistry(),
      bail: (message) => {
        throw new Error(message);
      },
    }),
  );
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
      return entry ? { entry, gatewayPort: null, registryFile: "/test/sandboxes.json" } : null;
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

  it("applies the forced telegram channel through the rebuild it offers", async () => {
    arrangeSandboxes(BOB_TELEGRAM);
    rebuildRunsMessagingPreflight();

    await addSandboxChannel("alpha", { channel: "telegram", force: true });

    expect(alpha.messaging?.plan.credentialBindings).toContainEqual(
      expect.objectContaining({ channelId: "telegram", credentialHash: BOB_TELEGRAM_HASH }),
    );
    expect(policyChannelDependencies.rebuildSandbox).toHaveBeenCalledWith("alpha", ["--yes"]);
    expect(output()).toContain("keeps the --force override for the telegram conflict with 'bob'");
    expect(output()).not.toContain("Rebuild aborted");
    expect(process.exit).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "non-interactive", env: "1", answer: "" },
    { mode: "declined", env: "", answer: "n" },
  ])(
    "explains how to apply a forced telegram channel when the rebuild is $mode",
    async ({ env, answer }) => {
      vi.stubEnv("NEMOCLAW_NON_INTERACTIVE", env);
      vi.mocked(store.prompt).mockResolvedValue(answer);
      arrangeSandboxes(BOB_TELEGRAM);

      await addSandboxChannel("alpha", { channel: "telegram", force: true });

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

  it("suggests removing Slack when its hook blocks adding Telegram without --force", async () => {
    arrangeSandboxes(BOB_SLACK, ALPHA_SLACK.messaging);

    await expect(addSandboxChannel("alpha", { channel: "telegram" })).rejects.toThrow(
      "process.exit(1)",
    );

    expect(output()).toContain("channels remove slack` on the other sandbox");
    expect(policyChannelDependencies.rebuildSandbox).not.toHaveBeenCalled();
  });
});
