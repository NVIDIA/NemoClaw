// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  exportedExplicitPolicy,
  isAdvisorProposedEndpoint,
  isOpenShellProviderRule,
} from "./export-document";
import type {
  CanonicalExportPolicy,
  ExportFinding,
  ObservedExportRegistry,
} from "./export-evidence";
import { exportMessagingForEntry } from "./export-messaging-document";

/**
 * The endpoint fields v1's explicit policy accepts (`PolicyEndpoint` in
 * `schemas/nemoclaw-v1alpha1.schema.json`); v1 rejects any other. The V0 policy reader passes
 * every released OpenShell endpoint field through, such as `graphql_max_body_bytes` or
 * `credential_signing`, and V0's policy schema accepts them.
 */
const V1_POLICY_ENDPOINT_FIELDS: ReadonlySet<string> = new Set([
  "access",
  "allow_encoded_slash",
  "allowed_ips",
  "deny_rules",
  "enforcement",
  "host",
  "json_rpc",
  "mcp",
  "path",
  "port",
  "ports",
  "protocol",
  "request_body_credential_rewrite",
  "rules",
  "tls",
  "websocket_credential_rewrite",
]);

type Mapping = Readonly<Record<string, unknown>>;

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function endpointsOf(entry: unknown): readonly unknown[] {
  return isMapping(entry) && Array.isArray(entry.endpoints) ? entry.endpoints : [];
}

function grantDestination(endpoint: Mapping): string {
  const port = endpoint.port ?? (Array.isArray(endpoint.ports) ? endpoint.ports.join(",") : "");
  return `${String(endpoint.host)}:${String(port)}`;
}

/**
 * Approved policy-advisor grants. OpenShell lets an approved grant reach only public addresses,
 * while an authored exact host may also reach private ones. v1 has no marker for that limit, so
 * writing the grant as an authored rule would allow more than V0, and leaving it out would drop
 * access that V0 allows. Each grant stops the export instead.
 */
function approvedGrantFindings(policy: CanonicalExportPolicy): ExportFinding[] {
  const networks = policy.network_policies;
  if (!isMapping(networks)) return [];
  return Object.entries(networks)
    .filter(([name]) => !isOpenShellProviderRule(name))
    .flatMap(([name, entry]) =>
      endpointsOf(entry)
        .filter((endpoint): endpoint is Mapping => isMapping(endpoint))
        .filter(isAdvisorProposedEndpoint)
        .map((endpoint) => ({
          field: `network_policies.${name}.endpoints[]`,
          category: "policy-not-representable" as const,
          diagnostic: `An operator approved the policy-advisor grant for ${grantDestination(endpoint)} in V0. OpenShell lets an approved grant reach only public addresses, and v1 can't keep that limit, so the export can't carry this grant.`,
        })),
    );
}

/**
 * Find policy content that the exported v1 policy can't carry. Each one stops the export,
 * because v1 rejects the field or leaving it out could change what the policy allows. The fields
 * are read from the policy as the export writes it for this registry row: an exported channel's
 * integration replaces the channel's policy endpoints, which bind a source provider.
 */
export function policyRepresentationFindings(
  policy: CanonicalExportPolicy,
  registry?: ObservedExportRegistry,
  extraDroppedPolicies: ReadonlySet<string> = new Set(),
): ExportFinding[] {
  const channels = registry ? exportMessagingForEntry(registry, policy) : undefined;
  const droppedPolicies = new Set<string>([
    ...(channels?.droppedPolicies ?? []),
    ...extraDroppedPolicies,
  ]);
  const networks = exportedExplicitPolicy(
    policy,
    droppedPolicies,
    channels?.unboundPolicies,
  ).network_policies;
  const fields = isMapping(networks)
    ? Object.entries(networks).flatMap(([name, entry]) =>
        endpointsOf(entry).flatMap((endpoint) =>
          isMapping(endpoint)
            ? Object.keys(endpoint)
                .filter((key) => !V1_POLICY_ENDPOINT_FIELDS.has(key))
                .map((key) => `network_policies.${name}.endpoints[].${key}`)
            : [],
        ),
      )
    : [];
  return [
    ...[...new Set(fields)].map((field) => ({
      field,
      category: "policy-not-representable" as const,
      diagnostic:
        "v1 doesn't accept this policy field, and leaving it out could change what the rule allows.",
    })),
    ...approvedGrantFindings(policy),
  ];
}
