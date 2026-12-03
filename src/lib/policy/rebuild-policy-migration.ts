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
 * preset it carried, which is how a fresh onboarding composes them. Baseline
 * entries NemoClaw has since retired are dropped. Policy entries that belong to
 * no preset and are not part of the baseline are kept.
 * If such an entry would still conflict, this throws before the old sandbox is
 * deleted so the user can correct it.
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
  const retiredKeys = new Set(RETIRED_BASELINE_POLICY_KEYS[agent] ?? []);
  const ownedKeys = new Set([...Object.keys(baselineNetworkPolicies), ...retiredKeys]);
  const presetNames: string[] = [];
  for (const preset of deps.listPresets({ agent })) {
    const keys = deps.parsePresetPolicyKeys(deps.loadPresetForAgent(preset.name, { agent }));
    if (keys.length === 0 || !keys.every((key) => liveKeys.has(key))) continue;
    presetNames.push(preset.name);
    for (const key of keys) ownedKeys.add(key);
  }
  presetNames.sort((a, b) => Number(a === LAST_PRESET) - Number(b === LAST_PRESET));

  const liveDocument = YAML.parse(livePolicy);
  if (!isPolicyDocument(liveDocument)) return unchanged;
  const baselineDocument = { ...liveDocument, network_policies: baselineNetworkPolicies };
  const merged = deps.mergePresetNamesIntoPolicy(YAML.stringify(baselineDocument), presetNames, {
    agent,
    sandboxName,
  });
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
  const keptCustomPolicies = Object.keys(liveNetworkPolicies).filter((key) => !ownedKeys.has(key));
  for (const key of keptCustomPolicies) {
    mergedNetworkPolicies[key] = liveNetworkPolicies[key];
  }
  const custom = new Set(keptCustomPolicies);
  const remaining = findEndpointTlsConflicts(mergedNetworkPolicies).filter((conflict) =>
    conflict.policyKeys.some((key) => custom.has(key)),
  );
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
    keptCustomPolicies,
  };
}
