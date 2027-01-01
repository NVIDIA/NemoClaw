// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import YAML from "yaml";

import {
  authoredPolicyPreset,
  checkAuthoredPolicyExport,
  expectsExportRefusal,
  type AuthoredPolicyRule,
} from "../live/config-export/config-export-sandbox-policy.ts";
import { IMAGE_POLICY_SECTIONS } from "../../../src/lib/domain/config/export-document.ts";

const SANDBOX = "e2e-net-policy";
const RULE: AuthoredPolicyRule = {
  host: "host.openshell.internal",
  port: 41234,
  binary: "/usr/bin/curl",
  path: "/e2e-export/allowed",
};
const ALL_PASS = {
  reportPresent: true,
  ruleCarried: true,
  imageSectionsReplaced: true,
  imageSectionsReported: true,
  credentialValuesOmitted: true,
};

const IMAGE_POLICY = {
  filesystem_policy: { read_only: ["/usr", "/opt"], read_write: ["/sandbox"] },
  process: { run_as_user: "10001", run_as_group: "10001" },
  landlock: { compatibility: "best_effort" },
};

/** The authored entry as the preset applies it, so the check and the preset can't drift. */
function presetEntries(): Record<string, unknown> {
  return (YAML.parse(authoredPolicyPreset(RULE)) as { network_policies: Record<string, unknown> })
    .network_policies;
}

function exportedDocument({
  networkPolicies = presetEntries(),
  imagePolicy = IMAGE_POLICY,
  reported = IMAGE_POLICY_SECTIONS,
}: {
  networkPolicies?: Record<string, unknown>;
  imagePolicy?: Record<string, unknown>;
  reported?: readonly string[];
} = {}): string {
  const header = [
    "# nemoclaw-export-report: 1",
    ...reported.map(
      (section) =>
        `# omitted network.policy.explicit.${section} value={}: network.policy.explicit.${section} is not included in the exported YAML.`,
    ),
  ];
  const document = {
    apiVersion: "nemoclaw.nvidia.com/v1alpha1",
    spec: {
      sandboxes: {
        [SANDBOX]: {
          network: {
            policy: {
              explicit: {
                version: 1,
                network_policies: {
                  claude_code: { name: "claude_code", endpoints: [], binaries: [] },
                  ...networkPolicies,
                },
                ...imagePolicy,
              },
            },
          },
        },
      },
    },
  };
  return `${header.join("\n")}\n${YAML.stringify(document)}`;
}

function withEntry(change: (entry: Record<string, any>) => void): Record<string, unknown> {
  const entries = structuredClone(presetEntries()) as Record<string, Record<string, any>>;
  change(Object.values(entries)[0]!);
  return entries;
}

describe("authored policy export check", () => {
  it("passes an export that carries the preset's rule and reports the image sections", () => {
    expect(checkAuthoredPolicyExport(exportedDocument(), SANDBOX, RULE, ["sk-secret"])).toEqual(
      ALL_PASS,
    );
  });

  it.each([
    [
      "a wider path",
      (entry: Record<string, any>) => (entry.endpoints[0].rules[0].allow.path = "/**"),
    ],
    [
      "another method",
      (entry: Record<string, any>) => (entry.endpoints[0].rules[0].allow.method = "POST"),
    ],
    [
      "an added binary",
      (entry: Record<string, any>) => entry.binaries.push({ path: "/usr/bin/node" }),
    ],
    ["another port", (entry: Record<string, any>) => (entry.endpoints[0].port = 1)],
    ["another protocol", (entry: Record<string, any>) => (entry.endpoints[0].protocol = "tcp")],
    [
      "audit-only enforcement",
      (entry: Record<string, any>) => (entry.endpoints[0].enforcement = "audit"),
    ],
    [
      "wider allowed IPs",
      (entry: Record<string, any>) => (entry.endpoints[0].allowed_ips = ["0.0.0.0/0"]),
    ],
    ["no allowed IPs", (entry: Record<string, any>) => delete entry.endpoints[0].allowed_ips],
  ])("fails when the exported rule has %s", (_label, change) => {
    const raw = exportedDocument({ networkPolicies: withEntry(change) });
    expect(checkAuthoredPolicyExport(raw, SANDBOX, RULE, []).ruleCarried).toBe(false);
  });

  it("fails when two entries reach the rule's host and port", () => {
    const copy = Object.values(structuredClone(presetEntries()))[0];
    const raw = exportedDocument({ networkPolicies: { ...presetEntries(), copy } });
    expect(checkAuthoredPolicyExport(raw, SANDBOX, RULE, []).ruleCarried).toBe(false);
  });

  it("fails when the rule is missing", () => {
    const raw = exportedDocument({ networkPolicies: {} });
    expect(checkAuthoredPolicyExport(raw, SANDBOX, RULE, []).ruleCarried).toBe(false);
  });

  it.each(IMAGE_POLICY_SECTIONS)("fails when the YAML has no %s", (section) => {
    const raw = exportedDocument({ imagePolicy: { ...IMAGE_POLICY, [section]: undefined } });
    expect(checkAuthoredPolicyExport(raw, SANDBOX, RULE, []).imageSectionsReplaced).toBe(false);
  });

  it("fails when the YAML has the V0 image's paths (#15574)", () => {
    const filesystem_policy = { read_only: ["/usr"], read_write: ["/sandbox"] };
    const raw = exportedDocument({ imagePolicy: { ...IMAGE_POLICY, filesystem_policy } });
    expect(checkAuthoredPolicyExport(raw, SANDBOX, RULE, []).imageSectionsReplaced).toBe(false);
  });

  it.each(IMAGE_POLICY_SECTIONS)("fails when the report leaves out %s", (section) => {
    const raw = exportedDocument({
      reported: IMAGE_POLICY_SECTIONS.filter((reported) => reported !== section),
    });
    expect(checkAuthoredPolicyExport(raw, SANDBOX, RULE, []).imageSectionsReported).toBe(false);
  });

  it("fails without the report header", () => {
    const raw = exportedDocument().replace("# nemoclaw-export-report: 1\n", "");
    expect(checkAuthoredPolicyExport(raw, SANDBOX, RULE, []).reportPresent).toBe(false);
  });

  it("fails when a credential value appears", () => {
    const raw = `${exportedDocument()}# sk-secret\n`;
    expect(
      checkAuthoredPolicyExport(raw, SANDBOX, RULE, ["sk-secret"]).credentialValuesOmitted,
    ).toBe(false);
  });

  it("fails every policy check when the sandbox is missing", () => {
    const checks = checkAuthoredPolicyExport(exportedDocument(), "other-sandbox", RULE, []);
    expect(checks.ruleCarried).toBe(false);
    expect(checks.imageSectionsReplaced).toBe(false);
  });
});

describe("export refusal expectation", () => {
  const entry = (fields: Record<string, unknown>) =>
    ({ name: SANDBOX, ...fields }) as unknown as Parameters<typeof expectsExportRefusal>[0];

  it.each([
    ["a Podman sandbox", { openshellDriver: "podman" }, true],
    [
      "a credentialed route over plain HTTP",
      { credentialEnv: "OPENAI_API_KEY", endpointUrl: "http://127.0.0.1:8000/v1" },
      true,
    ],
    [
      "a credentialed route over HTTPS",
      { credentialEnv: "OPENAI_API_KEY", endpointUrl: "https://openrouter.ai/api/v1" },
      false,
    ],
    [
      "a route over plain HTTP without a credential",
      { endpointUrl: "http://127.0.0.1:8000/v1" },
      false,
    ],
    ["a Docker sandbox", { openshellDriver: "docker" }, false],
  ])("expects %s to refuse: %s", (_label, fields, refused) => {
    expect(expectsExportRefusal(entry(fields))).toBe(refused);
  });
});
