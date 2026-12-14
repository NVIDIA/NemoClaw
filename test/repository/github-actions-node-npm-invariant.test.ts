// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { REVIEWED_NPM_VERSION as BRACE_NPM_VERSION } from "../../scripts/patch-bundled-npm-brace-expansion.mts";
import { REVIEWED_NPM_VERSION as IP_ADDRESS_NPM_VERSION } from "../../scripts/lib/patch-bundled-npm-ip-address.mts";
import {
  REVIEWED_NPM_ARCHIVE_SHA256,
  REVIEWED_NPM_INTEGRITY,
  REVIEWED_NPM_VERSION as BUNDLED_NPM_VERSION,
} from "../../scripts/upgrade-bundled-npm.mts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const GITHUB_ROOT = path.join(REPO_ROOT, ".github");
const SETUP_NODE = "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020";
const IMMUTABLE_REVIEWED_NPM_ACTION =
  "NVIDIA/NemoClaw/.github/actions/setup-reviewed-npm@eb615c2bfe9c30959cd809702ee383398ce728bd";
const IMMUTABLE_PREPARE_E2E_ACTIONS = new Set([
  "NVIDIA/NemoClaw/.github/actions/prepare-e2e@d41895b8b38bfc4da6edd0fb8bbb79e4a0f7493c",
]);
const LOCAL_REVIEWED_NPM_ACTION = /^\.\/(?:[^/\s]+\/)*\.github\/actions\/setup-reviewed-npm$/u;
const REVIEWED_NPM_MIGRATION_FILES = [
  "scripts/patch-bundled-npm-tar.mts",
  "scripts/lib/bundled-npm-package.mts",
  "scripts/lib/patch-npm-archive-ingress.mts",
  "scripts/lib/managed-archive.mts",
  "scripts/lib/managed-tar8.mts",
  "scripts/lib/npm-tar8-migration.mts",
  "scripts/lib/validate-managed-archive.py",
];

type Step = {
  if?: string;
  name?: string;
  run?: string;
  uses?: string;
  with?: Record<string, unknown>;
};
type ActionDocument = { runs?: { steps?: Step[] } };
type WorkflowDocument = {
  jobs?: Record<string, { steps?: Step[] }>;
  on?: {
    pull_request?: { paths?: string[] };
    push?: { paths?: string[] };
  };
};
type StepGroup = { file: string; label: string; steps: Step[] };

function yamlFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const candidate = path.join(directory, entry.name);
    return entry.isDirectory()
      ? yamlFiles(candidate)
      : /\.ya?ml$/u.test(entry.name)
        ? [candidate]
        : [];
  });
}

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const candidate = path.join(directory, entry.name);
    return [".git", "coverage", "dist", "node_modules"].includes(entry.name)
      ? []
      : entry.isDirectory()
        ? sourceFiles(candidate)
        : /(?:\.ya?ml|\.[cm]?[jt]s)$/u.test(entry.name)
          ? [candidate]
          : [];
  });
}

function stepGroups(file: string): StepGroup[] {
  const document = YAML.parse(fs.readFileSync(file, "utf8")) as ActionDocument & WorkflowDocument;
  return [
    ...Object.entries(document.jobs ?? {}).flatMap(([label, definition]) =>
      definition.steps ? [{ file, label, steps: definition.steps }] : [],
    ),
    ...(document.runs?.steps ? [{ file, label: "runs", steps: document.runs.steps }] : []),
  ];
}

const identity = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "ci/reviewed-npm-audit.json"), "utf8"),
) as {
  nodeVersion: string;
  npmArchiveSha256: string;
  npmIntegrity: string;
  npmVersion: string;
};
const groups = yamlFiles(GITHUB_ROOT).flatMap(stepGroups);
const workflowGroups = groups.filter(({ file }) =>
  path.relative(GITHUB_ROOT, file).startsWith(`workflows${path.sep}`),
);
const setupNodeSteps = groups.flatMap(({ file, label, steps }) =>
  steps.flatMap((step, index) =>
    step.uses?.startsWith("actions/setup-node@") ? [{ file, label, steps, step, index }] : [],
  ),
);

function isLocalReviewedNpmAction(reference: string | undefined): boolean {
  return LOCAL_REVIEWED_NPM_ACTION.test(reference ?? "");
}

function installsReviewedNpm(step: Step): boolean {
  return Boolean(
    step.uses === IMMUTABLE_REVIEWED_NPM_ACTION ||
    isLocalReviewedNpmAction(step.uses) ||
    IMMUTABLE_PREPARE_E2E_ACTIONS.has(step.uses ?? "") ||
    step.run?.includes("Install-WslNode") ||
    step.run?.includes("setup-reviewed-npm/verify-and-install-npm.sh"),
  );
}

function installsReviewedNode(step: Step): boolean {
  return Boolean(
    step.uses?.startsWith("actions/setup-node@") ||
    step.uses?.includes("/.github/actions/prepare-e2e@") ||
    step.run?.includes("Install-WslNode"),
  );
}

function runsSanitizedReviewedNpmBootstrap(step: Step): boolean {
  const run = step.run ?? "";
  return (
    run.includes("env -u NODE_AUTH_TOKEN -u NPM_TOKEN -u NPM_CONFIG__AUTH_TOKEN") &&
    run.includes("$GITHUB_ACTION_PATH/../setup-reviewed-npm/verify-and-install-npm.sh") &&
    run.includes("$GITHUB_ACTION_PATH/../../../ci/reviewed-npm-audit.json")
  );
}

function runsNpm(step: Step): boolean {
  return /(?:^|[\n;&|({])\s*(?:(?:!|do|elif|else|if|then|until|while|sudo|env|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)*(?:npm|npx)(?:\s|$)/mu.test(
    step.run ?? "",
  );
}

function matchingCheckout(steps: Step[], index: number, checkoutPath: string): Step | undefined {
  return steps
    .slice(0, index)
    .filter((step) => step.uses?.startsWith("actions/checkout@"))
    .reverse()
    .find(({ with: inputs }) =>
      checkoutPath === "" ? inputs?.path === undefined : String(inputs?.path) === checkoutPath,
    );
}

function sparseCheckoutPaths(checkout: Step | undefined): string[] | undefined {
  const sparseCheckout = checkout?.with?.["sparse-checkout"];
  return sparseCheckout === undefined
    ? undefined
    : String(sparseCheckout)
        .split("\n")
        .map((entry) => entry.trim())
        .filter(Boolean);
}

describe("controlled setup-node environments", () => {
  it.each([
    "CI=true npx vitest",
    "sudo npm ci",
    "env NODE_ENV=test npm ci",
    "if npm ci; then echo ready; fi",
  ])("detects prefixed npm execution: %s", (run) => expect(runsNpm({ run })).toBe(true));

  it.each([
    "NVIDIA/NemoClaw/.github/actions/setup-reviewed-npm-fake@eb615c2bfe9c30959cd809702ee383398ce728bd",
    "NVIDIA/NemoClaw/.github/actions/prepare-e2e-fake@d41895b8b38bfc4da6edd0fb8bbb79e4a0f7493c",
    "NVIDIA/NemoClaw/.github/actions/prepare-e2e@7fcbf13ecd7bc0ea835a949417cf9eb68067adf9",
    "NVIDIA/NemoClaw/.github/actions/prepare-e2e@main",
    "NVIDIA/NemoClaw/.github/actions/prepare-e2e@0000000000000000000000000000000000000000",
  ])("rejects an unreviewed npm setup action: %s", (uses) => {
    expect(installsReviewedNpm({ uses })).toBe(false);
  });

  // source-shape-contract: security -- Changes to the reviewed npm bootstrap must select both PR image validation and the post-merge base-image publication path.
  it("selects image validation when the reviewed npm bootstrap changes", () => {
    const reviewedNpmBootstrap = ".github/actions/setup-reviewed-npm/**";
    const readWorkflow = (file: string) =>
      YAML.parse(
        fs.readFileSync(path.join(GITHUB_ROOT, "workflows", file), "utf8"),
      ) as WorkflowDocument;
    const windowsTunnelWorkflow = readWorkflow("tunnel-windows-process-identity.yaml");

    expect(readWorkflow("managed-images.yaml").on?.pull_request?.paths).toContain(
      reviewedNpmBootstrap,
    );
    expect(readWorkflow("base-image.yaml").on?.push?.paths).toContain(reviewedNpmBootstrap);
    expect(windowsTunnelWorkflow.on?.pull_request?.paths).toContain(reviewedNpmBootstrap);
    expect(windowsTunnelWorkflow.on?.push?.paths).toContain(reviewedNpmBootstrap);
    expect(windowsTunnelWorkflow.on?.pull_request?.paths).toContain("ci/reviewed-npm-audit.json");
    expect(windowsTunnelWorkflow.on?.push?.paths).toContain("ci/reviewed-npm-audit.json");
    expect(windowsTunnelWorkflow.on?.pull_request?.paths).toContain(
      "scripts/lib/reviewed-npm-audit.mts",
    );
    expect(windowsTunnelWorkflow.on?.push?.paths).toContain("scripts/lib/reviewed-npm-audit.mts");
  });

  // source-shape-contract: security -- Every setup-node environment that later runs npm must install the integrity-bound npm release first.
  it("selects the reviewed Node and npm identities before further steps", () => {
    const npmSetupNodeSteps = setupNodeSteps.filter(({ steps, index }) =>
      steps.slice(index + 1).some(runsNpm),
    );
    const setupIdentities = npmSetupNodeSteps.map(({ step }) => [
      step.uses,
      String(step.with?.["node-version"]),
    ]);

    expect(identity).toMatchObject({ nodeVersion: "24.22.1", npmVersion: "12.0.2" });
    expect(npmSetupNodeSteps.length).toBeGreaterThan(0);
    expect(
      setupIdentities.every(
        ([action, node]) => action === SETUP_NODE && node === identity.nodeVersion,
      ),
    ).toBe(true);
    const invalidOrder = npmSetupNodeSteps
      .map(({ file, label, steps, step, index }) => {
        const laterSteps = steps.slice(index + 1);
        const reviewedIndex = laterSteps.findIndex(installsReviewedNpm);
        const npmConsumerIndex = laterSteps.findIndex(runsNpm);
        const matchingCondition =
          step.if === undefined ||
          laterSteps.some(
            (candidate) => installsReviewedNpm(candidate) && candidate.if === step.if,
          );
        return {
          label: `${path.relative(REPO_ROOT, file)}:${label}`,
          valid:
            reviewedIndex >= 0 &&
            (npmConsumerIndex < 0 || reviewedIndex < npmConsumerIndex) &&
            matchingCondition,
        };
      })
      .filter(({ valid }) => !valid)
      .map(({ label }) => label);
    expect(invalidOrder).toEqual([]);

    const invalidWorkflowConsumers = workflowGroups.flatMap(({ file, label, steps }) =>
      steps
        .map((step, index) => ({ index, step }))
        .filter(({ step }) => runsNpm(step))
        .flatMap(({ index, step }) => {
          const priorSteps = steps.slice(0, index);
          const setupIndex = priorSteps.map(installsReviewedNode).lastIndexOf(true);
          const reviewedIndex = priorSteps.map(installsReviewedNpm).lastIndexOf(true);
          const setup = priorSteps[setupIndex];
          const reviewed = priorSteps[reviewedIndex];
          const matchingSetupCondition = setup?.if === undefined || setup.if === step.if;
          const matchingReviewedCondition = reviewed?.if === undefined || reviewed.if === step.if;
          return setupIndex >= 0 &&
            reviewedIndex >= setupIndex &&
            matchingSetupCondition &&
            matchingReviewedCondition
            ? []
            : [`${path.relative(REPO_ROOT, file)}:${label}:${step.name ?? index}`];
        }),
    );
    expect(invalidWorkflowConsumers).toEqual([]);
  });

  it("keeps every workflow-local reviewed npm action behind its matching checkout", () => {
    const actionSteps = workflowGroups.flatMap(({ file, label, steps }) =>
      steps.flatMap((step, index) =>
        isLocalReviewedNpmAction(step.uses) ? [{ file, label, step, steps, index }] : [],
      ),
    );
    const invalidCheckouts = actionSteps
      .map(({ file, label, step, steps, index }) => {
        const match = /^\.\/(.*?)\.github\/actions\/setup-reviewed-npm$/u.exec(step.uses ?? "");
        const checkoutPath = match?.[1].replace(/\/$/u, "") ?? "";
        const checkout = matchingCheckout(steps, index, checkoutPath);
        const sparsePaths = sparseCheckoutPaths(checkout);
        const completeSparseCheckout =
          sparsePaths === undefined ||
          (sparsePaths.includes(".github/actions/setup-reviewed-npm") &&
            sparsePaths.includes("ci/reviewed-npm-audit.json") &&
            sparsePaths.includes("scripts/lib/npm-diagnostics.sh") &&
            sparsePaths.includes("scripts/lib/reviewed-npm-audit.mts") &&
            REVIEWED_NPM_MIGRATION_FILES.every((file) => sparsePaths.includes(file)));
        return {
          label: `${path.relative(REPO_ROOT, file)}:${label}:${step.uses}`,
          valid: match !== null && checkout !== undefined && completeSparseCheckout,
        };
      })
      .filter(({ valid }) => !valid)
      .map(({ label }) => label);
    expect(invalidCheckouts).toEqual([]);
  });

  // source-shape-contract: security -- Sparse trusted-action checkouts must include the canonical installer and identity required by reviewed npm composite actions.
  it("keeps composite npm setup dependencies in matching workflow checkouts", () => {
    const requiredSparsePaths = [
      ".github/actions/setup-reviewed-npm",
      "ci/reviewed-npm-audit.json",
      "scripts/lib/npm-diagnostics.sh",
      ...REVIEWED_NPM_MIGRATION_FILES,
    ];

    const invalidCheckouts = workflowGroups
      .flatMap(({ file, label, steps }) =>
        steps.flatMap((step, index) => {
          const localPath = step.uses?.startsWith("./") ? step.uses.slice(2) : "";
          const actionMarker = localPath.indexOf(".github/actions/");
          const actionPath = actionMarker < 0 ? "" : localPath.slice(actionMarker);
          const actionFile = path.join(REPO_ROOT, actionPath, "action.yaml");
          const actionSource =
            actionPath !== "" && fs.existsSync(actionFile)
              ? fs.readFileSync(actionFile, "utf8")
              : "";
          const requiresReviewedNpm = actionSource.includes(
            "$GITHUB_ACTION_PATH/../setup-reviewed-npm/verify-and-install-npm.sh",
          );
          const checkoutPath =
            actionMarker < 0 ? "" : localPath.slice(0, actionMarker).replace(/\/$/u, "");
          return requiresReviewedNpm
            ? [{ actionPath, checkoutPath, file, index, label, steps }]
            : [];
        }),
      )
      .map(({ actionPath, checkoutPath, file, index, label, steps }) => {
        const checkout = matchingCheckout(steps, index, checkoutPath);
        const sparsePaths = sparseCheckoutPaths(checkout);
        const completeSparseCheckout =
          sparsePaths === undefined ||
          requiredSparsePaths.every(
            (requiredPath) => sparsePaths.filter((entry) => entry === requiredPath).length === 1,
          );
        return {
          label: `${path.relative(REPO_ROOT, file)}:${label}:${actionPath}`,
          valid: checkout !== undefined && completeSparseCheckout,
        };
      })
      .filter(({ valid }) => !valid)
      .map(({ label }) => label);

    expect(invalidCheckouts).toEqual([]);
  });

  it.each([
    ".github/workflows/managed-images.yaml:pr-staging-qa-deep-code",
    ".github/workflows/managed-images.yaml:pr-build-and-entrypoint",
    ".github/workflows/managed-images.yaml:pr-managed-activation",
    ".github/workflows/managed-images.yaml:pr-managed-podman-activation",
    ".github/workflows/managed-images.yaml:pi-candidate",
    ".github/workflows/pr.yaml:build-typecheck",
    ".github/workflows/docs-preview-pr.yaml:preview",
  ])("uses immutable npm setup in protected pull request job %s", (owner) => {
    const group = groups.find(
      ({ file, label }) => `${path.relative(REPO_ROOT, file)}:${label}` === owner,
    );
    expect(group, owner).toBeDefined();
    const action = group?.steps.find((step) => step.uses === IMMUTABLE_REVIEWED_NPM_ACTION);
    expect(action, owner).toBeDefined();
  });

  it("keeps composite npm setup rooted in the trusted action checkout", () => {
    const invalidActions = setupNodeSteps
      .filter(({ file }) => path.relative(GITHUB_ROOT, file).startsWith(`actions${path.sep}`))
      .filter(({ steps, index }) => {
        const reviewed = steps.slice(index + 1).find(installsReviewedNpm);
        return (
          reviewed?.uses !== IMMUTABLE_REVIEWED_NPM_ACTION &&
          !runsSanitizedReviewedNpmBootstrap(reviewed ?? {})
        );
      })
      .map(({ file }) => path.relative(REPO_ROOT, file));
    expect(invalidActions).toEqual([]);
  });

  // source-shape-contract: security -- Cross-consumer version and digest equality prevents CI, image, and private-patch paths from authorizing different npm archives
  it("uses one reviewed npm identity across audit, image, and private-patch consumers", () => {
    expect(
      new Set([
        identity.npmVersion,
        BUNDLED_NPM_VERSION,
        BRACE_NPM_VERSION,
        IP_ADDRESS_NPM_VERSION,
      ]),
    ).toEqual(new Set(["12.0.2"]));
    expect(identity.npmIntegrity).toBe(REVIEWED_NPM_INTEGRITY);
    expect(identity.npmArchiveSha256).toBe(REVIEWED_NPM_ARCHIVE_SHA256);

    const actionRoot = path.join(GITHUB_ROOT, "actions/setup-reviewed-npm");
    const action = fs.readFileSync(path.join(actionRoot, "action.yaml"), "utf8");
    const actionDocument = YAML.parse(action) as ActionDocument;
    const installerStep = actionDocument.runs?.steps?.find(({ run }) =>
      run?.includes("$GITHUB_ACTION_PATH/verify-and-install-npm.sh"),
    );
    expect(fs.existsSync(path.join(actionRoot, "verify-and-install-npm.sh"))).toBe(true);
    expect(action).toContain("$GITHUB_ACTION_PATH/verify-and-install-npm.sh");
    expect(action).toContain("$GITHUB_ACTION_PATH/../../../ci/reviewed-npm-audit.json");
    expect(action).not.toContain("../ci-reviewed-npm-audit/");
    expect(installerStep?.run).toMatch(
      /^env -u NODE_AUTH_TOKEN -u NPM_TOKEN -u NPM_CONFIG__AUTH_TOKEN\s+"\$GITHUB_ACTION_PATH\/verify-and-install-npm[.]sh"/u,
    );

    const pinPattern =
      /NVIDIA\/NemoClaw\/\.github\/actions\/(?:setup-reviewed-npm|prepare-e2e)@[0-9a-f]{40}/gu;
    const invalidPins = [
      GITHUB_ROOT,
      path.join(REPO_ROOT, "scripts"),
      path.join(REPO_ROOT, "tools"),
    ]
      .flatMap(sourceFiles)
      .flatMap((file) =>
        [...fs.readFileSync(file, "utf8").matchAll(pinPattern)]
          .map(([reference]) => reference)
          .filter(
            (reference) =>
              reference !== IMMUTABLE_REVIEWED_NPM_ACTION &&
              !IMMUTABLE_PREPARE_E2E_ACTIONS.has(reference),
          )
          .map((reference) => `${path.relative(REPO_ROOT, file)}:${reference}`),
      );
    expect(invalidPins).toEqual([]);
  });

  // source-shape-contract: security -- Every npm-mutating script must import the canonical reviewed identity so independent version or digest pins cannot drift
  it.each([
    "scripts/upgrade-bundled-npm.mts",
    "scripts/patch-bundled-npm-brace-expansion.mts",
    "scripts/lib/patch-bundled-npm-ip-address.mts",
    "scripts/lib/seed-reviewed-npm-cache.mts",
  ])("imports the reviewed npm identity from %s", (source) => {
    expect(fs.readFileSync(path.join(REPO_ROOT, source), "utf8"), source).toContain(
      "reviewed-npm-identity.mts",
    );
  });
});
