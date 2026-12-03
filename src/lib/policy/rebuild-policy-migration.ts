// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import YAML from "yaml";

import {
  isPolicyDocument,
  isPolicyObject,
  parseNetworkPolicies,
  type PolicyObject,
} from "./preset-parsing";

/** Two policy entries that route the same host and port with different TLS handling. */
export interface EndpointTlsConflict {
  readonly host: string;
  readonly port: string;
  readonly policyKeys: readonly string[];
}

/** Policy composition owned by `src/lib/policy`, passed in by the rebuild caller. */
export interface RebuildPolicyMigrationDeps {
  readonly listPresets: (options: { agent: string }) => ReadonlyArray<{ readonly name: string }>;
  readonly loadPresetForAgent: (name: string, options: { agent: string }) => string | null;
  readonly mergePresetNamesIntoPolicy: (
    currentPolicy: string,
    presetNames: string[],
    options: { agent: string; sandboxName: string },
  ) => { policy: string; appliedPresets: string[]; missingPresets: string[] };
  readonly parsePresetPolicyKeys: (presetContent: string | null | undefined) => string[];
  readonly resolveAgentBaselinePolicy: (agentName: string) => { readonly content: string } | null;
}

export interface RebuildPolicyMigration {
  readonly policy: string;
  readonly migrated: boolean;
  readonly refreshedPresets: readonly string[];
  readonly keptCustomPolicies: readonly string[];
}

/** Preset that must compose after the presets whose routes it narrows. */
const LAST_PRESET = "openclaw-pricing";

/**
 * Baseline entries that older releases shipped and NemoClaw later removed
 * because a built-in mechanism replaced them. They are not user additions, so a
 * rebuilt policy drops them, as a fresh onboarding would not create them.
 */
const RETIRED_BASELINE_POLICY_KEYS: Readonly<Record<string, readonly string[]>> = {
  // Replaced by the native sandbox gateway loopback (#11695).
  openclaw: ["openclaw_gateway_dialback"],
};

function endpointPorts(endpoint: PolicyObject): string[] {
  const ports = Array.isArray(endpoint.ports) ? endpoint.ports : [endpoint.port];
  return ports
    .filter((port) => typeof port === "number" || typeof port === "string")
    .map((port) => String(port));
}

/**
 * Find hosts that two policy entries route on the same port with different TLS
 * handling. Current OpenShell refuses such overlaps at sandbox create. Reviewed
 * presets keep shared hosts on automatic TLS, so a current policy has none;
 * policies captured from older releases can.
 */
export function findEndpointTlsConflicts(networkPolicies: PolicyObject): EndpointTlsConflict[] {
  const routes = new Map<string, Map<string, Set<string>>>();
  for (const [policyKey, entry] of Object.entries(networkPolicies)) {
    if (!isPolicyObject(entry) || !Array.isArray(entry.endpoints)) continue;
    for (const endpoint of entry.endpoints) {
      if (!isPolicyObject(endpoint) || typeof endpoint.host !== "string") continue;
      const tls = typeof endpoint.tls === "string" && endpoint.tls ? endpoint.tls : "auto";
      for (const port of endpointPorts(endpoint)) {
        const route = `${endpoint.host.toLowerCase()}:${port}`;
        const byTls = routes.get(route) ?? new Map<string, Set<string>>();
        const keys = byTls.get(tls) ?? new Set<string>();
        keys.add(policyKey);
        byTls.set(tls, keys);
        routes.set(route, byTls);
      }
    }
  }
  const conflicts: EndpointTlsConflict[] = [];
  for (const [route, byTls] of routes) {
    if (byTls.size < 2) continue;
    const separator = route.lastIndexOf(":");
    const policyKeys = new Set<string>();
    for (const keys of byTls.values()) for (const key of keys) policyKeys.add(key);
    conflicts.push({
      host: route.slice(0, separator),
      port: route.slice(separator + 1),
      policyKeys: [...policyKeys].sort(),
    });
  }
  return conflicts;
}

function describeConflicts(conflicts: readonly EndpointTlsConflict[]): string {
  return conflicts
    .map(({ host, port, policyKeys }) => `${host}:${port} (${policyKeys.join(", ")})`)
    .join("; ");
}

/**
 * Prepare a live policy captured before a rebuild for the current OpenShell.
 *
 * A policy without conflicting routes is returned unchanged. A policy with
 * conflicting routes was composed by an older release; its network rules are
 * rebuilt from the reviewed agent baseline plus the current content of every
 * preset that owns a conflicting route, which is how a fresh onboarding
 * composes them. Only conflicting entries are replaced; other entries and IP
 * pins stay as captured, and baseline entries NemoClaw has since retired are
 * dropped. If a conflict remains, this throws before the old sandbox is deleted
 * so the user can correct it.
 */
export function migrateConflictingRebuildPolicy(
  sandboxName: string,
  livePolicy: string,
  agentName: string | null | undefined,
  deps: RebuildPolicyMigrationDeps,
): RebuildPolicyMigration {
  const unchanged: RebuildPolicyMigration = {
    policy: livePolicy,
    migrated: false,
    refreshedPresets: [],
    keptCustomPolicies: [],
  };
  const liveNetworkPolicies = parseNetworkPolicies(livePolicy);
  if (!liveNetworkPolicies) return unchanged;
  const conflicts = findEndpointTlsConflicts(liveNetworkPolicies);
  if (conflicts.length === 0) return unchanged;

  const agent = agentName || "openclaw";
  const baseline = deps.resolveAgentBaselinePolicy(agent);
  const baselineNetworkPolicies = baseline ? parseNetworkPolicies(baseline.content) : null;
  if (!baselineNetworkPolicies) {
    throw new Error(
      `Cannot rebuild sandbox '${sandboxName}': its network policy has conflicting routes (${describeConflicts(conflicts)}) and the reviewed '${agent}' baseline policy is unavailable to rebuild it. No sandbox resources were removed.`,
    );
  }

  const liveKeys = new Set(Object.keys(liveNetworkPolicies));
  const conflictKeys = new Set(conflicts.flatMap((conflict) => conflict.policyKeys));
  const retiredKeys = new Set(RETIRED_BASELINE_POLICY_KEYS[agent] ?? []);
  const baselineKeys = new Set(Object.keys(baselineNetworkPolicies));
  const presetKeys = new Set<string>();
  const refreshedPresets = new Map<string, string[]>();
  for (const preset of deps.listPresets({ agent })) {
    const keys = deps.parsePresetPolicyKeys(deps.loadPresetForAgent(preset.name, { agent }));
    if (keys.length === 0 || !keys.every((key) => liveKeys.has(key))) continue;
    for (const key of keys) presetKeys.add(key);
    if (keys.some((key) => conflictKeys.has(key))) refreshedPresets.set(preset.name, keys);
  }
  const refreshedKeys = new Set([...refreshedPresets.values()].flat());
  const presetNames = [...refreshedPresets.keys()].sort(
    (a, b) => Number(a === LAST_PRESET) - Number(b === LAST_PRESET),
  );

  const liveDocument = YAML.parse(livePolicy);
  if (!isPolicyDocument(liveDocument)) return unchanged;
  // Replace only what takes part in a conflict: the presets that own a
  // conflicting route and the conflicting baseline entries. Everything else,
  // including preset-materialized pins and custom entries, stays as captured.
  const startingNetworkPolicies: PolicyObject = {};
  for (const [key, entry] of Object.entries(liveNetworkPolicies)) {
    if (retiredKeys.has(key) || refreshedKeys.has(key)) continue;
    startingNetworkPolicies[key] =
      baselineKeys.has(key) && conflictKeys.has(key) ? baselineNetworkPolicies[key] : entry;
  }
  const merged = deps.mergePresetNamesIntoPolicy(
    YAML.stringify({ ...liveDocument, network_policies: startingNetworkPolicies }),
    presetNames,
    { agent, sandboxName },
  );
  if (merged.missingPresets.length > 0) {
    throw new Error(
      `Cannot rebuild sandbox '${sandboxName}': its network policy presets ${merged.missingPresets.join(", ")} could not be loaded. No sandbox resources were removed.`,
    );
  }

  const mergedDocument = YAML.parse(merged.policy);
  const mergedNetworkPolicies =
    isPolicyDocument(mergedDocument) && isPolicyObject(mergedDocument.network_policies)
      ? mergedDocument.network_policies
      : null;
  if (!isPolicyDocument(mergedDocument) || !mergedNetworkPolicies) {
    throw new Error(
      `Cannot rebuild sandbox '${sandboxName}': the rebuilt network policy is invalid. No sandbox resources were removed.`,
    );
  }
  preserveEndpointPins(liveNetworkPolicies, mergedNetworkPolicies, refreshedKeys);
  const remaining = findEndpointTlsConflicts(mergedNetworkPolicies);
  if (remaining.length > 0) {
    throw new Error(
      `Cannot rebuild sandbox '${sandboxName}': these network policy routes use different TLS settings for the same host and current OpenShell refuses them: ${describeConflicts(remaining)}. Change or remove the custom policy entries listed, then retry. No sandbox resources were removed.`,
    );
  }
  mergedDocument.network_policies = mergedNetworkPolicies;
  return {
    policy: YAML.stringify(mergedDocument),
    migrated: true,
    refreshedPresets: merged.appliedPresets,
    keptCustomPolicies: Object.keys(liveNetworkPolicies).filter(
      (key) => !baselineKeys.has(key) && !presetKeys.has(key) && !retiredKeys.has(key),
    ),
  };
}

/**
 * Keep the IP pins a refreshed preset entry carried, such as the OpenRouter
 * pins materialized onto `openclaw-pricing`, so a refresh never widens egress.
 */
function preserveEndpointPins(
  live: PolicyObject,
  merged: PolicyObject,
  refreshedKeys: ReadonlySet<string>,
): void {
  for (const key of refreshedKeys) {
    const before = live[key];
    const after = merged[key];
    if (!isPolicyObject(before) || !isPolicyObject(after)) continue;
    if (!Array.isArray(before.endpoints) || !Array.isArray(after.endpoints)) continue;
    for (const endpoint of after.endpoints) {
      if (!isPolicyObject(endpoint) || endpoint.allowed_ips !== undefined) continue;
      const pinned = before.endpoints.find(
        (candidate) =>
          isPolicyObject(candidate) &&
          candidate.host === endpoint.host &&
          candidate.port === endpoint.port &&
          Array.isArray(candidate.allowed_ips),
      );
      if (isPolicyObject(pinned)) endpoint.allowed_ips = pinned.allowed_ips;
    }
  }
}
