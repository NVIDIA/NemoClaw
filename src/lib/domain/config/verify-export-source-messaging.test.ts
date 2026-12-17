// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { MessagingSetupApplier } from "../../messaging/applier/setup-applier";
import { markPlanChannelPendingRemoval } from "../../messaging/compiler/workflow-planner";
import { compactSandboxMessagingPlanForPersistence } from "../../messaging/persistence";
import type { SandboxMessagingState } from "../../state/registry-messaging";
import { hermesSnapshot, snapshot, verify } from "./export-source-test-fixture";
import {
  CREDENTIAL_HASH,
  hydrated,
  loadedMessagingState,
  messagingSnapshot,
  persistedMessagingPlan,
} from "./export-messaging-test-fixture";

const CHANNELS_WITH_TEAMS = [{ id: "telegram" }, { id: "teams" }] as const;

function observedMessaging(agent: "openclaw" | "hermes", messaging: unknown) {
  const observed = agent === "hermes" ? hermesSnapshot() : snapshot();
  return {
    ...observed,
    registry: { ...observed.registry, messaging: messaging as SandboxMessagingState },
  };
}

describe.each(["openclaw", "hermes"] as const)("%s messaging export", (agent) => {
  const empty = MessagingSetupApplier.emptyPlan("alpha", agent);
  it.each([
    { label: "an empty full plan", plan: empty },
    { label: "an empty compact plan", plan: compactSandboxMessagingPlanForPersistence(empty) },
    {
      label: "an empty runtime setup",
      plan: { ...empty, runtimeSetup: { nodePreloads: [], envAliases: [], secretScans: [] } },
    },
    { label: "all channels removed", plan: { ...empty, workflow: "remove-channel" } },
    ...(["add-channel", "start-channel", "stop-channel", "rebuild"] as const).map((workflow) => ({
      label: `an empty ${workflow} plan`,
      plan: { ...empty, workflow },
    })),
  ])("exports a sandbox with $label", async ({ plan }) => {
    const observed = observedMessaging(agent, { schemaVersion: 1, plan });
    const result = await exportSnapshots([observed]);
    const withoutMessaging = await exportSnapshots([observedMessaging(agent, undefined)]);

    expect(verify(observed).kind).toBe("verified");
    expect(result.outcome).toMatchObject({ ok: true, completion: { kind: "stdout" } });
    expect(result.writeStdout.mock.calls).toEqual(withoutMessaging.writeStdout.mock.calls);
    expect(result.publish).not.toHaveBeenCalled();
  });

  it.each([
    { label: "missing plan", change: { plan: undefined } },
    { label: "unknown state schema", change: { schemaVersion: 2 } },
    { label: "unknown plan schema", planChange: { schemaVersion: 2 } },
    { label: "unsupported workflow", planChange: { workflow: "unknown" } },
    { label: "empty workflow", planChange: { workflow: "" } },
    { label: "missing workflow", planChange: { workflow: undefined } },
    { label: "malformed workflow", planChange: { workflow: 1 } },
    { label: "foreign sandbox", planChange: { sandboxName: "foreign" } },
    { label: "foreign agent", planChange: { agent: "foreign" } },
    { label: "missing channels", planChange: { channels: undefined } },
    { label: "malformed channels", planChange: { channels: {} } },
    {
      label: "retained credential binding",
      planChange: { credentialBindings: [{ channelId: "telegram", credentialAvailable: false }] },
    },
    {
      label: "retained policy preset",
      planChange: { networkPolicy: { presets: ["telegram"], entries: [] } },
    },
    {
      label: "retained policy entry",
      planChange: { networkPolicy: { presets: [], entries: [{ channelId: "telegram" }] } },
    },
    {
      label: "malformed policy presets",
      planChange: { networkPolicy: { presets: {}, entries: [] } },
    },
    {
      label: "retained agent render",
      planChange: { agentRender: [{ channelId: "telegram", agent }] },
    },
    { label: "retained build step", planChange: { buildSteps: [{ channelId: "telegram" }] } },
    { label: "retained state update", planChange: { stateUpdates: [{ channelId: "telegram" }] } },
    { label: "retained health check", planChange: { healthChecks: [{ channelId: "telegram" }] } },
    {
      label: "retained runtime setup",
      planChange: {
        runtimeSetup: {
          nodePreloads: [{ channelId: "telegram" }],
          envAliases: [],
          secretScans: [],
        },
      },
    },
    { label: "unknown plan field", planChange: { unknown: true } },
    { label: "unknown state field", change: { unknown: true } },
  ])("rejects a $label without publishing", async ({ change, planChange }) => {
    const observed = observedMessaging(agent, {
      schemaVersion: 1,
      plan: { ...MessagingSetupApplier.emptyPlan("alpha", agent), ...planChange },
      ...change,
    });
    const result = await exportSnapshots([observed]);

    expect(verify(observed)).toMatchObject({
      kind: "rejected",
      findings: expect.arrayContaining([
        expect.objectContaining({
          category: "unsupported",
          field: "source.messaging",
        }),
      ]),
    });
    expect(result.outcome).toMatchObject({
      ok: false,
      failure: {
        kind: "observation",
        findings: expect.arrayContaining([
          expect.objectContaining({
            category: "unsupported",
            field: "source.messaging",
          }),
        ]),
      },
    });
    expect(result.writeStdout).not.toHaveBeenCalled();
    expect(result.publish).not.toHaveBeenCalled();
  });
});

describe.each(["openclaw", "hermes"] as const)("%s configured messaging export", (agent) => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    {
      label: "configured channel",
      planChange: { channels: [{ channelId: "telegram", configured: true }] },
    },
    {
      label: "disabled channel",
      planChange: {
        channels: [{ channelId: "telegram", configured: true, disabled: true, active: false }],
        disabledChannels: ["telegram"],
      },
    },
    {
      label: "channel pending removal",
      planChange: {
        channels: [{ channelId: "telegram", configured: false, pendingRemoval: true }],
      },
    },
  ])("rejects a $label that the sandbox was not built with", async ({ planChange }) => {
    const observed = observedMessaging(agent, {
      schemaVersion: 1,
      plan: { ...MessagingSetupApplier.emptyPlan("alpha", agent), ...planChange },
    });
    const result = await exportSnapshots([observed]);

    expect(verify(observed)).toMatchObject({
      kind: "rejected",
      findings: [expect.objectContaining({ category: "drifted", field: "source.messaging" })],
    });
    expect(result.outcome).toMatchObject({ ok: false, failure: { kind: "observation" } });
    expect(result.writeStdout).not.toHaveBeenCalled();
    expect(result.publish).not.toHaveBeenCalled();
  });

  it.each([
    { label: "a running channel", channels: [{ id: "telegram" }], active: true },
    { label: "a stopped channel", channels: [{ id: "telegram", stopped: true }], active: false },
  ] as const)("verifies $label after a rebuild stamped its workflow on the built plan", (row) => {
    const built = { ...persistedMessagingPlan(agent, row.channels), workflow: "rebuild" as const };
    const observed = messagingSnapshot(agent, row.channels, { builtPlan: built });

    expect(observed.registry.messaging?.plan.workflow).toBe("onboard");
    expect(verify(observed)).toMatchObject({
      kind: "verified",
      source: { messaging: { channels: [{ id: "telegram", active: row.active }] } },
    });
  });

  it("verifies the plan as the registry file holds it", () => {
    const observed = messagingSnapshot(agent, [{ id: "telegram" }], { persistedForm: true });

    expect(verify(observed).kind).toBe("verified");
  });

  it("verifies a Telegram channel and records its settings without credential material", () => {
    const result = verify(messagingSnapshot(agent, [{ id: "telegram" }]));

    expect(result).toMatchObject({
      kind: "verified",
      source: {
        messaging: {
          channels: [
            {
              id: "telegram",
              active: true,
              credentialEnvs: ["TELEGRAM_BOT_TOKEN"],
              inputs: {
                allowedIds: "123456789,987654321",
                groupPolicy: "open",
                requireMention: "1",
              },
            },
          ],
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain(CREDENTIAL_HASH);
  });

  it.each([
    { label: "a missing channel provider", providerNames: [] },
    {
      label: "an unexpected provider",
      providerNames: ["alpha-telegram-bridge", "alpha-unexpected"],
    },
    {
      label: "a duplicated channel provider",
      providerNames: ["alpha-telegram-bridge", "alpha-telegram-bridge"],
    },
  ])("rejects $label", ({ providerNames }) => {
    const observed = messagingSnapshot(agent, [{ id: "telegram" }]);

    expect(verify({ ...observed, sandbox: { ...observed.sandbox, providerNames } })).toMatchObject({
      kind: "rejected",
      findings: [expect.objectContaining({ field: "source.sandbox.providers" })],
    });
  });

  it("accepts channel providers in any order", () => {
    const observed = messagingSnapshot(agent, [{ id: "telegram" }, { id: "slack" }]);
    const providerNames = [...observed.sandbox.providerNames].reverse();

    expect(verify({ ...observed, sandbox: { ...observed.sandbox, providerNames } }).kind).toBe(
      "verified",
    );
  });

  it("does not let the exporting shell's variables change the verdict", () => {
    const observed = messagingSnapshot(agent, CHANNELS_WITH_TEAMS);
    vi.stubEnv("NEMOCLAW_PROXY_HOST", "192.0.2.10");
    vi.stubEnv("NEMOCLAW_PROXY_PORT", "9999");
    vi.stubEnv("TELEGRAM_ALLOWED_IDS", "1");
    vi.stubEnv("MSTEAMS_PORT", "4000");
    const messaging = loadedMessagingState(persistedMessagingPlan(agent, CHANNELS_WITH_TEAMS));

    expect(verify({ ...observed, registry: { ...observed.registry, messaging } }).kind).toBe(
      "verified",
    );
  });

  it("verifies a sandbox onboarded behind a custom managed proxy", () => {
    vi.stubEnv("NEMOCLAW_PROXY_HOST", "10.99.0.1");
    const observed = messagingSnapshot(agent, [{ id: "telegram" }], {
      profileEnvironment: { NEMOCLAW_PROXY_HOST: "10.99.0.1" },
    });
    vi.unstubAllEnvs();

    expect(verify(observed)).toMatchObject({
      kind: "verified",
      source: { proxy: { host: "10.99.0.1" } },
    });
  });

  it.each([
    { label: "a channel added", channels: [{ id: "telegram" }], built: [] },
    {
      label: "a channel stopped",
      channels: [{ id: "telegram", stopped: true }],
      built: [{ id: "telegram" }],
    },
  ] as const)("asks for a rebuild when the registry has $label since the build", (row) => {
    const observed = messagingSnapshot(agent, row.channels, {
      builtPlan: persistedMessagingPlan(agent, row.built),
    });

    expect(verify(observed)).toMatchObject({
      kind: "rejected",
      findings: [
        {
          category: "drifted",
          field: "source.messaging",
          diagnostic: expect.stringContaining("Rebuild the sandbox"),
        },
      ],
    });
  });

  it.each([
    { label: "its only channel", built: [{ id: "telegram" }], removed: "telegram", left: [] },
    {
      label: "one of its two channels",
      built: CHANNELS_WITH_TEAMS,
      removed: "teams",
      left: [{ id: "telegram" }],
    },
  ] as const)("verifies a sandbox rebuilt after the removal of $label", (row) => {
    // A rebuild bakes the removed channel as pending removal, then retires it from the registry.
    const baked = markPlanChannelPendingRemoval(
      hydrated(persistedMessagingPlan(agent, row.built)),
      row.removed,
    );
    const observed = messagingSnapshot(agent, row.left, {
      builtPlan: { ...baked, workflow: "rebuild" },
    });
    const result = verify(observed);

    expect(result.kind).toBe("verified");
    expect(JSON.stringify(result)).not.toContain(`"id":"${row.removed}"`);
    expect(JSON.stringify(result).includes('"id":"telegram"')).toBe(row.left.length > 0);
  });

  it("verifies a sandbox rebuilt with a plan that has no channel", () => {
    const observed = messagingSnapshot(agent, [], {
      builtPlan: { ...persistedMessagingPlan(agent, []), workflow: "rebuild" },
    });

    expect(verify(observed).kind).toBe("verified");
  });

  it.each([
    {
      label: "a retained derived field",
      planChange: { stateUpdates: [{ channelId: "telegram" }] },
    },
    { label: "an unknown plan field", planChange: { unknown: true } },
    { label: "a foreign sandbox", planChange: { sandboxName: "foreign" } },
  ])("rejects a configured plan with $label", ({ planChange }) => {
    const observed = messagingSnapshot(agent, [{ id: "telegram" }]);
    const plan = { ...observed.registry.messaging!.plan, ...planChange };
    const changed = {
      ...observed,
      registry: { ...observed.registry, messaging: { schemaVersion: 1, plan } },
    } as typeof observed;

    expect(verify(changed)).toMatchObject({
      kind: "rejected",
      findings: expect.arrayContaining([
        expect.objectContaining({ category: "unsupported", field: "source.messaging" }),
      ]),
    });
  });
});
