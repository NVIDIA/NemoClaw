// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import { retirePendingRemovalMessagingPlanChannels } from "../../messaging/compiler/workflow-planner";
import { hydrateDerivedSandboxMessagingPlanFields } from "../../messaging/hydration";
import type {
  SandboxMessagingAgentRenderPlan,
  SandboxMessagingPlan,
} from "../../messaging/manifest";
import { compactSandboxMessagingPlanForPersistence } from "../../messaging/persistence";
import {
  enabledPlanChannelIds,
  filterEnabledPlanEntries,
} from "../../messaging/post-agent-install-selection";
import type { ManagedStartupProfile } from "../../onboard/managed-startup/profile";
import { getMessagingPlanFromEntry } from "../../state/registry-messaging";
import type { ObservedExportRegistry, VerifiedExportMessagingChannel } from "./export-evidence";

type HydrationEnvironment = Readonly<Record<string, string | undefined>>;

/**
 * The environment that reproduces the plan the sandbox was built with. OpenClaw's channel
 * settings name the managed proxy, which onboarding read from these variables and recorded in the
 * startup profile. The exporting shell's own variables must not change the result.
 */
export function messagingHydrationEnvironment(
  profile: Pick<ManagedStartupProfile, "proxy">,
): HydrationEnvironment {
  return {
    NEMOCLAW_PROXY_HOST: profile.proxy.managedHost,
    NEMOCLAW_PROXY_PORT: String(profile.proxy.managedPort),
  };
}

/** The fields of the compact plan that onboarding persists in the registry. */
const PERSISTED_PLAN_FIELDS = new Set([
  "schemaVersion",
  "sandboxName",
  "agent",
  "workflow",
  "channels",
  "disabledChannels",
  "credentialBindings",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the registry row records a messaging plan with at least one channel. */
export function hasMessagingChannels(entry: ObservedExportRegistry): boolean {
  const plan: unknown = (entry.messaging as { plan?: unknown } | undefined)?.plan;
  return isRecord(plan) && Array.isArray(plan.channels) && plan.channels.length > 0;
}

/** The plan the registry row holds, when its messaging state has only known fields. */
function observedPlan(entry: ObservedExportRegistry): unknown {
  const state: unknown = entry.messaging;
  if (!isRecord(state) || state.schemaVersion !== 1) return undefined;
  const known = Object.keys(state).every((key) => key === "schemaVersion" || key === "plan");
  return known ? state.plan : undefined;
}

function toJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Parse the observed plan and require that it carries nothing beyond its compact form. The
 * registry file holds the compact plan, and the registry loader parses it, so the row can hold
 * either shape. A retained derived field or an unknown field records an effect that the channels
 * do not account for. A queued channel change differs from the built plan, which the startup
 * profile check reports.
 */
function parseObservedPlan(
  entry: ObservedExportRegistry,
  environment: HydrationEnvironment,
): SandboxMessagingPlan | null {
  if (entry.agent !== "openclaw" && entry.agent !== "hermes") return null;
  const options = { agent: entry.agent, sandboxName: entry.name, environment };
  const read = (plan: unknown) =>
    getMessagingPlanFromEntry({ messaging: { schemaVersion: 1, plan } }, options);
  const plan = read(observedPlan(entry));
  if (!plan) return null;
  const compact = toJson(compactSandboxMessagingPlanForPersistence(plan));
  if (!isRecord(compact) || Object.keys(compact).some((key) => !PERSISTED_PLAN_FIELDS.has(key))) {
    return null;
  }
  const reloaded = read(compact);
  return isDeepStrictEqual(toJson(plan), toJson(reloaded)) ? plan : null;
}

/**
 * Read the persisted plan of a sandbox with channels and derive what its build derived. Returns
 * null when the plan has no channel, is malformed, belongs to another sandbox or agent, or
 * carries more than its channels explain.
 */
export function readMessagingPlan(
  entry: ObservedExportRegistry,
  environment: HydrationEnvironment = {},
): SandboxMessagingPlan | null {
  if (!hasMessagingChannels(entry)) return null;
  try {
    const plan = parseObservedPlan(entry, environment);
    return plan && hydrateDerivedSandboxMessagingPlanFields(plan, { environment });
  } catch {
    return null;
  }
}

/**
 * The persisted plan as the sandbox build recorded it. A rebuild stamps its own workflow on the
 * plan it bakes into the startup profile, while the registry keeps the workflow of the command
 * that queued the change. The workflow names a command, not a setting, so the build's is used.
 */
export function builtMessagingPlan(
  entry: ObservedExportRegistry,
  profile: Pick<ManagedStartupProfile, "messaging" | "proxy">,
): SandboxMessagingPlan | null {
  const plan = readMessagingPlan(entry, messagingHydrationEnvironment(profile));
  const built: unknown = profile.messaging.plan;
  const workflow = isRecord(built) ? built.workflow : undefined;
  return plan && typeof workflow === "string"
    ? { ...plan, workflow: workflow as SandboxMessagingPlan["workflow"] }
    : plan;
}

/**
 * The built plan as the registry records it once the build completes. A rebuild bakes a removed
 * channel as pending removal and then retires it from the registry. It also bakes a plan without
 * channels where onboarding bakes none.
 */
export function settledBuiltPlan(
  profile: Pick<ManagedStartupProfile, "messaging">,
): ManagedStartupProfile["messaging"]["plan"] {
  const built = profile.messaging.plan;
  if (!built || !Array.isArray(built.channels)) return built;
  const settled = retirePendingRemovalMessagingPlanChannels(
    built as unknown as SandboxMessagingPlan,
  );
  return settled.channels.length > 0 ? (toJson(settled) as typeof built) : null;
}

/** The channel IDs of the persisted plan, or none when the plan has no verifiable channel. */
export function messagingChannelIds(entry: ObservedExportRegistry): string[] {
  return (readMessagingPlan(entry)?.channels ?? []).map((channel) => channel.channelId);
}

/** The OpenShell providers that hold the credentials of the plan's running channels. */
export function messagingProviderNames(plan: SandboxMessagingPlan): string[] {
  return filterEnabledPlanEntries(plan, plan.credentialBindings).map(
    (binding) => binding.providerName,
  );
}

function renderedFragments(
  renders: readonly SandboxMessagingAgentRenderPlan[],
): VerifiedExportMessagingChannel["render"] {
  return renders.flatMap((render) =>
    render.kind === "json-fragment" ? [{ path: render.path, value: render.value }] : [],
  );
}

function renderedEnvLines(renders: readonly SandboxMessagingAgentRenderPlan[]): string[] {
  return renders.flatMap((render) => (render.kind === "env-lines" ? [...render.lines] : []));
}

/** Project each plan channel to export evidence, leaving out credential values and hashes. */
export function verifiedMessagingChannels(
  plan: SandboxMessagingPlan,
): VerifiedExportMessagingChannel[] {
  const enabled = enabledPlanChannelIds(plan);
  return plan.channels.map((channel) => {
    const own = <T extends { readonly channelId: string }>(entries: readonly T[]) =>
      entries.filter((entry) => entry.channelId === channel.channelId);
    const renders = own(plan.agentRender).filter((render) => render.agent === plan.agent);
    return {
      id: channel.channelId,
      active: enabled.has(channel.channelId),
      inputs: Object.fromEntries(
        channel.inputs.flatMap((input) =>
          input.kind === "config" && typeof input.value === "string"
            ? [[input.inputId, input.value]]
            : [],
        ),
      ),
      credentialEnvs: own(plan.credentialBindings)
        .filter((binding) => binding.credentialAvailable)
        .map((binding) => binding.providerEnvKey)
        .sort(),
      policyKeys: own(plan.networkPolicy.entries).flatMap((policy) => [...policy.policyKeys]),
      render: renderedFragments(renders),
      envLines: renderedEnvLines(renders),
    };
  });
}
