// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import YAML from "yaml";
import { describe, expect, it } from "vitest";

import {
  describeRebuildPolicyConflicts,
  findEndpointTlsConflicts,
  loadPresetForAgent,
  mergePresetNamesIntoPolicy,
  narrowRetainedRebuildPolicy,
  resolveAgentBaselinePolicy,
} from ".";
import { parseNetworkPolicies, type PolicyObject } from "./preset-parsing";

const presetEntries = (name: string): PolicyObject =>
  parseNetworkPolicies(loadPresetForAgent(name, { agent: "openclaw" }))!;

const baselineDocument = (): Record<string, unknown> =>
  YAML.parse(resolveAgentBaselinePolicy("openclaw")!.content) as Record<string, unknown>;

/** brew as older releases shipped it: GitHub routes with TLS skipped. */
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

/** A v0.0.93 Balanced live policy: presets appended without current reconciliation. */
function v0093BalancedPolicy(extra: PolicyObject = {}, omit: readonly string[] = []): string {
  const document = baselineDocument();
  const presets: Record<string, PolicyObject> = {
    npm: presetEntries("npm"),
    pypi: presetEntries("pypi"),
    huggingface: presetEntries("huggingface"),
    brew: legacyBrewEntry(),
    "openclaw-pricing": presetEntries("openclaw-pricing"),
  };
  document.network_policies = Object.assign(
    { ...(document.network_policies as PolicyObject) },
    ...Object.entries(presets)
      .filter(([name]) => !omit.includes(name))
      .map(([, entries]) => entries),
    extra,
  );
  return YAML.stringify(document);
}

describe("findEndpointTlsConflicts", () => {
  it("reports one host and port routed with different TLS handling", () => {
    expect(
      findEndpointTlsConflicts({
        a: { endpoints: [{ host: "Example.com.", port: 443, tls: "skip" }] },
        b: { endpoints: [{ host: "example.com", port: 443 }] },
        c: { endpoints: [{ host: "example.com", port: 80, tls: "skip" }] },
      }),
    ).toEqual([{ host: "example.com", port: "443", policyKeys: ["a", "b"] }]);
  });
});

describe("describeRebuildPolicyConflicts", () => {
  it("accepts a policy composed by the current presets", () => {
    const current = mergePresetNamesIntoPolicy(
      YAML.stringify(baselineDocument()),
      ["npm", "brew", "openclaw-pricing"],
      { agent: "openclaw" },
    ).policy;
    expect(describeRebuildPolicyConflicts("alpha", current, "openclaw")).toBeNull();
  });

  it("refuses a v0.0.93 Balanced policy and names the presets to remove and add back", () => {
    const message = describeRebuildPolicyConflicts("upg-old", v0093BalancedPolicy(), "openclaw");
    expect(message).toContain("was not upgraded");
    expect(message).toContain("kept the sandbox and its policy unchanged");
    expect(message).toContain("Remove the presets brew, npm, openclaw-pricing");
    expect(message).toContain("nemoclaw upg-old policy add <preset> --yes");
  });

  it("accepts the same policy once those presets are removed", () => {
    expect(
      describeRebuildPolicyConflicts(
        "upg-old",
        v0093BalancedPolicy({}, ["brew", "npm", "openclaw-pricing"]),
        "openclaw",
      ),
    ).toBeNull();
  });

  it("names a conflicting custom entry", () => {
    const message = describeRebuildPolicyConflicts(
      "upg-old",
      v0093BalancedPolicy(
        { mirror: { endpoints: [{ host: "pypi.org", port: 443, tls: "terminate" }] } },
        ["brew", "npm", "openclaw-pricing"],
      ),
      "openclaw",
    );
    expect(message).toContain("Change or remove the custom policy entries mirror");
  });
});

describe("narrowRetainedRebuildPolicy", () => {
  it("removes only reviewed conflicting presets from a retained v0.0.93 policy", () => {
    const original = v0093BalancedPolicy({
      custom: { endpoints: [{ host: "example.com", port: 443, tls: "skip" }] },
    });
    const narrowed = narrowRetainedRebuildPolicy(original, "openclaw");
    expect(narrowed?.removedPresets).toEqual(["brew", "npm", "openclaw-pricing"]);
    expect(narrowed && describeRebuildPolicyConflicts("alpha", narrowed.policy)).toBeNull();
    const before = parseNetworkPolicies(original)!;
    const after = parseNetworkPolicies(narrowed!.policy)!;
    expect(after).toEqual(
      Object.fromEntries(
        Object.entries(before).filter(
          ([key]) => !["brew", "npm_yarn", "openclaw-pricing"].includes(key),
        ),
      ),
    );
  });

  it("refuses to remove an edited preset or a conflicting custom entry", () => {
    const edited = YAML.parse(v0093BalancedPolicy()) as {
      network_policies: Record<string, { endpoints: Array<Record<string, unknown>> }>;
    };
    edited.network_policies.brew!.endpoints[0]!.host = "custom.example.com";
    expect(narrowRetainedRebuildPolicy(YAML.stringify(edited), "openclaw")).toBeNull();
    expect(
      narrowRetainedRebuildPolicy(
        v0093BalancedPolicy(
          { mirror: { endpoints: [{ host: "pypi.org", port: 443, tls: "terminate" }] } },
          ["brew", "npm", "openclaw-pricing"],
        ),
        "openclaw",
      ),
    ).toBeNull();
  });

  it("does not narrow a non-OpenClaw policy", () => {
    expect(narrowRetainedRebuildPolicy(v0093BalancedPolicy(), "hermes")).toBeNull();
  });
});
