// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";

import YAML from "yaml";
import { describe, expect, it } from "vitest";

import {
  findEndpointTlsConflicts,
  loadPresetForAgent,
  mergePresetNamesIntoPolicy,
  migrateConflictingRebuildPolicy,
  parsePresetPolicyKeys,
  resolveAgentBaselinePolicy,
} from ".";
import { parseNetworkPolicies, type PolicyObject } from "./preset-parsing";

const presetEntries = (name: string): PolicyObject =>
  parseNetworkPolicies(loadPresetForAgent(name, { agent: "openclaw" }))!;

const networkPoliciesOf = (policy: string): PolicyObject => parseNetworkPolicies(policy)!;

const baselineDocument = (): Record<string, unknown> =>
  YAML.parse(resolveAgentBaselinePolicy("openclaw")!.content) as Record<string, unknown>;

/** A brew entry as older releases shipped it: GitHub routes with TLS skipped. */
function legacyBrewEntry(): PolicyObject {
  const brew = structuredClone(presetEntries("brew")) as {
    brew: { endpoints: Array<Record<string, unknown>> };
  };
  brew.brew.endpoints = brew.brew.endpoints.map((endpoint) =>
    ["raw.githubusercontent.com", "github.com"].includes(String(endpoint.host))
      ? { ...endpoint, tls: "skip" }
      : endpoint,
  );
  return brew as unknown as PolicyObject;
}

/**
 * The live policy an older release left: the baseline with the brew and
 * pricing presets appended directly, where brew still skips TLS on GitHub.
 */
function legacyLivePolicy(extra: PolicyObject = {}): string {
  const document = baselineDocument();
  document.network_policies = {
    ...(document.network_policies as PolicyObject),
    ...legacyBrewEntry(),
    ...presetEntries("openclaw-pricing"),
    ...extra,
  };
  return YAML.stringify(document);
}

describe("findEndpointTlsConflicts", () => {
  it("reports a host routed by two entries with different TLS handling", () => {
    const conflicts = findEndpointTlsConflicts({
      a: { endpoints: [{ host: "Example.com", port: 443, tls: "skip" }] },
      b: { endpoints: [{ host: "example.com", port: 443 }] },
      c: { endpoints: [{ host: "example.com", port: 80, tls: "skip" }] },
    });
    expect(conflicts).toEqual([{ host: "example.com", port: "443", policyKeys: ["a", "b"] }]);
  });

  it("treats a missing TLS setting as automatic", () => {
    expect(
      findEndpointTlsConflicts({
        a: { endpoints: [{ host: "example.com", port: 443, tls: "auto" }] },
        b: { endpoints: [{ host: "example.com", port: 443 }] },
      }),
    ).toEqual([]);
  });
});

describe("migrateConflictingRebuildPolicy", () => {
  it("returns a policy composed by the current presets unchanged", () => {
    const current = mergePresetNamesIntoPolicy(
      YAML.stringify(baselineDocument()),
      ["npm", "brew"],
      {
        agent: "openclaw",
      },
    ).policy;
    expect(findEndpointTlsConflicts(networkPoliciesOf(current))).toEqual([]);
    const result = migrateConflictingRebuildPolicy("alpha", current, "openclaw");
    expect(result.migrated).toBe(false);
    expect(result.policy).toBe(current);
  });

  it("rebuilds an older release's conflicting policy from the current presets (#14323)", () => {
    const live = legacyLivePolicy();
    expect(findEndpointTlsConflicts(networkPoliciesOf(live)).length).toBeGreaterThan(0);

    const result = migrateConflictingRebuildPolicy("upg-old", live, "openclaw");

    expect(result.migrated).toBe(true);
    expect(result.refreshedPresets).toEqual(["brew", "openclaw-pricing"]);
    expect(result.keptCustomPolicies).toEqual([]);
    const rebuilt = networkPoliciesOf(result.policy);
    expect(findEndpointTlsConflicts(rebuilt)).toEqual([]);
    expect(Object.keys(rebuilt)).toEqual(
      expect.arrayContaining([
        ...parsePresetPolicyKeys(loadPresetForAgent("brew", { agent: "openclaw" })),
        ...parsePresetPolicyKeys(loadPresetForAgent("openclaw-pricing", { agent: "openclaw" })),
      ]),
    );
  });

  it("keeps the non-network parts of the captured policy", () => {
    const live = YAML.parse(legacyLivePolicy()) as Record<string, unknown>;
    live.filesystem_policy = { read_only: ["/marker-for-test"] };
    const result = migrateConflictingRebuildPolicy("upg-old", YAML.stringify(live), "openclaw");
    expect(result.migrated).toBe(true);
    expect((YAML.parse(result.policy) as Record<string, unknown>).filesystem_policy).toEqual({
      read_only: ["/marker-for-test"],
    });
  });

  it("keeps a custom entry that does not conflict", () => {
    const corp = { corp: { name: "corp", endpoints: [{ host: "corp.example.com", port: 443 }] } };
    const result = migrateConflictingRebuildPolicy("upg-old", legacyLivePolicy(corp), "openclaw");
    expect(result.migrated).toBe(true);
    expect(result.keptCustomPolicies).toEqual(["corp"]);
    expect(networkPoliciesOf(result.policy).corp).toEqual(corp.corp);
  });

  it("drops a baseline entry that NemoClaw retired, as a fresh onboarding would (#11695)", () => {
    const dialback = {
      openclaw_gateway_dialback: {
        name: "openclaw_gateway_dialback",
        endpoints: [18789, 18790].map((port) => ({
          host: "10.200.0.2",
          port,
          access: "full",
          tls: "skip",
          allowed_ips: ["10.200.0.2"],
        })),
        binaries: [
          { path: "/usr/local/bin/openclaw" },
          { path: "/usr/local/bin/node" },
          { path: "/usr/bin/node" },
        ],
      },
    };
    const result = migrateConflictingRebuildPolicy(
      "upg-old",
      legacyLivePolicy(dialback),
      "openclaw",
    );
    expect(result.migrated).toBe(true);
    expect(result.keptCustomPolicies).toEqual([]);
    expect(networkPoliciesOf(result.policy)).not.toHaveProperty("openclaw_gateway_dialback");
  });

  it("refuses before deletion when a custom entry still conflicts", () => {
    const mirror = {
      mirror: {
        name: "mirror",
        endpoints: [{ host: "raw.githubusercontent.com", port: 443, tls: "terminate" }],
      },
    };
    expect(() =>
      migrateConflictingRebuildPolicy("upg-old", legacyLivePolicy(mirror), "openclaw"),
    ).toThrow(/raw\.githubusercontent\.com:443 \(.*mirror.*\).*No sandbox resources were removed/u);
  });

  it("keeps the OpenRouter pins on a refreshed openclaw-pricing entry", () => {
    const pricing = structuredClone(presetEntries("openclaw-pricing")) as {
      "openclaw-pricing": { endpoints: Array<Record<string, unknown>> };
    };
    pricing["openclaw-pricing"].endpoints = pricing["openclaw-pricing"].endpoints.map((endpoint) =>
      endpoint.host === "openrouter.ai" ? { ...endpoint, allowed_ips: ["203.0.113.7"] } : endpoint,
    );
    const live = legacyLivePolicy(pricing as unknown as PolicyObject);

    const result = migrateConflictingRebuildPolicy("upg-old", live, "openclaw");

    expect(result.refreshedPresets).toContain("openclaw-pricing");
    const endpoints = (
      networkPoliciesOf(result.policy)["openclaw-pricing"] as {
        endpoints: Array<Record<string, unknown>>;
      }
    ).endpoints;
    expect(endpoints.find((endpoint) => endpoint.host === "openrouter.ai")?.allowed_ips).toEqual([
      "203.0.113.7",
    ]);
  });

  it("leaves presets without a conflicting route exactly as captured", () => {
    const pypi = structuredClone(presetEntries("pypi"));
    const firstKey = Object.keys(pypi)[0];
    (pypi[firstKey] as Record<string, unknown>).name = "pypi-as-captured";

    const result = migrateConflictingRebuildPolicy("upg-old", legacyLivePolicy(pypi), "openclaw");

    expect(result.refreshedPresets).not.toContain("pypi");
    expect(networkPoliciesOf(result.policy)[firstKey]).toEqual(pypi[firstKey]);
  });

  it("refreshes a conflicting messaging preset that needs the sandbox name", () => {
    const telegram = structuredClone(
      parseNetworkPolicies(
        loadPresetForAgent("telegram", { agent: "openclaw", sandboxName: "upg-old" }),
      )!,
    ) as { telegram_bot: { endpoints: Array<Record<string, unknown>> } };
    telegram.telegram_bot.endpoints = telegram.telegram_bot.endpoints.map((endpoint) => ({
      ...endpoint,
      tls: "skip",
    }));
    const live = legacyLivePolicy({
      ...(telegram as unknown as PolicyObject),
      tg_mirror: { endpoints: [{ host: "api.telegram.org", port: 443 }] },
    });

    const result = migrateConflictingRebuildPolicy("upg-old", live, "openclaw");

    expect(result.refreshedPresets).toContain("telegram");
    expect(result.keptCustomPolicies).toEqual(["tg_mirror"]);
    const endpoint = (
      networkPoliciesOf(result.policy).telegram_bot as { endpoints: Array<Record<string, unknown>> }
    ).endpoints[0];
    expect(endpoint.tls).toBeUndefined();
    expect(endpoint.credential_binding).toEqual({ provider: "upg-old-telegram-bridge" });
  });

  it("keeps an operator-narrowed preset entry and stops before deletion", () => {
    const brew = legacyBrewEntry() as { brew: { endpoints: Array<Record<string, unknown>> } };
    brew.brew.endpoints = brew.brew.endpoints.map((endpoint) =>
      endpoint.host === "raw.githubusercontent.com"
        ? { ...endpoint, access: "read-only" }
        : endpoint,
    );
    const document = YAML.parse(legacyLivePolicy()) as { network_policies: PolicyObject };
    document.network_policies.brew = brew.brew as unknown as PolicyObject;

    expect(() =>
      migrateConflictingRebuildPolicy("upg-old", YAML.stringify(document), "openclaw"),
    ).toThrow(/raw\.githubusercontent\.com:443 \(.*brew.*\).*did not replace them/u);
  });

  it("keeps the IP pins on a captured npm overlay it resets", () => {
    const composed = YAML.parse(
      mergePresetNamesIntoPolicy(YAML.stringify(baselineDocument()), ["npm"], { agent: "openclaw" })
        .policy,
    ) as { network_policies: Record<string, { endpoints: Array<Record<string, unknown>> }> };
    composed.network_policies.npm_registry.endpoints =
      composed.network_policies.npm_registry.endpoints.map((endpoint) => ({
        ...endpoint,
        allowed_ips: ["198.51.100.4"],
      }));
    composed.network_policies.npm_yarn.endpoints = composed.network_policies.npm_yarn.endpoints.map(
      ({ tls: _tls, ...endpoint }) => endpoint,
    );

    const result = migrateConflictingRebuildPolicy("upg-old", YAML.stringify(composed), "openclaw");

    const rebuilt = networkPoliciesOf(result.policy);
    expect(findEndpointTlsConflicts(rebuilt)).toEqual([]);
    const endpoints = (rebuilt.npm_registry as { endpoints: Array<Record<string, unknown>> })
      .endpoints;
    expect(
      endpoints.every((endpoint) => isDeepStrictEqual(endpoint.allowed_ips, ["198.51.100.4"])),
    ).toBe(true);
  });

  it("keeps an entry with a retired key unless it matches the shipped content", () => {
    const managed = {
      openclaw_gateway_dialback: {
        name: "openclaw_gateway_dialback",
        endpoints: [
          { host: "10.200.0.2", port: 18789, access: "full", allowed_ips: ["10.200.0.2"] },
        ],
      },
    };

    const result = migrateConflictingRebuildPolicy(
      "upg-old",
      legacyLivePolicy(managed),
      "openclaw",
    );

    expect(result.keptCustomPolicies).toContain("openclaw_gateway_dialback");
    expect(networkPoliciesOf(result.policy).openclaw_gateway_dialback).toEqual(
      managed.openclaw_gateway_dialback,
    );
  });

  it("detects a conflict between host spellings that differ by a trailing dot", () => {
    expect(
      findEndpointTlsConflicts({
        a: { endpoints: [{ host: "example.com.", port: 443, tls: "skip" }] },
        b: { endpoints: [{ host: "Example.com", port: 443 }] },
      }),
    ).toEqual([{ host: "example.com", port: "443", policyKeys: ["a", "b"] }]);
  });

  it("refreshes npm when the captured baseline carries the npm compatibility overlay", () => {
    const composed = YAML.parse(
      mergePresetNamesIntoPolicy(YAML.stringify(baselineDocument()), ["npm"], { agent: "openclaw" })
        .policy,
    ) as { network_policies: Record<string, { endpoints: Array<Record<string, unknown>> }> };
    const overlay = structuredClone(composed.network_policies.npm_registry);
    composed.network_policies.npm_yarn.endpoints = composed.network_policies.npm_yarn.endpoints.map(
      ({ tls: _tls, ...endpoint }) => endpoint,
    );
    const live = YAML.stringify(composed);
    expect(findEndpointTlsConflicts(networkPoliciesOf(live)).length).toBeGreaterThan(0);

    const result = migrateConflictingRebuildPolicy("upg-old", live, "openclaw");

    expect(result.refreshedPresets).toContain("npm");
    const rebuilt = networkPoliciesOf(result.policy);
    expect(findEndpointTlsConflicts(rebuilt)).toEqual([]);
    expect(rebuilt.npm_registry).toEqual(overlay);
  });

  /**
   * A Personal sandbox's live policy as current releases leave it (web routes
   * already folded into Personal), plus a legacy local_inference conflict on a
   * non-web port that triggers migration.
   */
  const personalPolicyWith = (extra: PolicyObject): string => {
    const document = YAML.parse(
      mergePresetNamesIntoPolicy(YAML.stringify(baselineDocument()), ["personal-open-internet"], {
        agent: "openclaw",
      }).policy,
    ) as { network_policies: PolicyObject };
    const local = structuredClone(presetEntries("local-inference")) as {
      local_inference: { endpoints: Array<Record<string, unknown>> };
    };
    local.local_inference.endpoints = local.local_inference.endpoints.map((endpoint) => ({
      ...endpoint,
      tls: "skip",
    }));
    document.network_policies = {
      ...document.network_policies,
      ...(local as unknown as PolicyObject),
      probe: { name: "probe", endpoints: [{ host: "host.openshell.internal", port: 8081 }] },
      ...extra,
    };
    return YAML.stringify(document);
  };

  it("stops before deletion when a kept web entry would conflict with the Personal preset", () => {
    const live = personalPolicyWith({
      corp: { name: "corp", endpoints: [{ host: "corp.example.com", port: 443 }] },
    });

    expect(() => migrateConflictingRebuildPolicy("upg-old", live, "openclaw")).toThrow(
      /beside the Personal preset's open web route, which current OpenShell refuses: corp\. .*No sandbox resources were removed/u,
    );
  });

  it("keeps a non-web entry when the Personal preset is present", () => {
    const ssh = { name: "corp_ssh", endpoints: [{ host: "git.example.com", port: 22 }] };
    const live = personalPolicyWith({ corp_ssh: ssh });

    const result = migrateConflictingRebuildPolicy("upg-old", live, "openclaw");

    expect(result.refreshedPresets).toContain("local-inference");
    expect(networkPoliciesOf(result.policy).corp_ssh).toEqual(ssh);
  });

  it("stops before deletion when npm refreshes beside an edited npm registry entry", () => {
    const document = YAML.parse(legacyLivePolicy()) as {
      network_policies: Record<string, { endpoints: Array<Record<string, unknown>> }>;
    };
    document.network_policies = {
      ...document.network_policies,
      ...(presetEntries("npm") as unknown as Record<
        string,
        { endpoints: Array<Record<string, unknown>> }
      >),
    };
    document.network_policies.npm_registry.endpoints = [
      ...document.network_policies.npm_registry.endpoints,
      { host: "npm.corp.example.com", port: 443 },
    ];

    expect(() =>
      migrateConflictingRebuildPolicy("upg-old", YAML.stringify(document), "openclaw"),
    ).toThrow(/No sandbox resources were removed/u);
  });

  it("keeps a captured pin that is narrower than the current preset's", () => {
    const local = structuredClone(presetEntries("local-inference")) as {
      local_inference: { endpoints: Array<Record<string, unknown>> };
    };
    local.local_inference.endpoints = local.local_inference.endpoints.map((endpoint) => ({
      ...endpoint,
      tls: "skip",
      allowed_ips: ["10.200.0.2/32"],
    }));
    const probe = {
      probe: { name: "probe", endpoints: [{ host: "host.openshell.internal", port: 8081 }] },
    };

    const result = migrateConflictingRebuildPolicy(
      "upg-old",
      legacyLivePolicy({ ...(local as unknown as PolicyObject), ...probe }),
      "openclaw",
    );

    expect(result.refreshedPresets).toContain("local-inference");
    const endpoints = (
      networkPoliciesOf(result.policy).local_inference as {
        endpoints: Array<Record<string, unknown>>;
      }
    ).endpoints;
    expect(endpoints.map((endpoint) => endpoint.allowed_ips)).toEqual(
      endpoints.map(() => ["10.200.0.2/32"]),
    );
  });

  it("stops a v0.0.93 Balanced policy before deletion instead of opening npm pass-through", () => {
    const document = YAML.parse(legacyLivePolicy()) as { network_policies: PolicyObject };
    document.network_policies = {
      ...document.network_policies,
      ...presetEntries("npm"),
      ...presetEntries("pypi"),
      ...presetEntries("huggingface"),
    };
    const live = YAML.stringify(document);
    const before = networkPoliciesOf(live).npm_registry;
    expect(
      (before as { endpoints: Array<Record<string, unknown>> }).endpoints.every(
        (endpoint) => endpoint.protocol === "rest" && endpoint.tls === undefined,
      ),
    ).toBe(true);

    expect(() => migrateConflictingRebuildPolicy("upg-old", live, "openclaw")).toThrow(
      /inspected requests to full pass-through.*policy remove npm.*rebuild --yes.*policy add npm.*No sandbox resources were removed/u,
    );
  });
});
