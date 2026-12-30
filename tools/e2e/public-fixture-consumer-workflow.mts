// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";

type Row = Record<string, unknown>;
const row = (value: unknown): Row =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
export const PUBLIC_FIXTURE_CONSUMER_PATH = fileURLToPath(
  new URL("../../.github/workflows/e2e-public-fixture-consumer.yaml", import.meta.url),
);
const consumerReference = "./.github/workflows/e2e-public-fixture-consumer.yaml";

/** Read the reusable workflow from the same trusted controller revision as its caller. */
export function readPublicFixtureConsumerWorkflow(reference: unknown): unknown {
  if (reference !== consumerReference)
    throw new Error("public fixture consumer must use the local trusted-controller workflow");
  return YAML.parse(fs.readFileSync(PUBLIC_FIXTURE_CONSUMER_PATH, "utf8"));
}

function retiredFixtureErrors(value: unknown): string[] {
  const serialized = JSON.stringify(value);
  return /public-fixture-plan|provision-public-fixtures|prepare-public-fixtures|cleanup-public-fixtures|PUBLIC_FIXTURE_(?:KEY_|SESSION_KEY)|NEMOCLAW_E2E_PUBLIC_TUNNEL_CONFIG|e2e-public-fixtures\.yaml/u.test(
    serialized,
  )
    ? ["retired managed public fixture authority must remain absent"]
    : [];
}

const callers = {
  mcp: {
    base_image_publication_managed_image_catalog:
      "${{ needs.base-image-publication.outputs.managed_image_catalog }}",
    base_image_publication_managed_image_receipt:
      "${{ needs.base-image-publication.outputs.managed_image_receipt }}",
    base_image_publication_managed_image_revision:
      "${{ needs.base-image-publication.outputs.managed_image_revision }}",
    generate_matrix_cli_artifact_provenance:
      "${{ needs.generate-matrix.outputs.cli_artifact_provenance }}",
    generate_matrix_e2e_credentials_allowed:
      "${{ needs.generate-matrix.outputs.e2e_credentials_allowed }}",
    generate_matrix_openshell_runtime_provenance:
      "${{ needs.generate-matrix.outputs.openshell_runtime_provenance }}",
    generate_matrix_openshell_supervisor_image:
      "${{ needs.generate-matrix.outputs.openshell_supervisor_image }}",
    generate_matrix_workload_source: "${{ needs.generate-matrix.outputs.workload_source }}",
    package_openshell_sdk_artifact_name: "${{ needs.package-openshell-sdk.outputs.artifact_name }}",
    base_sha: "${{ inputs.base_sha }}",
    checkout_repository: "${{ inputs.checkout_repository }}",
    checkout_sha: "${{ inputs.checkout_sha }}",
    correlation_id: "${{ inputs.correlation_id }}",
    gateway_runtime: "${{ inputs.gateway_runtime }}",
    gateway_runtimes: "${{ inputs.gateway_runtimes }}",
    pr_number: "${{ inputs.pr_number }}",
    workflow_sha: "${{ inputs.workflow_sha }}",
    job_kind: "mcp",
    runner:
      "${{ fromJSON(needs.generate-matrix.outputs.runner_routing)[format('mcp-bridge-{0}', matrix.agent)] }}",
    agent: "${{ matrix.agent }}",
    runtime_provider: "${{ matrix.runtime_provider }}",
  },
  credential: {
    base_image_publication_managed_image_catalog:
      "${{ needs.base-image-publication.outputs.managed_image_catalog }}",
    base_image_publication_managed_image_receipt:
      "${{ needs.base-image-publication.outputs.managed_image_receipt }}",
    base_image_publication_managed_image_revision:
      "${{ needs.base-image-publication.outputs.managed_image_revision }}",
    generate_matrix_cli_artifact_provenance:
      "${{ needs.generate-matrix.outputs.cli_artifact_provenance }}",
    generate_matrix_e2e_credentials_allowed:
      "${{ needs.generate-matrix.outputs.e2e_credentials_allowed }}",
    generate_matrix_openshell_runtime_provenance:
      "${{ needs.generate-matrix.outputs.openshell_runtime_provenance }}",
    generate_matrix_openshell_supervisor_image:
      "${{ needs.generate-matrix.outputs.openshell_supervisor_image }}",
    generate_matrix_workload_source: "${{ needs.generate-matrix.outputs.workload_source }}",
    package_openshell_sdk_artifact_name: "${{ needs.package-openshell-sdk.outputs.artifact_name }}",
    base_sha: "${{ inputs.base_sha }}",
    checkout_repository: "${{ inputs.checkout_repository }}",
    checkout_sha: "${{ inputs.checkout_sha }}",
    correlation_id: "${{ inputs.correlation_id }}",
    gateway_runtime: "${{ inputs.gateway_runtime }}",
    gateway_runtimes: "${{ inputs.gateway_runtimes }}",
    pr_number: "${{ inputs.pr_number }}",
    workflow_sha: "${{ inputs.workflow_sha }}",
    job_kind: "credential",
    runner: "ubuntu-latest",
    agent: "openclaw",
    runtime_provider: "${{ matrix.runtime_provider }}",
  },
} as const;

function project(value: unknown, inputs: Row): unknown {
  if (typeof value === "string" && /^\$\{\{ inputs\.[a-zA-Z_][a-zA-Z0-9_]* \}\}$/u.test(value)) {
    const name = value.slice(11, -3);
    if (Object.hasOwn(inputs, name)) return inputs[name];
  }
  if (typeof value === "string")
    return value.replace(/\binputs\.([a-zA-Z_][a-zA-Z0-9_]*)/gu, (match, name: string) => {
      if (!Object.hasOwn(inputs, name)) return match;
      const selected = String(inputs[name]);
      return selected.startsWith("${{ ") && selected.endsWith(" }}")
        ? selected.slice(4, -3)
        : "'" + selected.replaceAll("'", "''") + "'";
    });
  if (Array.isArray(value)) return value.map((item) => project(item, inputs));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, project(item, inputs)]),
    );
  return value;
}

/** Project reviewed reusable calls for existing behavioral workflow validators. */
export function expandPublicFixtureConsumers<T>(
  value: T,
  consumerValue?: unknown,
): { workflow: T; errors: string[] } {
  const originalJobs = row(row(value).jobs);
  const errors = retiredFixtureErrors(value);
  if (
    !["mcp-bridge", "openshell-credential-generation-window"].some(
      (name) => row(originalJobs[name]).uses !== undefined,
    )
  )
    return { workflow: value, errors };
  const workflow = structuredClone(value);
  const jobs = row(row(workflow).jobs);
  let consumer: Row | undefined;
  for (const [name, kind] of [
    ["mcp-bridge", "mcp"],
    ["openshell-credential-generation-window", "credential"],
  ] as const) {
    const caller = row(jobs[name]);
    if (caller.uses === undefined) continue;
    if (caller.uses !== consumerReference) {
      errors.push(`${name} must use the local trusted-controller public fixture consumer workflow`);
      continue;
    }
    if (!consumer) {
      try {
        consumer = row(consumerValue ?? readPublicFixtureConsumerWorkflow(caller.uses));
      } catch (error) {
        errors.push((error as Error).message);
        return { workflow, errors };
      }
    }
    errors.push(...retiredFixtureErrors(consumer));
    if (
      !isDeepStrictEqual(project(consumer.env, row(caller.with)), row(workflow).env) ||
      consumer.defaults !== undefined ||
      !isDeepStrictEqual(consumer.permissions, { contents: "read", "pull-requests": "read" }) ||
      Object.keys(row(consumer.jobs)).sort().join(",") !== "credential,mcp"
    )
      errors.push("fixture consumer workflow must preserve its reviewed global execution context");
    const expected = callers[kind];
    const expectedCall = {
      inputs: Object.fromEntries(
        Object.keys(expected).map((key) => [key, { type: "string", required: true }]),
      ),
      secrets: Object.fromEntries(
        ["DOCKERHUB_USERNAME", "DOCKERHUB_TOKEN"].map((key) => [key, { required: false }]),
      ),
    };
    if (
      !isDeepStrictEqual(consumer.on, { workflow_call: expectedCall }) ||
      Object.keys(consumer).sort().join(",") !== "env,jobs,name,on,permissions"
    )
      errors.push("fixture consumers must expose only their reviewed execution input interface");
    if (
      !isDeepStrictEqual(caller.with, expected) ||
      caller.steps ||
      caller.env ||
      caller["runs-on"] ||
      caller["timeout-minutes"]
    )
      errors.push(`${name} must preserve its reviewed reusable consumer inputs`);
    const secretInputs = row(caller.secrets);
    if (
      Object.keys(secretInputs).sort().join(",") !== "DOCKERHUB_TOKEN,DOCKERHUB_USERNAME" ||
      secretInputs.DOCKERHUB_USERNAME !== "${{ secrets.DOCKERHUB_USERNAME }}" ||
      secretInputs.DOCKERHUB_TOKEN !== "${{ secrets.DOCKERHUB_TOKEN }}"
    )
      errors.push(`${name} must pass only its reviewed Docker Hub credentials`);
    const selectedJob = row(row(consumer.jobs)[kind]);
    if (
      Object.keys(selectedJob).sort().join(",") !== "env,if,runs-on,steps,timeout-minutes" ||
      selectedJob.if !== `\${{ inputs.job_kind == '${kind}' }}` ||
      selectedJob["timeout-minutes"] !== 90 ||
      JSON.stringify(consumer).includes("needs.")
    )
      errors.push(
        "fixture consumers must preserve job selection, budgets, and isolated dependency context",
      );
    const projected = row(project(selectedJob, row(caller.with)));
    const canonicalAuth = (row(jobs.live).steps as Row[] | undefined)?.find(
      (step) => step.name === "Authenticate to Docker Hub",
    );
    if (canonicalAuth && Array.isArray(projected.steps)) {
      // YAML aliases cannot cross workflow files. Require the same full binding.
      projected.steps = projected.steps.map((step) =>
        isDeepStrictEqual(step, canonicalAuth) ? canonicalAuth : step,
      );
    }
    const { uses: _uses, with: _inputs, secrets: _secrets, ...header } = caller;
    jobs[name] = { ...projected, ...header };
  }
  return { workflow, errors };
}
