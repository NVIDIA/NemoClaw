// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {};
const stepsOf = (job: RecordValue): RecordValue[] =>
  Array.isArray(job.steps) ? job.steps.map(record) : [];
const download = "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c";
const artifactId = "${{ needs.prepare-public-fixtures.outputs.artifact_id }}";
const eligible =
  "${{ github.repository == 'NVIDIA/NemoClaw' && (github.ref == 'refs/heads/v0' || github.ref == 'refs/heads/main') && (github.event_name == 'workflow_dispatch' || github.event_name == 'push') && (inputs.checkout_sha == '' || needs.generate-matrix.outputs.e2e_credentials_allowed == 'true') }}";
const contracts = {
  mcp: { lane: "mcp-${{ matrix.agent }}", run: "Run MCP OpenShell provider live test" },
  credential: { lane: "credential", run: "Run OpenShell credential generation-window live test" },
  anthropic: { lane: "anthropic", run: "Run catalogue E2E target" },
} as const;

/** Candidate jobs receive immutable forwarding data, without Brev control credentials. */
export function validateBrevPublicFixtureJob(
  value: unknown,
  kind: keyof typeof contracts,
): string[] {
  const job = record(value);
  const steps = stepsOf(job);
  const contract = contracts[kind];
  const errors: string[] = [];
  const restore = steps.find((step) => step.name === "Download managed public HTTPS fixtures");
  const configure = steps.find((step) => step.name === "Configure managed public HTTPS fixtures");
  const unseal = steps.find((step) => step.name === "Unseal only this lane's forwarding identity");
  const retryGuard = steps.find(
    (step) => step.name === "Reject stale public fixture preparation on partial reruns",
  );
  const expectedId = kind === "anthropic" ? "${{ inputs.public_fixture_artifact_id }}" : artifactId;
  const guard =
    kind === "anthropic"
      ? "${{ inputs.public_fixture_artifact_id != '' && inputs.catalogue_id == 'openclaw-compatible-anthropic-inference-switch' && inputs.runtime_provider == 'docker' }}"
      : "${{ needs.prepare-public-fixtures.outputs.artifact_id != '' && matrix.runtime_provider == 'docker' }}";
  if (
    restore?.uses !== download ||
    restore?.id !== "public_fixtures" ||
    restore?.if !== guard ||
    !isDeepStrictEqual(restore?.with, {
      "artifact-ids": expectedId,
      path: "${{ runner.temp }}/nemoclaw-public-fixtures",
    })
  )
    errors.push(`${kind} must restore only the trusted preparation artifact for Docker`);
  const preparationGuard = steps.find(
    (step) => step.name === "Require managed public fixture preparation for this row",
  );
  const expectedRequired =
    kind === "anthropic"
      ? "${{ inputs.public_fixture_required }}"
      : `\${{ matrix.runtime_provider == 'docker' && (needs.public-fixture-plan.result != 'success' || contains(fromJSON(needs.public-fixture-plan.outputs.lanes || '[]'), ${kind === "mcp" ? "format('mcp-{0}', matrix.agent)" : "'credential'"})) }}`;
  const expectedReady =
    kind === "anthropic"
      ? "${{ inputs.public_fixture_ready }}"
      : "${{ needs.public-fixture-plan.result == 'success' && needs.prepare-public-fixtures.result == 'success' }}";
  if (
    preparationGuard?.if !== expectedRequired ||
    record(preparationGuard?.env).FIXTURE_PREPARED !== expectedReady ||
    record(preparationGuard?.env).FIXTURE_ARTIFACT_ID !== expectedId ||
    !String(preparationGuard?.run).includes(
      '"$FIXTURE_PREPARED" == true && -n "$FIXTURE_ARTIFACT_ID"',
    ) ||
    steps.indexOf(preparationGuard!) >= steps.indexOf(restore!)
  )
    errors.push(`${kind} must fail only its managed row when preparation is unavailable`);
  const checkoutIndex = steps.findIndex((step) =>
    String(step.uses).startsWith("actions/checkout@"),
  );
  const expectedAttempt =
    kind === "anthropic"
      ? "${{ inputs.public_fixture_attempt }}"
      : "${{ needs.prepare-public-fixtures.outputs.instance_attempt }}";
  const expectedKey =
    kind === "mcp"
      ? "${{ runner.environment == 'github-hosted' && secrets[matrix.agent == 'openclaw' && 'PUBLIC_FIXTURE_KEY_MCP_OPENCLAW' || matrix.agent == 'hermes' && 'PUBLIC_FIXTURE_KEY_MCP_HERMES' || 'PUBLIC_FIXTURE_KEY_MCP_DEEPAGENTS'] || '' }}"
      : `\${{ runner.environment == 'github-hosted' && secrets.PUBLIC_FIXTURE_KEY_${kind.toUpperCase()} || '' }}`;
  if (
    !/^NVIDIA\/NemoClaw\/\.github\/actions\/unseal-public-fixture@[a-f0-9]{40}$/u.test(
      String(unseal?.uses),
    ) ||
    unseal?.if !== "${{ steps.public_fixtures.outcome == 'success' }}" ||
    !isDeepStrictEqual(unseal?.with, {
      key: expectedKey,
      lane: contract.lane,
      "instance-attempt": expectedAttempt,
    }) ||
    steps.indexOf(unseal!) <= steps.indexOf(restore!) ||
    steps.indexOf(unseal!) >= checkoutIndex ||
    steps.some(
      (step) => step !== unseal && JSON.stringify(step).includes("secrets.PUBLIC_FIXTURE_KEY_"),
    ) ||
    JSON.stringify(job.env).includes("PUBLIC_FIXTURE_KEY_")
  )
    errors.push(`${kind} must unseal only its own forwarding identity before candidate checkout`);
  if (
    retryGuard?.if !== guard ||
    record(retryGuard?.env).FIXTURE_ATTEMPT !== expectedAttempt ||
    record(retryGuard?.env).RUNNER_ENVIRONMENT !== "${{ runner.environment }}" ||
    !String(retryGuard?.run).includes('"$RUNNER_ENVIRONMENT" == github-hosted') ||
    !String(retryGuard?.run).includes('"$FIXTURE_ATTEMPT" != "$GITHUB_RUN_ATTEMPT"') ||
    !String(retryGuard?.run).includes("Re-run all jobs or rerun from prepare-public-fixtures") ||
    steps.indexOf(retryGuard!) >= steps.indexOf(restore!)
  )
    errors.push(`${kind} must reject stale preparation before consumer setup`);
  if (
    JSON.stringify(job).includes("secrets.BREV_") ||
    Object.keys(record(job.env)).some((name) => name.startsWith("BREV_")) ||
    steps.some((step) => String(step.uses).includes("brev-public-fixtures"))
  )
    errors.push(`${kind} must not run credentialed Brev control on the candidate runner`);
  const configureIndex = steps.indexOf(configure!);
  const runIndex = steps.findIndex((step) => step.name === contract.run);
  if (
    configure?.if !== "${{ steps.public_fixtures.outcome == 'success' }}" ||
    record(configure?.env).FIXTURE_DIRECTORY !==
      `\${{ runner.temp }}/nemoclaw-public-fixtures/${contract.lane}` ||
    !String(configure?.run).includes(
      'chmod 600 "$FIXTURE_DIRECTORY/identity" "$FIXTURE_DIRECTORY/known_hosts"',
    ) ||
    !String(configure?.run).includes("NEMOCLAW_E2E_PUBLIC_TUNNEL_CONFIG=") ||
    configureIndex <= steps.indexOf(restore!) ||
    configureIndex >= runIndex
  )
    errors.push(`${kind} must relocate private forwarding files before the product test`);
  return errors;
}

/** Keep provisioning, immutable ownership, and reconciliation outside candidate execution. */
export function validateBrevPublicFixtureWorkflow(
  value: unknown,
  controllerValue: unknown,
): string[] {
  const jobs = record(record(value).jobs);
  const plan = record(jobs["public-fixture-plan"]);
  const prepare = record(jobs["prepare-public-fixtures"]);
  const cleanup = record(jobs["cleanup-public-fixtures"]);
  const errors: string[] = [];
  const planStep = stepsOf(plan).find((step) => step.id === "plan");
  if (
    plan["runs-on"] !== "ubuntu-latest" ||
    !isDeepStrictEqual(plan.needs, ["generate-matrix"]) ||
    record(planStep?.env).ELIGIBLE !== eligible ||
    stepsOf(plan).some((step) => step.uses)
  )
    errors.push(
      "public fixture selection must run trusted inline code with the main/v0 credential guard",
    );
  if (
    !/^NVIDIA\/NemoClaw\/\.github\/workflows\/e2e-public-fixtures\.yaml@[a-f0-9]{40}$/u.test(
      String(prepare.uses),
    ) ||
    cleanup.uses !== prepare.uses
  )
    errors.push("public fixture control must use the same immutable reusable workflow");
  for (const [operation, job] of [
    ["prepare", prepare],
    ["cleanup", cleanup],
  ] as const) {
    const expectedWith: RecordValue = {
      operation,
      lanes: "${{ needs.public-fixture-plan.outputs.lanes }}",
    };
    if (operation === "cleanup") {
      expectedWith["artifact-id"] = artifactId;
      expectedWith["instance-attempt"] =
        "${{ needs.prepare-public-fixtures.outputs.instance_attempt }}";
    }
    const expectedSecrets: RecordValue = {
      BREV_API_KEY: "${{ secrets.BREV_API_KEY }}",
      BREV_ORG_ID: "${{ secrets.BREV_ORG_ID }}",
    };
    for (const lane of [
      "MCP_OPENCLAW",
      "MCP_HERMES",
      "MCP_DEEPAGENTS",
      "CREDENTIAL",
      "ANTHROPIC",
    ]) {
      expectedSecrets[`PUBLIC_FIXTURE_KEY_${lane}`] = `\${{ secrets.PUBLIC_FIXTURE_KEY_${lane} }}`;
    }
    if (
      !isDeepStrictEqual(job.with, expectedWith) ||
      !isDeepStrictEqual(job.secrets, expectedSecrets) ||
      job["continue-on-error"]
    )
      errors.push(`public fixture ${operation} must preserve trusted inputs and failure status`);
  }
  if (
    !isDeepStrictEqual(prepare.needs, [
      "public-fixture-plan",
      "base-image-publication",
      "package-openshell-sdk",
    ]) ||
    prepare.if !== "${{ needs.public-fixture-plan.outputs.lanes != '[]' }}" ||
    !isDeepStrictEqual(cleanup.needs, [
      "public-fixture-plan",
      "prepare-public-fixtures",
      "mcp-bridge",
      "openshell-credential-generation-window",
      "catalogue-standard",
    ]) ||
    cleanup.if !==
      "${{ always() && needs.public-fixture-plan.result == 'success' && needs.public-fixture-plan.outputs.lanes != '[]' }}"
  )
    errors.push(
      "public fixture cleanup must wait for every consumer and reconcile failed preparation",
    );
  for (const name of ["relevant-e2e", "release-qualification"]) {
    const terminal = record(jobs[name]);
    const gate = stepsOf(terminal).find((step) => String(step.name).startsWith("Require every "));
    if (
      !Array.isArray(terminal.needs) ||
      !["public-fixture-plan", "prepare-public-fixtures", "cleanup-public-fixtures"].every((name) =>
        (terminal.needs as unknown[]).includes(name),
      ) ||
      record(gate?.env).NEEDS_JSON !== "${{ toJSON(needs) }}" ||
      !String(gate?.run).includes("tools/e2e/release-qualification.mts")
    )
      errors.push(`${name} must require successful preparation and verified fixture cleanup`);
  }

  const controller = record(controllerValue);
  const control = record(record(controller.jobs).control);
  const steps = stepsOf(control);
  const checkout = steps.find((step) => String(step.uses).startsWith("actions/checkout@"));
  const restore = steps.find((step) => step.id === "restore");
  const state = steps.find((step) => step.id === "state");
  const ownership = steps.find((step) => step.id === "ownership");
  if (
    !String(ownership?.run).includes("publicFixtureName") ||
    !String(record(checkout?.with)["sparse-checkout"]).includes(
      "tools/e2e/brev-public-fixture-ownership.mts",
    )
  )
    errors.push(
      "fixture recovery must resolve authenticated ownership from immutable trusted code",
    );
  for (const lane of ["mcp-openclaw", "mcp-hermes", "mcp-deepagents", "credential", "anthropic"]) {
    const reconcile = steps.find((step) => step.name === `Reconcile ${lane} public fixtures`);
    const inputs = record(reconcile?.with);
    if (
      inputs.operation !==
        "${{ inputs.operation == 'cleanup' && steps.restore.outcome != 'success' && 'recover' || inputs.operation }}" ||
      inputs["instance-name"] !==
        `\${{ steps.ownership.outputs.${lane.replaceAll("-", "_")}_name }}` ||
      inputs["recovery-key"] !==
        `\${{ inputs.operation == 'cleanup' && steps.restore.outcome != 'success' && secrets.PUBLIC_FIXTURE_KEY_${lane.toUpperCase().replaceAll("-", "_")} || '' }}` ||
      !String(reconcile?.if).includes("steps.ownership.outcome == 'success'")
    )
      errors.push(`${lane} must recover owned VMs when preparation state is unavailable`);
  }

  const seal = steps.find(
    (step) => step.name === "Seal forwarding identities for their individual consumers",
  );
  if (
    control["runs-on"] !== "ubuntu-latest" ||
    control.env ||
    control.services ||
    control.container ||
    !/^[a-f0-9]{40}$/u.test(String(record(checkout?.with).ref)) ||
    record(checkout?.with)["persist-credentials"] !== false ||
    steps.some((step) => String(step.run ?? "").includes("npm "))
  )
    errors.push(
      "credentialed fixture control must use a fresh hosted runner and immutable trusted source",
    );
  if (
    record(control.outputs).instance_attempt !==
      "${{ inputs.instance-attempt || github.run_attempt }}" ||
    seal?.if !== "${{ always() && inputs.operation == 'prepare' }}" ||
    !String(seal?.run).includes("brev-public-fixture-handoff.mts") ||
    steps.indexOf(seal!) >= steps.indexOf(state!) ||
    !String(record(state?.with).path).includes("/*/forwarding-key.sealed.json") ||
    String(record(state?.with).path)
      .split("\n")
      .some((line) => line.trim().endsWith("/*/identity"))
  )
    errors.push("fixture artifacts must contain sealed identities and consistent attempt metadata");
  if (
    restore?.uses !== download ||
    restore?.if !== "${{ inputs.operation == 'cleanup' && inputs.artifact-id != '' }}" ||
    !isDeepStrictEqual(restore.with, {
      "artifact-ids": "${{ inputs.artifact-id }}",
      path: "${{ runner.temp }}/nemoclaw-public-fixtures",
    }) ||
    state?.if !== "${{ always() && inputs.operation == 'prepare' }}" ||
    record(state?.with).overwrite ||
    record(state?.with)["if-no-files-found"] !== "error"
  )
    errors.push(
      "fixture cleanup must restore immutable preparation state by its trusted artifact ID",
    );
  const verify = steps.find(
    (step) => step.name === "Verify every selected fixture absence receipt",
  );
  if (
    verify?.if !== "${{ always() && inputs.operation == 'cleanup' }}" ||
    !String(verify.run).includes("receipt.absent !== true") ||
    !String(verify.run).includes("receipt.id !== owner.id")
  )
    errors.push("fixture cleanup must verify every selected ownership and absence receipt");
  return errors;
}
