// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from "vitest";

import {
  makePlan,
  planEntry,
  slackBindings,
  slackChannel,
  tgBinding,
  tgChannel,
} from "../../../test/helpers/messaging-conflict-fixtures";
import { findChannelConflictsFromPlan } from "../messaging/applier";
import {
  hasVerifiedCredentialMatch,
  verifiedCredentialConflict,
  withAcceptedMessagingConflicts,
} from "../messaging/applier/conflict-detection/accepted-conflicts";
import { SLACK_SOCKET_MODE_GATEWAY_CONFLICT_HOOK_HANDLER_ID } from "../messaging/channels/slack/hooks";
import { TEAMS_HOST_FORWARD_PORT_CONFLICT_HOOK_HANDLER_ID } from "../messaging/channels/teams/hooks";
import type { SandboxMessagingPlan } from "../messaging/manifest";
import { enforceMessagingChannelConflicts } from "./messaging-conflict-guard";
import { checkPortAvailable } from "./preflight";

vi.mock("./preflight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./preflight")>()),
  checkPortAvailable: vi.fn(),
}));

class AbortError extends Error {}

const TEAMS_HOST_FORWARD_PORT_CONFLICT_HOOK = {
  channelId: "teams",
  id: "teams-host-forward-port-conflict",
  phase: "pre-enable",
  handler: TEAMS_HOST_FORWARD_PORT_CONFLICT_HOOK_HANDLER_ID,
  inputs: ["webhookPort"],
  onFailure: "abort",
} as const satisfies SandboxMessagingPlan["channels"][number]["hooks"][number];

function teamsPlan(sandboxName: string): SandboxMessagingPlan {
  return makePlan(sandboxName, {
    channels: [
      {
        channelId: "teams",
        displayName: "Microsoft Teams",
        authMode: "token-paste",
        active: true,
        selected: true,
        configured: true,
        disabled: false,
        inputs: [
          {
            channelId: "teams",
            inputId: "webhookPort",
            kind: "config",
            required: false,
            sourceEnv: "MSTEAMS_PORT",
            statePath: "teamsConfig.webhookPort",
            value: "3978",
          },
        ],
        hostForward: { channelId: "teams", port: 3978, label: "Microsoft Teams webhook" },
        hooks: [TEAMS_HOST_FORWARD_PORT_CONFLICT_HOOK],
      },
    ],
    credentialBindings: [
      {
        channelId: "teams",
        credentialId: "teamsClientSecret",
        sourceInput: "clientSecret",
        providerName: `${sandboxName}-teams-bridge`,
        providerEnvKey: "MSTEAMS_APP_PASSWORD",
        placeholder: "openshell:resolve:env:MSTEAMS_APP_PASSWORD",
        credentialAvailable: true,
        credentialHash: `${sandboxName}-teams-hash`,
      },
    ],
  });
}

const SLACK_SOCKET_MODE_GATEWAY_CONFLICT_HOOK = {
  channelId: "slack",
  id: "slack-socket-mode-gateway-conflict",
  phase: "pre-enable",
  handler: SLACK_SOCKET_MODE_GATEWAY_CONFLICT_HOOK_HANDLER_ID,
  onFailure: "abort",
} as const satisfies SandboxMessagingPlan["channels"][number]["hooks"][number];

// Distinct per-sandbox token hashes so the credential-sharing axis stays
// silent and the gateway axis is exercised in isolation: the whole point of
// #4953 is that *different* Slack apps still collide on a shared gateway.
function slackPlan(sandboxName: string): SandboxMessagingPlan {
  return makePlan(sandboxName, {
    channels: [
      {
        ...slackChannel(),
        hooks: [SLACK_SOCKET_MODE_GATEWAY_CONFLICT_HOOK],
      },
    ],
    credentialBindings: slackBindings(`${sandboxName}-bot`, `${sandboxName}-app`, sandboxName),
  });
}

function makeDeps(overrides: Record<string, unknown> = {}) {
  const log = vi.fn();
  const error = vi.fn();
  const promptContinue = vi.fn(async () => false);
  const exit = vi.fn((_code: number) => {
    throw new AbortError("exit");
  }) as unknown as (code: number) => never;
  const otherSlack = { ...planEntry("alice", slackPlan("alice")), gatewayName: "nemoclaw" };
  const deps = {
    sandboxName: "bob",
    gatewayName: "nemoclaw",
    currentPlan: slackPlan("bob"),
    registry: {
      listSandboxes: () => ({ sandboxes: [otherSlack], defaultSandbox: "alice" }),
      updateSandbox: vi.fn(() => true),
    },
    checkGatewayLiveness: () => false,
    providerExists: () => false,
    isNonInteractive: () => true,
    promptContinue,
    cliName: () => "nemoclaw",
    log,
    error,
    exit,
    ...overrides,
  };
  return { deps, log, error, promptContinue, exit };
}

describe("enforceMessagingChannelConflicts — Slack Socket Mode gateway axis (#4953)", () => {
  it("aborts a second Slack sandbox on the same gateway in non-interactive mode", async () => {
    const { deps, error, promptContinue } = makeDeps();
    await expect(enforceMessagingChannelConflicts(deps as never)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Slack Socket Mode is already enabled for sandbox 'alice'"),
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("resolve the messaging pre-enable conflict above"),
    );
    expect(promptContinue).not.toHaveBeenCalled();
  });

  it("aborts an interactive Slack gateway conflict without prompting (#7808)", async () => {
    const promptContinue = vi.fn(async () => true);
    const { deps, error } = makeDeps({ isNonInteractive: () => false, promptContinue });
    await expect(enforceMessagingChannelConflicts(deps as never)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Slack Socket Mode is already enabled for sandbox 'alice'"),
    );
    expect(promptContinue).not.toHaveBeenCalled();
  });

  it("aborts a reused Slack app token across gateways without prompting (#7808)", async () => {
    const sharedAppHash = "shared-app-hash";
    const currentPlan = {
      ...slackPlan("bob"),
      credentialBindings: slackBindings("bob-bot-hash", sharedAppHash, "bob"),
    };
    const otherPlan = {
      ...slackPlan("alice"),
      credentialBindings: slackBindings("alice-bot-hash", sharedAppHash, "alice"),
    };
    const otherSlack = {
      ...planEntry("alice", otherPlan),
      gatewayName: "nemoclaw-9090",
    };
    const promptContinue = vi.fn(async () => true);
    const { deps, error } = makeDeps({
      currentPlan,
      registry: {
        listSandboxes: () => ({ sandboxes: [otherSlack], defaultSandbox: "alice" }),
        updateSandbox: vi.fn(() => true),
      },
      isNonInteractive: () => false,
      promptContinue,
    });

    await expect(enforceMessagingChannelConflicts(deps as never)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(error).toHaveBeenCalledWith(expect.stringContaining("same slack credential"));
    expect(promptContinue).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "interactive", nonInteractive: false },
    { mode: "non-interactive", nonInteractive: true },
  ])(
    "aborts an enabled credential-bearing channel with an unavailable hash in $mode mode (#7808)",
    async ({ nonInteractive }) => {
      const currentPlan = makePlan("bob", {
        channels: [tgChannel()],
        credentialBindings: [{ ...tgBinding(), credentialAvailable: false }],
      });
      const listSandboxes = vi.fn(() => ({
        sandboxes: [
          planEntry(
            "alice",
            makePlan("alice", {
              channels: [tgChannel()],
              credentialBindings: [tgBinding("alice-hash")],
            }),
          ),
        ],
      }));
      const promptContinue = vi.fn(async () => true);
      const { deps, error, exit } = makeDeps({
        currentPlan,
        registry: {
          listSandboxes,
          updateSandbox: vi.fn(() => true),
        },
        isNonInteractive: () => nonInteractive,
        promptContinue,
      });

      await expect(enforceMessagingChannelConflicts(deps as never)).rejects.toBeInstanceOf(
        AbortError,
      );
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("credential hashes are unavailable for telegram"),
      );
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining(
          "An incomplete check must succeed before onboarding or rebuild can continue",
        ),
      );
      expect(listSandboxes).not.toHaveBeenCalled();
      expect(promptContinue).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(1);
    },
  );

  it("aborts when the credential conflict registry read fails (#7808)", async () => {
    const promptContinue = vi.fn(async () => true);
    const { deps, error, exit } = makeDeps({
      registry: {
        listSandboxes: () => {
          throw new Error("registry unavailable");
        },
        updateSandbox: vi.fn(() => true),
      },
      isNonInteractive: () => false,
      promptContinue,
    });

    await expect(enforceMessagingChannelConflicts(deps as never)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(error).toHaveBeenCalledWith(
      "  Could not verify messaging channel conflicts: registry unavailable",
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        "An incomplete check must succeed before onboarding or rebuild can continue",
      ),
    );
    expect(promptContinue).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("aborts when the pre-enable registry read fails (#7808)", async () => {
    const listSandboxes = vi
      .fn()
      .mockReturnValueOnce({ sandboxes: [], defaultSandbox: null })
      .mockImplementationOnce(() => {
        throw new Error("registry unavailable");
      });
    const promptContinue = vi.fn(async () => true);
    const { deps, error, exit } = makeDeps({
      registry: {
        listSandboxes,
        updateSandbox: vi.fn(() => true),
      },
      isNonInteractive: () => false,
      promptContinue,
    });

    await expect(enforceMessagingChannelConflicts(deps as never)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(error).toHaveBeenCalledWith(
      "  Could not verify messaging pre-enable checks: registry unavailable",
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        "An incomplete check must succeed before onboarding or rebuild can continue",
      ),
    );
    expect(promptContinue).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("does not warn when the only other Slack sandbox is on a different gateway", async () => {
    const otherSlack = { ...planEntry("alice", slackPlan("alice")), gatewayName: "nemoclaw-9090" };
    const { deps, log, error } = makeDeps({
      registry: {
        listSandboxes: () => ({ sandboxes: [otherSlack], defaultSandbox: "alice" }),
        updateSandbox: vi.fn(() => true),
      },
    });
    await expect(enforceMessagingChannelConflicts(deps as never)).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("does not block when Slack is stopped on the current sandbox (#4953)", async () => {
    // currentPlan still lists slack as configured/active, but the operator has
    // stopped it on this sandbox, so it must not count as a Socket Mode consumer.
    const { deps, log, error } = makeDeps({ currentSandboxDisabledChannels: ["slack"] });
    await expect(enforceMessagingChannelConflicts(deps as never)).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalledWith(
      expect.stringContaining("Slack Socket Mode is already enabled"),
    );
    expect(error).not.toHaveBeenCalled();
  });

  it("rethrows unexpected pre-enable hook infrastructure failures", async () => {
    const badPlan = makePlan("bob", {
      channels: [
        {
          ...slackChannel(),
          hooks: [
            {
              ...SLACK_SOCKET_MODE_GATEWAY_CONFLICT_HOOK,
              handler: "slack.missingHandler",
            },
          ],
        },
      ],
      credentialBindings: slackBindings("bob-bot-hash", "bob-app-hash", "bob"),
    });
    const { deps, log, error, promptContinue } = makeDeps({
      currentPlan: badPlan,
      isNonInteractive: () => false,
    });

    await expect(enforceMessagingChannelConflicts(deps as never)).rejects.toThrow(
      "Missing messaging hook handler 'slack.missingHandler'",
    );
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(promptContinue).not.toHaveBeenCalled();
  });

  it("is a no-op when the current plan does not enable Slack", async () => {
    const { deps, log } = makeDeps({ currentPlan: makePlan("bob") });
    await expect(enforceMessagingChannelConflicts(deps as never)).resolves.toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });
});

describe("enforceMessagingChannelConflicts — Microsoft Teams host port axis", () => {
  it("probes the webhook port through the default hook registry and aborts on an unrelated listener", async () => {
    vi.mocked(checkPortAvailable).mockResolvedValue({ ok: false, process: "nc", pid: 4321 });
    const { deps, error, promptContinue } = makeDeps({ currentPlan: teamsPlan("bob") });

    await expect(enforceMessagingChannelConflicts(deps as never)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        "Microsoft Teams webhook port 3978 is already in use by nc (PID 4321)",
      ),
    );
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("on the other sandbox"));
    expect(checkPortAvailable).toHaveBeenCalledWith(3978);
    expect(promptContinue).not.toHaveBeenCalled();
  });
});

describe("enforceMessagingChannelConflicts — conflicts accepted by channels add --force (#14072)", () => {
  const telegramMatch = (sandbox: string, channel = "telegram") =>
    verifiedCredentialConflict(channel, sandbox, new Map([["TELEGRAM_BOT_TOKEN", "shared"]]));
  const telegramPlan = (sandboxName: string) =>
    makePlan(sandboxName, { channels: [tgChannel()], credentialBindings: [tgBinding("shared")] });
  const sharedTelegramDeps = (others: readonly string[]) =>
    makeDeps({
      currentPlan: telegramPlan("bob"),
      registry: {
        listSandboxes: () => ({
          sandboxes: others.map((name) => planEntry(name, telegramPlan(name))),
        }),
        updateSandbox: vi.fn(() => true),
      },
    });

  const { deps: matchingPeer } = sharedTelegramDeps(["alice"]);
  const [aliceTelegram] = findChannelConflictsFromPlan(
    "bob",
    matchingPeer.currentPlan,
    matchingPeer.registry,
  ).filter(hasVerifiedCredentialMatch);

  it("passes the shared telegram credential that --force accepted for this sandbox", async () => {
    const { deps, error, exit } = sharedTelegramDeps(["alice"]);

    await withAcceptedMessagingConflicts("bob", [aliceTelegram], () =>
      enforceMessagingChannelConflicts(deps as never),
    );

    expect(error).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it.each([
    { scope: "outside the offered rebuild", run: (check: () => Promise<void>) => check() },
    {
      scope: "with a copy of the detector result",
      run: (check: () => Promise<void>) =>
        withAcceptedMessagingConflicts("bob", [{ ...aliceTelegram }], check),
    },
    {
      scope: "for another sandbox",
      run: (check: () => Promise<void>) =>
        withAcceptedMessagingConflicts("carol", [aliceTelegram], check),
    },
    {
      scope: "for another sandbox's conflict",
      run: (check: () => Promise<void>) =>
        withAcceptedMessagingConflicts("bob", [telegramMatch("carol")], check),
    },
    {
      scope: "for another channel",
      run: (check: () => Promise<void>) =>
        withAcceptedMessagingConflicts("bob", [telegramMatch("alice", "discord")], check),
    },
  ])("still aborts the shared telegram credential accepted $scope", async ({ run }) => {
    const { deps, error, exit } = sharedTelegramDeps(["alice"]);

    await expect(run(() => enforceMessagingChannelConflicts(deps as never))).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Sandbox 'alice' uses the same telegram credential"),
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  it.each([
    {
      initial: ["bot", "other"],
      later: ["rotated", "app"],
      currentBot: "bot",
      expected: { status: "rejected", reason: expect.any(AbortError) },
    },
    {
      initial: ["bot", "other"],
      later: ["bot", "app"],
      currentBot: "bot",
      expected: { status: "rejected", reason: expect.any(AbortError) },
    },
    {
      initial: ["bot", "other"],
      later: ["rotated", "other"],
      currentBot: "rotated",
      expected: { status: "rejected", reason: expect.any(AbortError) },
    },
    {
      initial: ["bot", "other"],
      later: ["bot", undefined],
      currentBot: "bot",
      expected: { status: "rejected", reason: expect.any(AbortError) },
    },
    {
      initial: ["bot", "app"],
      later: ["rotated", "app"],
      currentBot: "bot",
      expected: { status: "rejected", reason: expect.any(AbortError) },
    },
    {
      initial: ["bot", "app"],
      later: ["bot", "rotated-app"],
      currentBot: "bot",
      expected: { status: "rejected", reason: expect.any(AbortError) },
    },
    {
      initial: ["bot", "app"],
      later: ["bot", "app"],
      currentBot: "bot",
      expected: { status: "fulfilled" },
    },
  ])(
    "rechecks every Slack credential identity for the same peer: $initial -> $later",
    async ({ initial, later, currentBot, expected }) => {
      const plan = (name: string, bot?: string, app?: string) =>
        makePlan(name, {
          channels: [slackChannel()],
          credentialBindings: slackBindings(bot, app, name),
        });
      const currentPlan = plan("bob", "bot", "app");
      const peer = (bot?: string, app?: string) => ({
        ...planEntry("alice", plan("alice", bot, app)),
        gatewayName: "another-gateway",
      });
      const listSandboxes = vi
        .fn()
        .mockReturnValue({ sandboxes: [peer(later[0], later[1])] })
        .mockReturnValueOnce({ sandboxes: [peer(initial[0], initial[1])] });
      const registry = { listSandboxes };
      const accepted = findChannelConflictsFromPlan("bob", currentPlan, registry).filter(
        hasVerifiedCredentialMatch,
      );
      const { deps } = makeDeps({ currentPlan: plan("bob", currentBot, "app"), registry });
      const check = withAcceptedMessagingConflicts("bob", accepted, () =>
        enforceMessagingChannelConflicts(deps as never),
      );
      const [outcome] = await Promise.allSettled([check]);
      expect(outcome).toMatchObject(expected);
    },
  );

  it("aborts when the peer loses its credential hash after the matching token was accepted", async () => {
    const peer = planEntry(
      "alice",
      makePlan("alice", {
        channels: [tgChannel()],
        credentialBindings: [tgBinding()],
      }),
    );
    const { deps, error } = makeDeps({
      currentPlan: telegramPlan("bob"),
      registry: { listSandboxes: () => ({ sandboxes: [peer] }) },
    });

    await expect(
      withAcceptedMessagingConflicts("bob", [aliceTelegram], () =>
        enforceMessagingChannelConflicts(deps as never),
      ),
    ).rejects.toBeInstanceOf(AbortError);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("its credential hash is unavailable"),
    );
  });

  it("still aborts a conflict with a sandbox that --force did not accept", async () => {
    const { deps, error, exit } = sharedTelegramDeps(["alice", "carol"]);

    await expect(
      withAcceptedMessagingConflicts("bob", [aliceTelegram], () =>
        enforceMessagingChannelConflicts(deps as never),
      ),
    ).rejects.toBeInstanceOf(AbortError);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Sandbox 'carol' uses the same telegram credential"),
    );
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("Sandbox 'alice'"));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("rejects a shared Slack gateway after accepting the shared bot credential", async () => {
    const sharedBotPlan = (name: string) => ({
      ...slackPlan(name),
      credentialBindings: slackBindings("shared-bot", `${name}-app`, name),
    });
    const peer = { ...planEntry("alice", sharedBotPlan("alice")), gatewayName: "nemoclaw" };
    const { deps, error } = makeDeps({
      currentPlan: sharedBotPlan("bob"),
      registry: { listSandboxes: () => ({ sandboxes: [peer] }) },
    });
    const check = () => enforceMessagingChannelConflicts(deps);
    const accepted = findChannelConflictsFromPlan("bob", deps.currentPlan, deps.registry).filter(
      hasVerifiedCredentialMatch,
    );
    expect(accepted).toHaveLength(1);
    await expect(check()).rejects.toBeInstanceOf(AbortError);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Sandbox 'alice' uses the same slack credential"),
    );

    error.mockClear();
    await expect(withAcceptedMessagingConflicts("bob", accepted, check)).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Slack Socket Mode is already enabled for sandbox 'alice'"),
    );
  });
});
