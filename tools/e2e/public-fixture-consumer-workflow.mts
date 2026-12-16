// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";

type Row = Record<string, unknown>;
const row = (value: unknown): Row =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
export const PUBLIC_FIXTURE_CONSUMER_PATH = fileURLToPath(
  new URL("../../.github/workflows/e2e-public-fixture-consumer.yaml", import.meta.url),
);
const consumerReference =
  /^NVIDIA\/NemoClaw\/\.github\/workflows\/e2e-public-fixture-consumer\.yaml@[a-f0-9]{40}$/u;
const pinnedSources = new Map<string, string>();

/** Bind contract checks to the immutable workflow GitHub actually executes. */
export function readPinnedFixtureWorkflow(reference: unknown, filename: string): unknown {
  if (!["e2e-public-fixtures.yaml", "e2e-public-fixture-consumer.yaml"].includes(filename))
    throw new Error("invalid public fixture workflow filename");
  const prefix = `NVIDIA/NemoClaw/.github/workflows/${filename}@`;
  if (
    typeof reference !== "string" ||
    !reference.startsWith(prefix) ||
    !/^[a-f0-9]{40}$/u.test(reference.slice(prefix.length))
  )
    throw new Error("public fixture workflow reference must be immutable");
  const relative = `.github/workflows/${filename}`;
  const object = `${reference.slice(prefix.length)}:${relative}`;
  const root = fileURLToPath(new URL("../../", import.meta.url));
  let pinned = pinnedSources.get(object);
  if (pinned === undefined) {
    try {
      pinned = execFileSync("git", ["show", object], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // Squash merges can remove pinned ancestors from a fresh clone's history.
      // Read only canonical immutable public content, without host credentials.
      try {
        pinned = execFileSync(
          "curl",
          [
            "--disable",
            "--fail",
            "--silent",
            "--show-error",
            "--proto",
            "=https",
            "--max-time",
            "15",
            "--max-filesize",
            "4194304",
            `https://raw.githubusercontent.com/NVIDIA/NemoClaw/${reference.slice(prefix.length)}/${relative}`,
          ],
          {
            encoding: "utf8",
            timeout: 17_000,
            maxBuffer: 4 * 1024 * 1024,
            env: { PATH: process.env.PATH },
            stdio: ["ignore", "pipe", "ignore"],
          },
        );
      } catch {
        throw new Error(`pinned public fixture workflow is unavailable: ${filename}`);
      }
    }
    pinnedSources.set(object, pinned);
  }
  if (pinned !== fs.readFileSync(new URL(`../../${relative}`, import.meta.url), "utf8"))
    throw new Error(`public fixture workflow differs from its immutable pin: ${filename}`);
  return YAML.parse(pinned);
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
    prepare_public_fixtures_artifact_id: "${{ needs.prepare-public-fixtures.outputs.artifact_id }}",
    prepare_public_fixtures_instance_attempt:
      "${{ needs.prepare-public-fixtures.outputs.instance_attempt }}",
    public_fixture_plan_lanes: "${{ needs.public-fixture-plan.outputs.lanes }}",
    public_fixture_plan_result: "${{ needs.public-fixture-plan.result }}",
    prepare_public_fixtures_result: "${{ needs.prepare-public-fixtures.result }}",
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
    prepare_public_fixtures_artifact_id: "${{ needs.prepare-public-fixtures.outputs.artifact_id }}",
    prepare_public_fixtures_instance_attempt:
      "${{ needs.prepare-public-fixtures.outputs.instance_attempt }}",
    public_fixture_plan_lanes: "${{ needs.public-fixture-plan.outputs.lanes }}",
    public_fixture_plan_result: "${{ needs.public-fixture-plan.result }}",
    prepare_public_fixtures_result: "${{ needs.prepare-public-fixtures.result }}",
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
  if (
    !originalJobs["provision-public-fixtures"] &&
    !["mcp-bridge", "openshell-credential-generation-window"].some(
      (name) => row(originalJobs[name]).uses !== undefined,
    )
  )
    return { workflow: value, errors: [] };
  const workflow = structuredClone(value);
  const jobs = row(row(workflow).jobs);
  const errors: string[] = [];
  const provision = jobs["provision-public-fixtures"];
  let consumer: Row | undefined;
  for (const [name, kind] of [
    ["mcp-bridge", "mcp"],
    ["openshell-credential-generation-window", "credential"],
  ] as const) {
    const caller = row(jobs[name]);
    if (caller.uses === undefined) continue;
    if (!consumerReference.test(String(caller.uses))) {
      errors.push(`${name} must use the immutable public fixture consumer workflow`);
      continue;
    }
    if (!consumer) {
      try {
        consumer = row(
          consumerValue ??
            readPinnedFixtureWorkflow(caller.uses, "e2e-public-fixture-consumer.yaml"),
        );
      } catch (error) {
        errors.push((error as Error).message);
        return { workflow, errors };
      }
    } else if (consumerValue === undefined) {
      try {
        readPinnedFixtureWorkflow(caller.uses, "e2e-public-fixture-consumer.yaml");
      } catch (error) {
        errors.push((error as Error).message);
      }
    }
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
        ["PUBLIC_FIXTURE_SESSION_KEY", "DOCKERHUB_USERNAME", "DOCKERHUB_TOKEN"].map((key) => [
          key,
          { required: false },
        ]),
      ),
    };
    if (
      !isDeepStrictEqual(consumer.on, { workflow_call: expectedCall }) ||
      Object.keys(consumer).sort().join(",") !== "env,jobs,name,on,permissions"
    )
      errors.push("fixture consumers must expose only their reviewed session input interface");
    if (
      !isDeepStrictEqual(caller.with, expected) ||
      caller.steps ||
      caller.env ||
      caller["runs-on"] ||
      caller["timeout-minutes"]
    )
      errors.push(`${name} must preserve its reviewed reusable consumer inputs`);
    const selected =
      kind === "mcp"
        ? "needs.provision-public-fixtures.outputs[format('session_mcp_{0}', matrix.agent)]"
        : "needs.provision-public-fixtures.outputs.session_credential";
    const secretInputs = row(caller.secrets);
    if (
      secretInputs.PUBLIC_FIXTURE_SESSION_KEY !==
        `\${{ matrix.runtime_provider == 'docker' && ${selected} || '' }}` ||
      Object.keys(secretInputs).sort().join(",") !==
        "DOCKERHUB_TOKEN,DOCKERHUB_USERNAME,PUBLIC_FIXTURE_SESSION_KEY" ||
      secretInputs.DOCKERHUB_USERNAME !== "${{ secrets.DOCKERHUB_USERNAME }}" ||
      secretInputs.DOCKERHUB_TOKEN !== "${{ secrets.DOCKERHUB_TOKEN }}"
    )
      errors.push(`${name} must pass only its selected run-specific fixture key`);
    const selectedJob = row(row(consumer.jobs)[kind]);
    if (
      Object.keys(selectedJob).sort().join(",") !== "env,if,runs-on,steps,timeout-minutes" ||
      selectedJob.if !== `\${{ inputs.job_kind == '${kind}' }}` ||
      selectedJob["timeout-minutes"] !== 90 ||
      JSON.stringify(consumer).includes("PUBLIC_FIXTURE_KEY_") ||
      JSON.stringify(consumer).includes("needs.")
    )
      errors.push(
        "fixture consumers must exclude reusable ownership keys and caller dependency context",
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
    const dependencyNames = Array.isArray(header.needs) ? header.needs : [];
    jobs[name] = {
      ...projected,
      ...header,
      needs: dependencyNames.filter((item) => item !== "provision-public-fixtures"),
    };
  }
  if (provision !== undefined) {
    const status = row(jobs["prepare-public-fixtures"]);
    const expectedStatus = {
      needs: ["public-fixture-plan", "provision-public-fixtures"],
      if: "${{ always() && needs.public-fixture-plan.result == 'success' && needs.public-fixture-plan.outputs.lanes != '[]' }}",
      "runs-on": "ubuntu-latest",
      "timeout-minutes": 2,
      permissions: { contents: "read" },
      outputs: {
        artifact_id: "${{ needs.provision-public-fixtures.outputs.artifact_id }}",
        instance_attempt: "${{ needs.provision-public-fixtures.outputs.instance_attempt }}",
      },
      steps: [
        {
          name: "Publish preparation status without forwarding session keys",
          env: { PREPARATION_RESULT: "${{ needs.provision-public-fixtures.result }}" },
          run: '[[ "$PREPARATION_RESULT" == success ]]',
        },
      ],
    };
    if (!isDeepStrictEqual(status, expectedStatus))
      errors.push("fixture result projection must exclude session keys and candidate execution");
    for (const [name, value] of Object.entries(jobs)) {
      const job = row(value);
      if (
        Array.isArray(job.needs) &&
        job.needs.includes("provision-public-fixtures") &&
        ![
          "prepare-public-fixtures",
          "catalogue-standard",
          "mcp-bridge",
          "openshell-credential-generation-window",
        ].includes(name)
      )
        errors.push(`${name} must not receive public fixture session outputs`);
    }
    const catalogue = row(jobs["catalogue-standard"]);
    const catalogueSecrets = row(catalogue.secrets);
    if (
      catalogueSecrets.PUBLIC_FIXTURE_SESSION_KEY !==
      "${{ needs.prepare-public-fixtures.outputs.artifact_id != '' && matrix.id == 'openclaw-compatible-anthropic-inference-switch' && matrix.runtime_provider == 'docker' && needs.provision-public-fixtures.outputs.session_anthropic || '' }}"
    )
      errors.push("standard catalogue must pass only the Anthropic run-specific fixture key");
    if (!Array.isArray(catalogue.needs) || !catalogue.needs.includes("provision-public-fixtures"))
      errors.push("standard catalogue must depend on its public fixture session producer");
    catalogue.needs = (Array.isArray(catalogue.needs) ? catalogue.needs : []).filter(
      (item) => item !== "provision-public-fixtures",
    );
    jobs["prepare-public-fixtures"] = provision;
    delete jobs["provision-public-fixtures"];
  }
  return { workflow, errors };
}

/** Keep the hosted probe synthetic and expose only one session to its consumer. */
export function validatePublicFixtureKeyCanary(
  parentValue: unknown,
  childValue: unknown,
): string[] {
  const parent = row(parentValue);
  const child = row(childValue);
  const caller = row(row(parent.jobs).consumer);
  const childCall = row(row(child.on).workflow_call);
  const probe = row(row(child.jobs).inspect);
  const errors: string[] = [];
  if (
    !/^NVIDIA\/NemoClaw\/\.github\/workflows\/e2e-public-fixture-canary\.yaml@[a-f0-9]{40}$/u.test(
      String(caller.uses),
    ) ||
    !isDeepStrictEqual(caller.secrets, {
      PUBLIC_FIXTURE_SESSION_KEY: "${{ needs.prepare.outputs.session_key }}",
    }) ||
    !isDeepStrictEqual(childCall.secrets, { PUBLIC_FIXTURE_SESSION_KEY: { required: true } })
  )
    errors.push("fixture canary must pass only its selected synthetic session key");
  if (
    JSON.stringify([parent, child]).includes("secrets.PUBLIC_FIXTURE_KEY_") ||
    JSON.stringify([parent, child]).includes("secrets.BREV_") ||
    !isDeepStrictEqual(parent.permissions, { contents: "read" }) ||
    !isDeepStrictEqual(child.permissions, { contents: "read" }) ||
    probe["runs-on"] !== "ubuntu-latest" ||
    probe.container ||
    probe.services
  )
    errors.push(
      "fixture canary must use disposable runners without repository fixture or Brev secrets",
    );
  return errors;
}
