// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import YAML from "yaml";
import { describe, expect, it } from "vitest";
import { exportSnapshots } from "../../actions/config/export-test-fixture";
import { asExportedConfig } from "../../../../test/support/config-export-document";
import { createV1ParseConsumer } from "../../../../test/support/v1-parse-consumer";
import { testTimeoutOptions } from "../../../../test/helpers/timeouts";
import { policy, snapshot } from "./export-source-test-fixture";

/** The fixture policy with extra network policy entries. */
function policyDocument(networks: Record<string, unknown>): string {
  const source = YAML.parse(policy);
  source.network_policies = { ...source.network_policies, ...networks };
  return YAML.stringify(source);
}

async function exportPolicy(document: string) {
  const baseline = snapshot();
  return exportSnapshots([{ ...baseline, policy: { ...baseline.policy, document } }]);
}

function exportedNetworks(
  result: Awaited<ReturnType<typeof exportPolicy>>,
): Record<string, { endpoints?: unknown[] } | undefined> {
  const document = asExportedConfig(YAML.parse(result.writeStdout.mock.calls[0]![0]));
  return document.spec.sandboxes.alpha!.network.policy.explicit.network_policies as Record<
    string,
    { endpoints?: unknown[] } | undefined
  >;
}

const REST = { protocol: "rest", enforcement: "enforce" } as const;
const SEARCH = { host: "search.example.com", port: 443, ...REST, access: "read-only" };
const APPROVED = { host: "docs.example.com", port: 443, ...REST, access: "read-only" };
const NODE = [{ path: "/usr/bin/node" }];
const DOCS = { host: "docs.example.com", port: 443, ...REST };
const DOCS_ALLOW = { ...DOCS, rules: [{ allow: { method: "GET", path: "/**" } }] };
const ADVISOR_DENY = { advisor_proposed: true, deny_rules: [{ method: "GET", path: "/admin/**" }] };

/**
 * A source where an operator approved two policy-advisor proposals: one added an endpoint to an
 * authored entry, and one created its own entry.
 */
const approvedProposalPolicy = () =>
  policyDocument({
    search: {
      name: "search",
      endpoints: [SEARCH, { ...APPROVED, advisor_proposed: true }],
      binaries: [{ path: "/usr/bin/node" }],
    },
    allow_docs_example_com_443: {
      name: "allow_docs_example_com_443",
      endpoints: [{ ...APPROVED, host: "pypi.example.com", advisor_proposed: true }],
      binaries: [{ path: "/usr/bin/pip" }],
    },
  });

describe("policy fields v1 cannot represent (#15308)", () => {
  it.each([
    { name: "graphql_max_body_bytes", value: 65536 },
    { name: "credential_signing", value: "sigv4" },
    { name: "signing_service", value: "s3" },
  ])(
    "refuses an endpoint with OpenShell's $name and names the source field",
    async ({ name, value }) => {
      const result = await exportPolicy(
        policyDocument({
          graphql: {
            name: "graphql",
            endpoints: [{ host: "graph.example.com", port: 443, [name]: value }],
            binaries: [{ path: "/usr/bin/node" }],
          },
        }),
      );

      expect(result.outcome).toMatchObject({
        ok: false,
        failure: {
          kind: "observation",
          findings: expect.arrayContaining([
            expect.objectContaining({
              field: `network_policies.graphql.endpoints[].${name}`,
              category: "policy-not-representable",
            }),
          ]),
        },
      });
      expect(result.writeStdout).not.toHaveBeenCalled();
    },
  );

  it("exports markers the export removes and entries it leaves out", async () => {
    const result = await exportPolicy(
      policyDocument({
        search: {
          name: "search",
          endpoints: [{ ...SEARCH, provider_credentialed: true, advisor_proposed: false }],
          binaries: [{ path: "/usr/bin/node" }],
        },
        _provider_search: {
          name: "_provider_search",
          endpoints: [{ ...SEARCH, provider_credentialed: true, signing_service: "s3" }],
          binaries: [{ path: "/usr/bin/node" }],
        },
      }),
    );

    expect(result.outcome).toMatchObject({ ok: true });
    expect(exportedNetworks(result).search).toEqual({
      name: "search",
      endpoints: [SEARCH],
      binaries: [{ path: "/usr/bin/node" }],
    });
  });
});

/** The policy-advisor grants that the export names when it stops. */
function grantFindings(result: Awaited<ReturnType<typeof exportPolicy>>) {
  expect(result.writeStdout).not.toHaveBeenCalled();
  expect(result.outcome).toMatchObject({ ok: false, failure: { kind: "observation" } });
  const failure = (result.outcome as unknown as { failure: { findings: { field: string }[] } })
    .failure;
  return failure.findings.filter(({ field }) => /\.endpoints\[\]$/u.test(field));
}

describe("approved policy-advisor grants (#15308)", () => {
  it("stops the export and names each approved grant", async () => {
    // The canonical source policy orders entries by name.
    expect(grantFindings(await exportPolicy(approvedProposalPolicy()))).toEqual([
      {
        field: "network_policies.allow_docs_example_com_443.endpoints[]",
        category: "policy-not-representable",
        diagnostic:
          "An operator approved the policy-advisor grant for pypi.example.com:443 in V0. OpenShell lets an approved grant reach only public addresses, and v1 can't keep that limit, so the export can't carry this grant.",
      },
      expect.objectContaining({
        field: "network_policies.search.endpoints[]",
        diagnostic: expect.stringContaining("grant for docs.example.com:443 in V0"),
      }),
    ]);
  });

  // OpenShell blocks a request that any deny rule for the same binary and destination matches,
  // so the authored GET /** below never reaches /admin/** in V0.
  it.each([
    {
      shape: "its own entry",
      networks: {
        docs: { name: "docs", endpoints: [DOCS_ALLOW], binaries: NODE },
        allow_docs_example_com_443: {
          name: "allow_docs_example_com_443",
          endpoints: [
            { ...DOCS, rules: [{ allow: { method: "GET", path: "/api/**" } }], ...ADVISOR_DENY },
          ],
          binaries: NODE,
        },
      },
      field: "network_policies.allow_docs_example_com_443.endpoints[]",
    },
    {
      shape: "an authored endpoint that OpenShell merged it into",
      networks: {
        docs: { name: "docs", endpoints: [{ ...DOCS_ALLOW, ...ADVISOR_DENY }], binaries: NODE },
        docs_reader: { name: "docs_reader", endpoints: [DOCS_ALLOW], binaries: NODE },
      },
      field: "network_policies.docs.endpoints[]",
    },
  ])("stops the export for an approved deny grant ($shape)", async ({ networks, field }) => {
    expect(grantFindings(await exportPolicy(policyDocument(networks)))).toEqual([
      expect.objectContaining({ field, category: "policy-not-representable" }),
    ]);
  });

  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1")(
    "parses an export of authored endpoints with the pinned v1 SDK",
    testTimeoutOptions(12 * 60_000),
    async () => {
      const result = await exportPolicy(
        policyDocument({
          search: {
            name: "search",
            endpoints: [{ ...SEARCH, provider_credentialed: true, advisor_proposed: false }],
            binaries: NODE,
          },
        }),
      );
      expect(result.outcome.ok).toBe(true);
      const consumer = createV1ParseConsumer();
      try {
        const { document } = consumer.parse(result.writeStdout.mock.calls[0]![0]);
        expect(
          Object.keys(document.spec.sandboxes.alpha.network.policy.explicit.network_policies),
        ).toEqual(["api", "search"]);
      } finally {
        consumer.dispose();
      }
    },
  );
});
