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

function omissions(result: Awaited<ReturnType<typeof exportPolicy>>) {
  return result.outcome.ok ? result.outcome.omissions : [];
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

describe("approved policy-advisor proposals (#15308)", () => {
  it("leaves out each approved endpoint and the entry it alone created", async () => {
    const result = await exportPolicy(approvedProposalPolicy());

    expect(result.outcome).toMatchObject({ ok: true });
    const networks = exportedNetworks(result);
    expect(networks.search!.endpoints).toEqual([SEARCH]);
    expect(networks).not.toHaveProperty("allow_docs_example_com_443");
  });

  it("reports each approved endpoint and asks for an explicit v1 grant", async () => {
    const result = await exportPolicy(approvedProposalPolicy());
    const approved = omissions(result).filter(({ field }) =>
      /^network_policies\.[^.]+\.endpoints\[\]$/u.test(field),
    );

    // The canonical source policy orders entries by name.
    expect(approved).toEqual([
      expect.objectContaining({
        field: "network_policies.allow_docs_example_com_443.endpoints[]",
        kind: "omitted",
        value: { host: "pypi.example.com", port: 443 },
      }),
      expect.objectContaining({
        field: "network_policies.search.endpoints[]",
        kind: "omitted",
        value: { host: "docs.example.com", port: 443 },
      }),
    ]);
    expect(approved[0]!.message).toContain("Declare an explicit v1 grant");
    expect(omissions(result)).toContainEqual(
      expect.objectContaining({
        field: "network_policies[].binaries",
        value: expect.not.arrayContaining(["/usr/bin/pip"]),
      }),
    );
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
      field: "network_policies.allow_docs_example_com_443.endpoints[].deny_rules",
    },
    {
      shape: "an authored endpoint that OpenShell merged it into",
      networks: {
        docs: { name: "docs", endpoints: [{ ...DOCS_ALLOW, ...ADVISOR_DENY }], binaries: NODE },
        docs_reader: { name: "docs_reader", endpoints: [DOCS_ALLOW], binaries: NODE },
      },
      field: "network_policies.docs.endpoints[].deny_rules",
    },
  ])(
    "refuses an approved deny that overlaps an authored allow ($shape)",
    async ({ networks, field }) => {
      const result = await exportPolicy(policyDocument(networks));

      expect(result.outcome).toMatchObject({
        ok: false,
        failure: {
          kind: "observation",
          findings: [expect.objectContaining({ field, category: "policy-not-representable" })],
        },
      });
      expect(result.writeStdout).not.toHaveBeenCalled();
    },
  );

  it.runIf(process.env.NEMOCLAW_RUN_V1_CONFIG_COMPATIBILITY === "1")(
    "parses an export without the approved proposals with the pinned v1 SDK",
    testTimeoutOptions(12 * 60_000),
    async () => {
      const result = await exportPolicy(approvedProposalPolicy());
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
