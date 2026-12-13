// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {};
const canonicalGuard =
  "${{ github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/v0' || github.ref == 'refs/heads/main') && (github.event_name == 'workflow_dispatch' || github.event_name == 'push') && (inputs.checkout_sha == '' || needs.generate-matrix.outputs.e2e_credentials_allowed == 'true') && matrix.runtime_provider == 'docker' }}";
const cleanupGuard =
  "${{ always() && steps.public_fixtures.outcome != '' && steps.public_fixtures.outcome != 'skipped' }}";
const contracts = {
  mcp: {
    guard: canonicalGuard,
    suffix: "mcp-${{ matrix.agent }}",
    capacity: "${{ matrix.agent == 'openclaw' && '3' || '1' }}",
    run: "Run MCP OpenShell provider live test",
  },
  credential: {
    guard: canonicalGuard,
    suffix: "credential",
    capacity: "1",
    run: "Run OpenShell credential generation-window live test",
  },
  anthropic: {
    guard:
      "${{ inputs.trusted_main && inputs.catalogue_id == 'openclaw-compatible-anthropic-inference-switch' && inputs.runtime_provider == 'docker' }}",
    suffix: "anthropic",
    capacity: "2",
    run: "Run catalogue E2E target",
  },
} as const;

/** Validate the credential and resource boundary before accepting fixture workflow wiring. */
export function validateBrevPublicFixtureJob(
  value: unknown,
  kind: keyof typeof contracts,
): string[] {
  const job = record(value);
  const steps = Array.isArray(job.steps) ? job.steps.map(record) : [];
  const contract = contracts[kind];
  const errors: string[] = [];
  const prepare = steps.find((step) => step.name === "Prepare managed public HTTPS fixtures");
  const cleanup = steps.find((step) => step.name === "Remove managed public HTTPS fixtures");
  if (!prepare || !cleanup) return [`${kind} must prepare and remove managed public fixtures`];
  if (prepare.if !== contract.guard || prepare.id !== "public_fixtures")
    errors.push(`${kind} must restrict public fixture creation to trusted Docker runs`);
  if (cleanup.if !== cleanupGuard)
    errors.push(`${kind} must always reconcile attempted public fixture creation`);
  const action = String(prepare.uses ?? "");
  if (
    !/^NVIDIA\/NemoClaw\/\.github\/actions\/brev-public-fixtures@[a-f0-9]{40}$/u.test(action) ||
    cleanup.uses !== action
  )
    errors.push(`${kind} must pin the same trusted public fixture action for setup and cleanup`);
  for (const [operation, step] of [
    ["prepare", prepare],
    ["cleanup", cleanup],
  ] as const) {
    const expected = {
      operation,
      "instance-name": `nc-e2e-public-\${{ github.run_id }}-\${{ github.run_attempt }}-${contract.suffix}`,
      "state-directory": "${{ runner.temp }}/nemoclaw-public-fixtures",
      capacity: contract.capacity,
      "api-key": "${{ secrets.BREV_API_KEY }}",
      "org-id": "${{ secrets.BREV_ORG_ID }}",
    };
    if (!isDeepStrictEqual(step.with, expected) || step["continue-on-error"] === true)
      errors.push(`${kind} must preserve owned public fixture ${operation} inputs and failures`);
  }
  if (
    Object.keys(record(job.env)).some((name) => name.startsWith("BREV_")) ||
    steps.some(
      (step) =>
        step !== prepare && step !== cleanup && JSON.stringify(step).includes("secrets.BREV_"),
    )
  )
    errors.push(`${kind} must confine Brev credentials to trusted setup and cleanup`);
  const runIndex = steps.findIndex((step) => step.name === contract.run);
  const retainIndex = steps.findIndex(
    (step) => step.name === "Retain managed public fixture cleanup evidence",
  );
  const retain = steps[retainIndex];
  if (
    steps.indexOf(prepare) >= runIndex ||
    steps.indexOf(cleanup) <= runIndex ||
    retainIndex !== steps.indexOf(cleanup) + 1 ||
    retain?.if !== cleanupGuard ||
    !String(retain?.run).includes(
      'cp "$RUNNER_TEMP/nemoclaw-public-fixtures/cleanup.json" "$E2E_ARTIFACT_DIR/public-fixture-cleanup.json"',
    )
  )
    errors.push(`${kind} must retain cleanup evidence after the product test and owned VM removal`);
  return errors;
}
