// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  publicationAgents,
  publicationPlatforms,
  reuseOpenclawAmd64FromAttemptOne,
  runManagedImageBaseRestore,
  runPublicationBarrier,
} from "../../helpers/managed-image-publication-barrier";
import {
  baseImagePlatformCallers,
  baseImagePublishers,
  managedPromoter,
  managedPublisher,
  readAction,
  readWorkflow,
  repoRoot,
  required,
  step,
} from "../../helpers/managed-image-publication-workflow";
import type { Job, Workflow } from "../../helpers/managed-image-publication-workflow-types";

const fullShaAction = /^[^@]+@[0-9a-f]{40}$/iu;
const reviewedAuditSha = "e0769ad0e6783e4108a1f26cc44b162f1f7ecc3f";

function needsOutput(job: string, output: string): string {
  return `\${{ needs.${job}.outputs.${output} }}`;
}

function inlineNodeStdinValidator(source: string): string {
  return required(
    source.match(/if ! node -e '([\s\S]+?)' <<< "\$actual_discovery_contract"/u)?.[1],
    "managed-image workflow is missing or has an incomplete inline Node validator",
  ).trim();
}

function managedPrBuilder(workflow: Workflow): Job {
  return required(
    workflow.jobs?.["pr-build-and-entrypoint"],
    "managed-image workflow is missing its all-agent PR build and runtime gate",
  );
}

function managedPrReviewedAudit(workflow: Workflow): Job {
  return required(
    workflow.jobs?.["pr-reviewed-npm-audit"],
    "managed-image workflow is missing its PR npm audit",
  );
}

function managedPrActivation(workflow: Workflow): Job {
  return required(
    workflow.jobs?.["pr-managed-activation"],
    "managed-image workflow is missing its exact all-agent PR activation gate",
  );
}

function managedPrPodmanActivation(workflow: Workflow): Job {
  return required(
    workflow.jobs?.["pr-managed-podman-activation"],
    "managed-image workflow is missing its exact rootless Podman activation gate",
  );
}

describe("complete managed-image publication workflow", () => {
  it.each([
    "test/helpers/archive-proof-npm.mts",
    "test/helpers/backup-archive-fixture.ts",
    ...["bootstrap", "embedded", "file", "npm", "worker"].map(
      (caller) => `test/helpers/managed-${caller}-archive-proof.mts`,
    ),
    "test/helpers/managed-npm-command-proof.mts",
    "test/helpers/openclaw-real-worker-directory.ts",
    "test/support/openclaw-backup-archive-proof.mts",
  ])("qualifies managed images when only %s changes", (file) => {
    const paths = readWorkflow("managed-images.yaml").on?.pull_request?.paths ?? [];
    expect(paths.some((pattern) => path.posix.matchesGlob(file, pattern))).toBe(true);
  });

  it("restricts npm audit cache publication to trusted callers (#11028)", () => {
    const action = readAction("ci-reviewed-npm-audit") as ReturnType<typeof readAction> & {
      inputs: Record<string, { default?: string; required?: boolean }>;
    };
    const actionSteps = action.runs?.steps ?? [];
    const restores = actionSteps.filter((candidate) =>
      candidate.uses?.startsWith("actions/cache/restore@"),
    );
    expect(action.inputs).toMatchObject({
      "cache-directory": { required: true },
      "trusted-cache-write": { default: "false", required: false },
    });
    expect(restores).toHaveLength(2);
    expect(restores.map(({ uses }) => uses)).toEqual([
      "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
      "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
    ]);
    expect(restores.map(({ with: inputs }) => inputs)).toEqual([
      {
        key: "reviewed-npm-audit-v2-${{ runner.os }}-${{ steps.cache-buckets.outputs.input-digest }}-${{ steps.cache-buckets.outputs.current }}",
        path: "${{ inputs.cache-directory }}",
      },
      {
        key: "reviewed-npm-audit-v2-${{ runner.os }}-${{ steps.cache-buckets.outputs.input-digest }}-${{ steps.cache-buckets.outputs.previous }}",
        path: "${{ inputs.cache-directory }}",
      },
    ]);
    const save = step(
      { steps: actionSteps },
      "Save current npm audit cache bucket",
      "npm audit action",
    );
    expect(save).toMatchObject({
      if: "inputs.trusted-cache-write == 'true' && steps.cache-current.outputs.cache-hit != 'true'",
      uses: "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
      with: restores[0]?.with,
    });
    expect(
      step(
        { steps: actionSteps },
        "Materialize and audit production dependency graphs",
        "npm audit action",
      ).env,
    ).toMatchObject({
      NEMOCLAW_REVIEWED_NPM_AUDIT_CACHE_DIR: "${{ inputs.cache-directory }}",
      NPM_CONFIG_USERCONFIG: "/dev/null",
    });

    const prAudit = step(
      required(readWorkflow("pr.yaml").jobs?.["reviewed-npm-audit"], "missing PR audit"),
      "Audit reviewed production npm graphs",
    );
    const mainAudit = step(
      required(readWorkflow("main.yaml").jobs?.["reviewed-npm-audit"], "missing main audit"),
      "Audit reviewed production npm graphs",
    );
    const managedAudit = step(
      managedPrReviewedAudit(readWorkflow("managed-images.yaml")),
      "Audit exact PR production npm graphs",
    );
    expect(prAudit.with?.["cache-directory"]).toBe("${{ runner.temp }}/reviewed-npm-audit-cache");
    expect(prAudit.uses).toBe("./.trusted-npm-audit/.github/actions/ci-reviewed-npm-audit");
    expect(managedAudit.with?.["cache-directory"]).toBe(
      "${{ runner.temp }}/reviewed-npm-audit-cache",
    );
    expect(prAudit.with?.["trusted-cache-write"]).toBeUndefined();
    expect(managedAudit.with?.["trusted-cache-write"]).toBeUndefined();
    expect(mainAudit.with).toMatchObject({
      "cache-directory": "${{ runner.temp }}/reviewed-npm-audit-cache",
      "trusted-cache-write": "true",
    });
  });

  it("mints a fresh immutable publication cohort when every job is rerun", () => {
    const workflow = readWorkflow("managed-images.yaml");
    const identity = required(
      workflow.jobs?.["publication-identity"],
      "managed-image workflow is missing its publication identity",
    );
    const recordIdentity = step(identity, "Record publication identity");
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-publication-identity-"));
    const output = path.join(temporaryRoot, "github-output");
    try {
      const result = spawnSync("bash", ["-c", recordIdentity.run ?? ""], {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_RUN_ID: "7744",
        },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(output, "utf8")).toBe("cohort=ghrun-7744-2\n");
    } finally {
      fs.rmSync(temporaryRoot, { force: true, recursive: true });
    }
  });

  it("starts managed publication after exact base contracts without canceling release tags (#7744)", () => {
    const baseWorkflow = readWorkflow("base-image.yaml");
    const managedWorkflow = readWorkflow("managed-images.yaml");
    const publisher = required(
      baseWorkflow.jobs?.["publish-managed-images"],
      "base-image workflow is missing the managed-image publisher",
    );
    expect(JSON.stringify(managedWorkflow)).not.toContain("config.plugins?.installs?.[id]");
    const validationRun =
      step(managedPublisher(managedWorkflow), "Validate exact managed image before promotion")
        .run ?? "";
    expect(validationRun).not.toContain('path.join(projectsRoot, entry.name, "package.json")');
    expect(validationRun).toContain('tavily: ["@openclaw/tavily-plugin", "2026.10.5"]');
    expect(validationRun).not.toContain("uninstalled OpenClaw plugin tavily");
    const channelGuardEnd = validationRun.indexOf("managed OpenClaw channel");
    const channelGuardStart = validationRun.lastIndexOf("for (const id of [", channelGuardEnd);
    expect(channelGuardStart).toBeGreaterThan(-1);
    expect(validationRun.slice(channelGuardStart, channelGuardEnd)).toContain('"googlechat",');
    expect(publisher).toMatchObject({
      needs: [
        "build-and-push-hermes",
        "build-and-push-dcode",
        "build-and-push-openclaw",
        "reviewed-npm-audit",
      ],
      permissions: { contents: "read", packages: "write" },
      uses: "./.github/workflows/managed-images.yaml",
    });
    expect(publisher.if).toContain("github.repository == 'NVIDIA/NemoClaw'");
    expect(publisher.if).toContain(
      "(github.ref == 'refs/heads/main' || github.ref == 'refs/heads/v0')",
    );
    expect(publisher.if).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(publisher.with).toMatchObject({
      "dcode-base-contract-base64": needsOutput("build-and-push-dcode", "contract-base64"),
      "hermes-base-contract-base64": needsOutput("build-and-push-hermes", "contract-base64"),
      "openclaw-base-contract-base64": needsOutput("build-and-push-openclaw", "contract-base64"),
    });
    const reviewedAudit = required(
      baseWorkflow.jobs?.["reviewed-npm-audit"],
      "base-image workflow is missing the npm audit",
    );
    expect(reviewedAudit).toMatchObject({
      if: "github.repository == 'NVIDIA/NemoClaw'",
      permissions: { contents: "read" },
      "runs-on": "ubuntu-latest",
      "timeout-minutes": 25,
    });
    expect(step(reviewedAudit, "Checkout").with?.["persist-credentials"]).toBe(false);
    expect(step(reviewedAudit, "Audit reviewed production npm graphs")).toMatchObject({
      uses: "./.github/actions/ci-reviewed-npm-audit",
      with: {
        "cache-directory": "${{ runner.temp }}/reviewed-npm-audit-cache",
        "report-dir": "artifacts/reviewed-npm-audit",
        "target-root": "${{ github.workspace }}",
        "trusted-cache-write":
          "${{ github.repository == 'NVIDIA/NemoClaw' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') }}",
      },
    });
  });

  it.each(baseImagePublishers)(
    "binds the $agent manifest to reusable architecture callers (#9529)",
    (expectedPublisher) => {
      const baseWorkflow = readWorkflow("base-image.yaml");
      const publisher = required(
        baseWorkflow.jobs?.[expectedPublisher.job],
        `base-image workflow is missing ${expectedPublisher.agent} manifest publisher`,
      );
      expect(publisher.needs).toEqual([
        expectedPublisher.amd64Job,
        expectedPublisher.arm64Job,
        "reviewed-npm-audit",
      ]);
      expect(
        step(publisher, "Publish validated multi-platform manifest", "base-image workflow"),
      ).toMatchObject({
        uses: "./.github/actions/publish-base-image-manifest",
        with: {
          agent: expectedPublisher.agent,
          "amd64-digest": needsOutput(expectedPublisher.amd64Job, "digest"),
          "arm64-digest": needsOutput(expectedPublisher.arm64Job, "digest"),
          "display-name": expectedPublisher.displayName,
          image: expectedPublisher.image,
          registry: "${{ env.REGISTRY }}",
          "registry-password": "${{ secrets.GITHUB_TOKEN }}",
          "registry-username": "${{ github.actor }}",
        },
      });
      expect(publisher.outputs?.["contract-base64"]).toBe(
        "${{ steps.publish.outputs.contract-base64 }}",
      );
      expect(step(publisher, "Checkout", "base-image workflow").with).toMatchObject({
        "persist-credentials": false,
      });
    },
  );

  it.each(baseImagePlatformCallers)(
    "calls one reusable builder for $agent $arch while retaining its digest output (#9529)",
    (expectedCaller) => {
      const caller = required(
        readWorkflow("base-image.yaml").jobs?.[expectedCaller.job],
        `base-image workflow is missing ${expectedCaller.agent} ${expectedCaller.arch}`,
      );
      expect(caller).toMatchObject({
        if: "github.repository == 'NVIDIA/NemoClaw'",
        needs: ["reviewed-npm-audit"],
        permissions: { contents: "read", packages: "write" },
        secrets: { registry_password: "${{ secrets.GITHUB_TOKEN }}" },
        uses: "./.github/workflows/base-image-platform.yaml",
        with: {
          agent: expectedCaller.agent,
          arch: expectedCaller.arch,
          dockerfile: expectedCaller.dockerfile,
          image: expectedCaller.image,
          platform: expectedCaller.platform,
          runner: expectedCaller.runner,
        },
      });
      expect(caller.strategy).toBeUndefined();
      expect(caller.steps).toBeUndefined();
      expect(caller["runs-on"]).toBeUndefined();
      expect(caller.with?.["openclaw-version"]).toBe(expectedCaller.openclawVersion);
    },
  );

  it("defines the platform build in one reusable workflow (#9529)", () => {
    const workflow = readWorkflow("base-image-platform.yaml");
    const call = required(workflow.on?.workflow_call, "platform workflow is not reusable");
    const builder = required(workflow.jobs?.build, "platform workflow is missing its builder");
    expect(Object.keys(call.inputs ?? {}).sort()).toEqual([
      "agent",
      "arch",
      "dockerfile",
      "image",
      "openclaw-version",
      "platform",
      "runner",
    ]);
    expect(call.outputs?.digest?.value).toBe("${{ jobs.build.outputs.digest }}");
    expect(call.secrets?.registry_password?.required).toBe(true);
    expect(builder).toMatchObject({
      permissions: { contents: "read", packages: "write" },
      "runs-on": "${{ inputs.runner }}",
      "timeout-minutes": 60,
    });
    expect(builder.outputs?.digest).toContain("steps.platform.outputs");
    expect(step(builder, "Checkout", "base-image platform workflow").with).toMatchObject({
      "persist-credentials": false,
    });
    const setupNode = step(builder, "Set up Node.js", "base-image platform workflow");
    expect(setupNode).toMatchObject({
      uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      with: { "node-version": "24.22.1" },
    });
    const platformBuild = step(
      builder,
      "Build and publish platform digest",
      "base-image platform workflow",
    );
    expect(platformBuild).toMatchObject({
      id: "platform",
      uses: "./.github/actions/build-base-image-platform",
      with: {
        agent: "${{ inputs.agent }}",
        arch: "${{ inputs.arch }}",
        dockerfile: "${{ inputs.dockerfile }}",
        image: "${{ inputs.image }}",
        "openclaw-version": "${{ inputs.openclaw-version }}",
        platform: "${{ inputs.platform }}",
        registry: "ghcr.io",
        "registry-password": "${{ secrets.registry_password }}",
        "registry-username": "${{ github.actor }}",
      },
    });
    expect(builder.steps?.indexOf(setupNode)).toBeLessThan(
      builder.steps?.indexOf(platformBuild) ?? 0,
    );
  });
  it("exports one architecture-specific digest from every native platform action (#9529)", () => {
    const action = readAction("build-base-image-platform");
    expect(action.outputs).toMatchObject({
      digest: { value: "${{ steps.build.outputs.digest }}" },
      "amd64-digest": { value: "${{ steps.job-output.outputs.amd64_digest }}" },
      "arm64-digest": { value: "${{ steps.job-output.outputs.arm64_digest }}" },
    });
    expect(action.outputs?.["amd64-digest"]?.value).not.toBe(
      action.outputs?.["arm64-digest"]?.value,
    );
    const exportDigest = step(
      { steps: action.runs?.steps },
      "Export platform digest",
      "build-base-image-platform action",
    );
    expect(exportDigest.run).toContain('printf \'%s_digest=%s\\n\' "$ARCH" "$DIGEST"');
  });

  it("publishes native base images without GitHub API metadata", () => {
    const action = readAction("build-base-image-platform");
    const platformBuild = step(
      { steps: action.runs?.steps },
      "Build and push platform digest",
      "build-base-image-platform action",
    );
    expect(platformBuild.with?.labels).toBe(
      "org.opencontainers.image.source=${{ github.server_url }}/${{ github.repository }}\n" +
        "org.opencontainers.image.revision=${{ github.sha }}\n",
    );
    expect(JSON.stringify(action)).not.toContain('"metadata-tags"');
    expect(
      action.runs?.steps?.some((candidate) => candidate.uses?.includes("metadata-action")),
    ).toBe(false);

    const manifestAction = readAction("publish-base-image-manifest");
    const manifestTags = step(
      { steps: manifestAction.runs?.steps },
      "Generate manifest tags",
      "publish-base-image-manifest action",
    );
    expect(manifestTags).toMatchObject({
      id: "meta",
      env: {
        IMAGE: "${{ inputs.registry }}/${{ inputs.image }}",
        REF: "${{ github.ref }}",
        REVISION: "${{ github.sha }}",
      },
      run: 'bash "$GITHUB_ACTION_PATH/tags.sh"',
      shell: "bash",
    });
    expect(
      manifestAction.runs?.steps?.some((candidate) => candidate.uses?.includes("metadata-action")),
    ).toBe(false);
  });
  it("builds and exercises every shipped agent from an exact PR image before merge (#7744)", () => {
    const workflow = readWorkflow("managed-images.yaml");
    const reviewedAudit = managedPrReviewedAudit(workflow);
    const stagingQa = required(
      workflow.jobs?.["pr-staging-qa-deep-code"],
      "managed-image workflow is missing staging QA",
    );
    const prBuilder = managedPrBuilder(workflow);
    const matrix = prBuilder.strategy?.matrix?.include ?? [];
    const steps = prBuilder.steps ?? [];
    const permissionDrift = step(prBuilder, "Reproduce reviewed discovery permission drift");
    const stagingOverlay = step(stagingQa, "Overlay exact PR dependency inputs on staging QA base");
    const releaseIdentity = step(prBuilder, "Resolve managed image release identity");
    const localBaseBuild = step(prBuilder, "Build PR managed image from local base");
    const registryBaseBuild = step(prBuilder, "Build PR managed image from registry base");
    const contract = step(prBuilder, "Validate exact PR managed image contract");
    const publicationIdentity = required(
      workflow.jobs?.["publication-identity"],
      "managed-image workflow is missing its publication identity",
    );
    const publishedContract = step(prBuilder, "Export exact published PR managed-image contract");
    const contractUpload = step(prBuilder, "Upload exact published PR managed-image contract");
    expect(localBaseBuild.run).toContain("NEMOCLAW_MANAGED_IMAGE_RUNTIME_USER=sandbox");
    expect(String(registryBaseBuild.with?.["build-args"])).toContain(
      "NEMOCLAW_MANAGED_IMAGE_RUNTIME_USER=sandbox",
    );
    expect(contract.run).toContain('.[0].Config.User == "sandbox"');
    expect(contract.run).toContain(
      'verify-dcode-conversation-history-image.sh "$image_id" "$PLATFORM" 0',
    );
    expect(stagingOverlay.run).toContain(
      "agents/langchain-deepagents-code/validate-runtime-contract.py",
    );
    expect(workflow.on?.pull_request?.paths).toEqual(
      expect.arrayContaining([
        ".github/actions/ci-reviewed-npm-audit/**",
        "ci/reviewed-npm-audit.json",
        "test/helpers/openclaw-real-agent-reload-proof.ts",
        "test/helpers/openclaw-real-legacy-migration-proof.ts",
      ]),
    );
    expect(reviewedAudit).toMatchObject({
      if: "github.event_name == 'pull_request'",
      permissions: { contents: "read", "pull-requests": "read" },
      "runs-on": "ubuntu-latest",
      "timeout-minutes": 25,
    });
    const candidateCheckout = step(reviewedAudit, "Checkout commit under review");
    expect(candidateCheckout.with).toMatchObject({
      ref: "${{ github.event.pull_request.head.sha }}",
      path: "candidate",
      "persist-credentials": false,
    });
    expect(step(reviewedAudit, "Audit exact PR production npm graphs")).toMatchObject({
      uses: "./.trusted-npm-audit/.github/actions/ci-reviewed-npm-audit",
      with: {
        "cache-directory": "${{ runner.temp }}/reviewed-npm-audit-cache",
        "report-dir": "artifacts/reviewed-npm-audit",
        "target-root": "${{ github.workspace }}/candidate",
      },
    });
    for (const action of reviewedAudit.steps?.filter((candidate) =>
      candidate.uses?.startsWith("actions/"),
    ) ?? []) {
      expect(action.uses, action.name).toMatch(fullShaAction);
    }

    expect(prBuilder.needs).toEqual(["pr-reviewed-npm-audit", "publication-identity"]);
    expect(publicationIdentity.if).toBeUndefined();
    expect(prBuilder.if).toBe("github.event_name == 'pull_request'");
    expect(prBuilder["runs-on"]).toBe(
      "${{ matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-24.04' }}",
    );
    expect(prBuilder.strategy?.matrix?.arch).toEqual(["amd64", "arm64"]);
    expect(prBuilder.strategy?.matrix?.agent).toEqual(matrix.map(({ agent }) => agent));
    expect(prBuilder.env?.PLATFORM).toBe("linux/${{ matrix.arch }}");
    expect(prBuilder["timeout-minutes"]).toBe(90);
    expect(prBuilder.permissions).toEqual({ contents: "read", packages: "write" });
    expect(step(prBuilder, "Checkout").with?.["persist-credentials"]).toBe(false);
    expect(step(prBuilder, "Checkout").with?.ref).toBe("${{ github.event.pull_request.head.sha }}");
    expect(releaseIdentity.id).toBe("release");
    expect(releaseIdentity.env?.RELEASE).toBe(needsOutput("publication-identity", "release"));
    expect(releaseIdentity.run).toContain("value=%s");
    expect(step(prBuilder, "Set up Docker Buildx").id).toBe("buildx");
    const auditVerifierCheckout = step(prBuilder, "Checkout trusted mcporter audit verifier");
    expect(auditVerifierCheckout.with?.ref).toBe(reviewedAuditSha);
    const prepareAuditEvidence = step(prBuilder, "Prepare same-run mcporter audit evidence");
    expect(prepareAuditEvidence.env?.REVIEWED_AUDIT_SHA).toBe(reviewedAuditSha);
    expect(prepareAuditEvidence.run).toContain('rev-parse --verify HEAD)" = "$REVIEWED_AUDIT_SHA"');
    expect(prepareAuditEvidence.run).toContain('trustedRoot, "scripts/lib/reviewed-npm-audit.mts"');
    expect(prepareAuditEvidence.run).toContain('trustedRoot, "scripts/lib/npm-audit-receipt.mts"');
    expect(prepareAuditEvidence.run).toContain('"audit", "signatures"');
    expect(prepareAuditEvidence.run).toContain("$RUNNER_TEMP/trusted-mcporter-audit-report/");
    expect(prBuilder.steps?.map((candidate) => candidate.name)).not.toContain(
      "Download same-run npm audit evidence",
    );
    expect(prepareAuditEvidence.run).not.toMatch(/--legacy-(?:audit|npmjs)/u);
    const matrixByAgent = new Map(matrix.map((entry) => [entry.agent, entry]));
    expect([...matrixByAgent.keys()].sort()).toEqual([
      "hermes",
      "langchain-deepagents-code",
      "openclaw",
    ]);
    expect(matrix.every(({ base_alias }) => base_alias?.endsWith(":latest"))).toBe(true);
    expect(matrixByAgent.get("openclaw")?.base_dockerfile).toBe("Dockerfile.base");
    expect(matrixByAgent.get("hermes")?.base_dockerfile).toBe("agents/hermes/Dockerfile.base");
    expect(matrixByAgent.get("langchain-deepagents-code")?.base_dockerfile).toBe(
      "agents/langchain-deepagents-code/Dockerfile.base",
    );
    expect(steps.indexOf(permissionDrift)).toBeGreaterThan(
      steps.indexOf(step(prBuilder, "Checkout")),
    );
    expect(steps.indexOf(permissionDrift)).toBeLessThan(steps.indexOf(localBaseBuild));
    expect(steps.indexOf(permissionDrift)).toBeLessThan(steps.indexOf(registryBaseBuild));

    const externalActions = steps.filter(({ uses }) => uses && !uses.startsWith("./"));
    for (const action of externalActions) {
      expect(action.uses, action.name).toMatch(fullShaAction);
    }

    const exportMemory = step(prBuilder, "Prepare OpenClaw image export memory");
    expect(exportMemory.if).toBe("matrix.agent == 'openclaw'");
    expect(steps.indexOf(exportMemory)).toBeLessThan(
      steps.indexOf(step(prBuilder, "Resolve digest-pinned native PR base")),
    );
    expect(exportMemory.run).toContain('"$available_kib" -lt 67108864');
    expect(exportMemory.run).toContain('sudo fallocate -l 32G "$swap_file"');
    expect(exportMemory.run).toContain('sudo chmod 0600 "$swap_file"');
    expect(exportMemory.run).toContain('sudo swapon "$swap_file"');
    expect(steps.filter(({ run }) => run?.includes("sudo swapon"))).toEqual([exportMemory]);

    expect(step(prBuilder, "Resolve digest-pinned native PR base").run).toBe(
      "scripts/checks/resolve-managed-pr-base.sh",
    );
    expect(registryBaseBuild.if).toBe("steps.base.outputs.local != 'true'");
    const localBuild = required(localBaseBuild.run, "PR managed image local build is missing");
    expect(localBuild).toContain("docker build");
    expect(localBuild).toContain('--platform "$PLATFORM"');
    expect(localBuild).toContain('--build-arg "BASE_IMAGE=${BASE_IMAGE}"');
    expect(localBuild).toContain('--tag "$IMAGE_REFERENCE"');
    expect(localBuild).toContain('--label "org.opencontainers.image.version=${RELEASE}"');
    expect(localBaseBuild.env?.RELEASE).toBe("${{ steps.release.outputs.value }}");
    expect(localBuild).not.toContain("docker buildx build");
    expect(registryBaseBuild.with).toMatchObject({
      platforms: "linux/${{ matrix.arch }}",
      load: true,
      push: false,
    });
    expect(registryBaseBuild.with?.labels).toContain(
      "org.opencontainers.image.version=${{ steps.release.outputs.value }}",
    );
    expect(localBaseBuild.env?.PUBLICATION_COHORT).toBe(
      "${{ needs.publication-identity.outputs.cohort }}",
    );
    expect(registryBaseBuild.with?.labels).toContain(
      "io.nvidia.nemoclaw.managed-image.cohort=${{ needs.publication-identity.outputs.cohort }}",
    );
    expect(publishedContract.env?.COHORT).toBe("${{ needs.publication-identity.outputs.cohort }}");
    expect(contractUpload.with).toMatchObject({
      name: "managed-pr-contract-${{ matrix.arch == 'arm64' && 'arm64-' || '' }}${{ github.run_id }}-${{ matrix.agent }}",
      overwrite: true,
      "retention-days": 7,
    });
    expect(
      step(managedPrActivation(workflow), "Download exact published all-agent contracts").with
        ?.pattern,
    ).toBe(
      "managed-pr-contract-${{ matrix.arch == 'arm64' && 'arm64-' || '' }}${{ github.run_id }}-*",
    );
    expect(
      step(managedPrPodmanActivation(workflow), "Download exact published all-agent contracts").with
        ?.pattern,
    ).toBe("managed-pr-contract-${{ github.run_id }}-*");
    expect(contract.env?.RELEASE).toBe("${{ steps.release.outputs.value }}");
    const contractSource = required(contract.run, "PR managed image contract is missing");
    expect(contractSource).toContain(".[0].RootFS.Layers | length");
    expect(contractSource).toContain('[ "$layer_count" -gt 124 ]');
    expect(contractSource).toContain(
      '.[0].Config.Labels["org.opencontainers.image.version"] == $release',
    );
    expect(contractSource).toContain(
      'docker run --rm --platform "$PLATFORM" --entrypoint /bin/sh "$image_id"',
    );
    expect(contractSource).toContain('find -L "$discovery_runtime"');
    expect(contractSource).toContain('find -P "$discovery_runtime" ! -user root');
    expect(contractSource).toContain("\\( ! -user root -o -perm /022 \\) -print -quit");
    expect(contractSource).toContain("-type d ! -perm 0555");
    expect(contractSource).toContain("-type f ! -perm 0444");
    expect(contractSource).toContain('node "$discovery_runtime/mcp-tool-discovery.mjs"');
    expect(contractSource).toContain('result = JSON.parse(require("node:fs").readFileSync(0');
    expect(contractSource).toContain("record.protocol !== expected.protocol");
    expect(contractSource).toContain("record.ok !== expected.ok");
    expect(contractSource).toMatch(
      /Object\.keys.*record\.count.*record\.tools.*record\.truncated/su,
    );
    expect(contractSource).toContain("record.detail !== expected.detail");
    expect(contractSource).not.toContain(
      '[ "$actual_discovery_contract" != "$expected_discovery_contract" ]',
    );
    const contractValidator = inlineNodeStdinValidator(contractSource);

    const permissionDriftSource = required(
      permissionDrift.run,
      "reviewed discovery permission drift fixture is missing",
    );
    const permissionFixture = fs.mkdtempSync(
      path.join(os.tmpdir(), "nemoclaw-discovery-permission-drift-"),
    );
    const reviewedRoot = path.join(
      permissionFixture,
      "tools",
      "mcp-tool-discovery-runtime",
      "reviewed-runtime-bundle",
      "mcp-tool-discovery",
    );
    const reviewedArtifacts = [
      "BUNDLED_PACKAGES.json",
      "THIRD_PARTY_LICENSES.txt",
      "mcp-tool-discovery.bundle",
    ];
    const permissionDriftScript = path.join(permissionFixture, "permission-drift.sh");
    fs.writeFileSync(permissionDriftScript, permissionDriftSource, { mode: 0o700 });
    fs.mkdirSync(reviewedRoot, { recursive: true });
    for (const artifact of reviewedArtifacts) {
      const source = path.join(
        repoRoot,
        "tools",
        "mcp-tool-discovery-runtime",
        "reviewed-runtime-bundle",
        "mcp-tool-discovery",
        artifact,
      );
      const fixture = path.join(reviewedRoot, artifact);
      fs.copyFileSync(source, fixture);
      fs.chmodSync(fixture, 0o444);
    }
    try {
      const drifted = spawnSync("bash", [permissionDriftScript], {
        cwd: permissionFixture,
        encoding: "utf8",
      });
      expect(drifted.status, drifted.stderr).toBe(0);
      expect(drifted.stdout).toBe("");
      expect(drifted.stderr).toBe("");
      for (const artifact of reviewedArtifacts) {
        expect(fs.statSync(path.join(reviewedRoot, artifact)).mode & 0o777).toBe(0o664);
      }

      const executableBundle = path.join(permissionFixture, "mcp-tool-discovery.mjs");
      fs.copyFileSync(path.join(reviewedRoot, "mcp-tool-discovery.bundle"), executableBundle);
      const bundleResult = spawnSync(process.execPath, [executableBundle], { encoding: "utf8" });
      expect(bundleResult.status, bundleResult.stderr).toBe(0);
      expect(JSON.parse(bundleResult.stdout)).toMatchObject({
        protocol: 2,
        ok: false,
        count: 0,
        tools: [],
        truncated: false,
        detail: "tool discovery received invalid runtime arguments",
        failedStage: "preflight",
        failureClass: "precondition",
      });
      const acceptedContract = spawnSync(process.execPath, ["-e", contractValidator], {
        encoding: "utf8",
        input: bundleResult.stdout,
      });
      expect(acceptedContract.status, acceptedContract.stderr).toBe(0);
      for (const rejectedOutput of [
        '{"protocol":2,"ok":false,"detail":"wrong"}\n',
        '{"protocol":2,"ok":false,"count":0,"tools":[],"truncated":false,"detail":"tool discovery received invalid runtime arguments","failedStage":"preflight","failureClass":"precondition","extra":"unexpected"}\n',
        '\uFEFF{"protocol":2,"ok":false,"count":0,"tools":[],"truncated":false,"detail":"tool discovery received invalid runtime arguments","failedStage":"preflight","failureClass":"precondition"}\n',
      ]) {
        const rejectedContract = spawnSync(process.execPath, ["-e", contractValidator], {
          encoding: "utf8",
          input: rejectedOutput,
        });
        expect(rejectedContract.status).not.toBe(0);
      }

      const linkedArtifact = path.join(reviewedRoot, reviewedArtifacts[0]);
      const externalArtifact = path.join(permissionFixture, "external-reviewed-artifact.json");
      fs.unlinkSync(linkedArtifact);
      fs.writeFileSync(externalArtifact, "{}\n", { mode: 0o444 });
      fs.symlinkSync(externalArtifact, linkedArtifact);
      const rejected = spawnSync("bash", [permissionDriftScript], {
        cwd: permissionFixture,
        encoding: "utf8",
      });
      expect(rejected.status).not.toBe(0);
      expect(rejected.stdout).toBe("");
      expect(rejected.stderr).toContain(
        "ERROR: reviewed discovery permission fixture must be a regular non-symlink:",
      );
      expect(fs.statSync(externalArtifact).mode & 0o777).toBe(0o444);
    } finally {
      fs.rmSync(permissionFixture, { recursive: true, force: true });
    }

    expect(step(prBuilder, "Exercise managed startup root stdin and hold").run).toContain(
      "run-managed-image-direct-e2e.ts",
    );
    const login = step(prBuilder, "Log in to GHCR for exact same-repository PR digest");
    const publish = step(prBuilder, "Publish exact same-repository PR managed image by digest");
    const logout = step(prBuilder, "Remove PR publication credentials");
    const pull = step(prBuilder, "Pull exact published PR managed image");
    const exportContract = step(prBuilder, "Export exact published PR managed-image contract");
    const uploadContract = step(prBuilder, "Upload exact published PR managed-image contract");
    const sameRepository = "github.event.pull_request.head.repo.full_name == github.repository";
    expect(login.if).toBe(sameRepository);
    expect(publish.if).toBe(sameRepository);
    expect(publish.with).toMatchObject({
      builder: "${{ steps.buildx.outputs.name }}",
      platforms: "linux/${{ matrix.arch }}",
      "build-contexts":
        "${{ steps.base.outputs.local == 'true' && format('nemoclaw-pr-base=oci-layout://{0}', steps.base.outputs.oci) || '' }}",
      outputs:
        "type=image,name=${{ matrix.repository }},push-by-digest=true,name-canonical=true,push=true",
      provenance: false,
      sbom: false,
    });
    expect(publish.with?.["build-args"]).toContain(
      "BASE_IMAGE=${{ steps.base.outputs.local == 'true' && 'nemoclaw-pr-base' || steps.base.outputs.ref }}",
    );
    expect(publish.with?.labels).toContain(
      "org.opencontainers.image.version=${{ steps.release.outputs.value }}",
    );
    expect(publish.with?.tags).toBeUndefined();
    expect(logout.if).toContain(sameRepository);
    expect(pull.if).toBe(sameRepository);
    expect(pull.env?.IMAGE_REFERENCE).toBe(
      "${{ format('{0}@{1}', matrix.repository, steps.publish.outputs.digest) }}",
    );
    expect(pull.run).toContain(
      'scripts/checks/pull-public-exact-digest.sh "$IMAGE_REFERENCE" "$PLATFORM"',
    );
    expect(exportContract.if).toBe(sameRepository);
    expect(uploadContract.if).toBe(sameRepository);
    expect(steps.indexOf(logout)).toBeLessThan(steps.indexOf(pull));
    expect(steps.indexOf(pull)).toBeLessThan(steps.indexOf(exportContract));
    const exportContractRun = exportContract.run ?? "";
    expect(exportContract.env?.RELEASE).toBe("${{ steps.release.outputs.value }}");
    expect(exportContractRun).toContain("org.opencontainers.image.version");
    expect(exportContractRun).toContain('--arg release "$RELEASE"');
    expect(exportContractRun).not.toContain("git describe --tags");
    expect(exportContractRun).toContain("revision: $revision");
    expect(JSON.stringify(prBuilder).match(/secrets\.GITHUB_TOKEN/gu)).toHaveLength(1);
    expect(JSON.stringify(prBuilder)).not.toContain("github.token");
  });

  it("runs the exact candidate CLI through real all-agent Docker and OpenShell activation (#7744)", () => {
    const workflow = readWorkflow("managed-images.yaml");
    const activation = managedPrActivation(workflow);
    const steps = activation.steps ?? [];
    const approvalFixturePaths = [
      "test/e2e/fixtures/admin-approval-connect.sh",
      "test/e2e/fixtures/admin-approval-connect.ts",
      "test/e2e/fixtures/admin-request-selector.ts",
      "test/e2e/fixtures/issue-4462-admin-approval-evidence.ts",
      "test/e2e/lib/issue-4462-admin-request-selector.py",
      "test/e2e/lib/issue-4462-fresh-agent-gateway-snapshot.py",
    ];
    expect(workflow.on?.pull_request?.paths).toEqual(
      expect.arrayContaining([
        "src/lib/actions/sandbox/**",
        "src/lib/adapters/container-engine.ts",
        "src/lib/onboard/**",
        "src/lib/adapters/openshell/**",
        "src/lib/adapters/podman/**",
        ...approvalFixturePaths,
        "test/e2e/fixtures/docker-build-guard.ts",
        "test/e2e/fixtures/gateway-runtime-start.ts",
        "test/e2e/fixtures/phases/lifecycle.ts",
        "test/e2e/live/managed-image-activation-e2e*.ts",
      ]),
    );
    const baseImagePaths = readWorkflow("base-image.yaml").on?.push?.paths ?? [];
    expect(baseImagePaths).toEqual(
      expect.arrayContaining([
        "test/helpers/openclaw-real-agent-reload-proof.ts",
        "test/helpers/openclaw-real-legacy-migration-proof.ts",
        "test/e2e/fixtures/gateway-runtime-start.ts",
        "test/e2e/fixtures/phases/lifecycle.ts",
      ]),
    );
    expect(baseImagePaths.join("\n")).not.toMatch(
      /admin-(?:approval-connect|request-selector)|issue-4462-(?:admin-approval-evidence|admin-request-selector|fresh-agent-gateway-snapshot)/u,
    );
    expect(activation.needs).toEqual(["pr-build-and-entrypoint", "publication-identity"]);
    expect(activation.if).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository",
    );
    expect(activation.permissions).toEqual({ contents: "read" });
    expect(activation.strategy?.matrix?.arch).toEqual(["amd64", "arm64"]);
    expect(activation["runs-on"]).toBe(
      "${{ matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-24.04' }}",
    );
    expect(activation.env?.MANAGED_IMAGE_PLATFORM).toBe("linux/${{ matrix.arch }}");
    expect(activation.env?.CANDIDATE_SHA).toBe("${{ github.event.pull_request.head.sha }}");
    expect(activation.env?.NEMOCLAW_MANAGED_ACTIVATION_CATALOG).toBe(
      "${{ github.workspace }}/managed-pr-catalog.json",
    );
    expect(JSON.stringify(activation)).not.toContain("secrets.");
    expect(JSON.stringify(activation)).not.toContain("github.token");
    expect(step(activation, "Checkout exact PR head").with?.ref).toBe(
      "${{ github.event.pull_request.head.sha }}",
    );
    expect(step(activation, "Assemble exact all-agent activation catalog").run).toMatch(
      /openshell-sdk-install\.mts prepare[\s\S]*npm ci --ignore-scripts --no-audit --no-fund --@nvidia:registry=https:\/\/npm\.pkg\.github\.com[\s\S]*openshell-sdk-install\.mts check[\s\S]*pr-managed-image-publication\.mts assemble[\s\S]*"\$CANDIDATE_SHA"[\s\S]*"\$\{contracts\[@\]\}"/u,
    );
    expect(step(activation, "Build exact candidate CLI").run).toContain("npm run build:cli");
    expect(step(activation, "Install OpenShell CLI").run).toContain("scripts/install-openshell.sh");
    const run = step(activation, "Run real all-agent managed runtime activation").run ?? "";
    expect(run).toContain('[[ "$(git rev-parse --verify HEAD)" == "$CANDIDATE_SHA" ]]');
    expect(run).toContain("test/e2e/live/managed-image-activation-e2e.test.ts");
    expect(steps.map(({ name }) => name)).toContain("Upload managed runtime activation evidence");
    expect(step(activation, "Upload managed runtime activation evidence").with).toMatchObject({
      name: "managed-image-activation-${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.arch }}",
      "if-no-files-found": "error",
    });
  });
  it("leaves MCP qualification to the normal E2E workflow (#11828)", () => {
    const workflow = readWorkflow("managed-images.yaml");
    const stableMcp = required(
      readWorkflow("e2e.yaml").jobs?.["mcp-bridge"],
      "unified E2E workflow is missing its stable MCP job",
    );
    const credentialWindow = required(
      readWorkflow("e2e.yaml").jobs?.["openshell-credential-generation-window"],
      "unified E2E workflow is missing its stable credential-generation job",
    );
    expect(workflow.jobs).not.toHaveProperty("pr-openclaw-mcp-discovery");
    const stableSupervisorImage = required(
      stableMcp.env?.OPENSHELL_DOCKER_SUPERVISOR_IMAGE,
      "stable MCP job is missing OPENSHELL_DOCKER_SUPERVISOR_IMAGE",
    );
    expect(stableSupervisorImage).toBe(
      needsOutput("generate-matrix", "openshell_supervisor_image"),
    );
    expect(credentialWindow.env?.OPENSHELL_DOCKER_SUPERVISOR_IMAGE).toBe(
      needsOutput("generate-matrix", "openshell_supervisor_image"),
    );
  });

  it.each(
    [
      {
        job: "pr-build-and-entrypoint",
        reference: "${{ steps.contract.outputs.reference }}",
        barrier: "Log in to GHCR for exact same-repository PR digest",
      },
      {
        job: "build-and-validate",
        reference: "${{ steps.validate.outputs.local_id }}",
        barrier: "Capture exact managed image publication evidence",
      },
    ].flatMap((lane) => [0, 23, 139].map((exitCode) => ({ ...lane, exitCode }))),
  )(
    "propagates Hermes package qualification status $exitCode before $job publication",
    ({ job, reference, barrier, exitCode }) => {
      const workflow = readWorkflow("managed-images.yaml");
      expect(workflow.on?.pull_request?.paths).toEqual(
        expect.arrayContaining([
          "test/e2e/live/hermes-root-entrypoint-smoke.test.ts",
          "test/e2e/fixtures/hermes-switchyard-package.ts",
          "test/e2e/fixtures/hermes-switchyard-bounds.ts",
          "src/lib/hermes-switchyard-routing.ts",
        ]),
      );
      const builder = required(workflow.jobs?.[job], `missing ${job}`);
      const qualification = step(builder, "Qualify Hermes root entrypoint and Switchyard package");
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-hermes-qualification-"));
      const image = `sha256:${"a".repeat(64)}`;
      try {
        const environment = Object.fromEntries(
          Object.entries(qualification.env ?? {}).map(([key, value]) => [
            key,
            String(value)
              .replaceAll(reference, image)
              .replaceAll("${{ github.workspace }}", directory),
          ]),
        );
        const result = spawnSync(
          "bash",
          [
            "-c",
            `
npx() {
  "$NODE" -e 'console.log(JSON.stringify({args: process.argv.slice(1), image: process.env.NEMOCLAW_HERMES_TEST_IMAGE, live: process.env.NEMOCLAW_RUN_LIVE_E2E, artifacts: process.env.E2E_ARTIFACT_DIR})); process.exit(Number(process.env.PROBE_EXIT));' -- "$@"
}
${required(qualification.run, "missing qualification command")}`,
          ],
          {
            cwd: directory,
            encoding: "utf8",
            env: {
              ...process.env,
              ...environment,
              NODE: process.execPath,
              PROBE_EXIT: String(exitCode),
            },
          },
        );
        expect(result.status, result.stderr).toBe(exitCode);
        expect(JSON.parse(result.stdout)).toEqual({
          args: [
            "--no-install",
            "vitest",
            "run",
            "--project",
            "e2e-live",
            "test/e2e/live/hermes-root-entrypoint-smoke.test.ts",
          ],
          image,
          live: "1",
          artifacts: `${directory}/e2e-artifacts/live/hermes-root-entrypoint-smoke`,
        });
        expect(qualification.if).toBe("matrix.agent == 'hermes'");
        expect(qualification).not.toHaveProperty("continue-on-error");
        expect(builder.steps!.indexOf(qualification)).toBeLessThan(
          builder.steps!.indexOf(step(builder, barrier)),
        );
        const artifacts = step(builder, "Upload Hermes package qualification artifacts");
        expect(artifacts.if).toBe("always() && matrix.agent == 'hermes'");
        expect(artifacts.with?.path).toBe("e2e-artifacts/live/hermes-root-entrypoint-smoke/");
        expect(artifacts.with?.name).toContain("${{ matrix.arch }}");
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("publishes an exact native amd64 and arm64 lane for every shipped agent (#7744)", () => {
    const workflow = readWorkflow("managed-images.yaml");
    const builder = managedPublisher(workflow);

    expect(Object.keys(workflow.on ?? {}).sort()).toEqual(["pull_request", "workflow_call"]);
    expect(workflow.permissions).toEqual({
      contents: "read",
      packages: "write",
    });
    expect(builder.if).toBe("github.event_name != 'pull_request'");
    expect(builder["runs-on"]).toBe("${{ matrix.runner }}");
    expect(builder["timeout-minutes"]).toBe(120);
    expect(builder.strategy?.["fail-fast"]).toBe(false);
    expect(builder.strategy?.matrix?.include).toEqual([
      {
        agent: "openclaw",
        arch: "amd64",
        display_name: "OpenClaw",
        dockerfile: "Dockerfile",
        base_image: "nvidia/nemoclaw/sandbox-base",
        image: "nvidia/nemoclaw/openclaw-sandbox",
        platform: "linux/amd64",
        artifact_platform: "linux-amd64",
        required_binary: "/usr/local/bin/openclaw",
        runner: "ubuntu-24.04",
      },
      {
        agent: "openclaw",
        arch: "arm64",
        display_name: "OpenClaw",
        dockerfile: "Dockerfile",
        base_image: "nvidia/nemoclaw/sandbox-base",
        image: "nvidia/nemoclaw/openclaw-sandbox",
        platform: "linux/arm64",
        artifact_platform: "linux-arm64",
        required_binary: "/usr/local/bin/openclaw",
        runner: "ubuntu-24.04-arm",
      },
      {
        agent: "hermes",
        arch: "amd64",
        display_name: "Hermes",
        dockerfile: "agents/hermes/Dockerfile",
        base_image: "nvidia/nemoclaw/hermes-sandbox-base",
        image: "nvidia/nemoclaw/hermes-sandbox",
        platform: "linux/amd64",
        artifact_platform: "linux-amd64",
        required_binary: "/usr/local/bin/hermes",
        runner: "ubuntu-24.04",
      },
      {
        agent: "hermes",
        arch: "arm64",
        display_name: "Hermes",
        dockerfile: "agents/hermes/Dockerfile",
        base_image: "nvidia/nemoclaw/hermes-sandbox-base",
        image: "nvidia/nemoclaw/hermes-sandbox",
        platform: "linux/arm64",
        artifact_platform: "linux-arm64",
        required_binary: "/usr/local/bin/hermes",
        runner: "ubuntu-24.04-arm",
      },
      {
        agent: "langchain-deepagents-code",
        arch: "amd64",
        display_name: "Deep Agents Code",
        dockerfile: "agents/langchain-deepagents-code/Dockerfile",
        base_image: "nvidia/nemoclaw/langchain-deepagents-code-sandbox-base",
        image: "nvidia/nemoclaw/langchain-deepagents-code-sandbox",
        platform: "linux/amd64",
        artifact_platform: "linux-amd64",
        required_binary: "/usr/local/bin/dcode",
        runner: "ubuntu-24.04",
      },
      {
        agent: "langchain-deepagents-code",
        arch: "arm64",
        display_name: "Deep Agents Code",
        dockerfile: "agents/langchain-deepagents-code/Dockerfile",
        base_image: "nvidia/nemoclaw/langchain-deepagents-code-sandbox-base",
        image: "nvidia/nemoclaw/langchain-deepagents-code-sandbox",
        platform: "linux/arm64",
        artifact_platform: "linux-arm64",
        required_binary: "/usr/local/bin/dcode",
        runner: "ubuntu-24.04-arm",
      },
    ]);
    expect(
      builder.strategy?.matrix?.include?.map(({ agent, platform }) => `${agent}|${platform}`),
    ).toEqual(
      publicationAgents.flatMap((agent) =>
        publicationPlatforms.map((platform) => `${agent}|${platform}`),
      ),
    );
  });

  it("pins actions, validates exact digests, and records the immutable image contract (#7744)", () => {
    const workflow = readWorkflow("managed-images.yaml");
    const publisher = managedPublisher(workflow);
    const promoter = managedPromoter(workflow);
    const steps = publisher.steps ?? [];

    [...steps, ...(promoter.steps ?? [])]
      .filter((candidate) => candidate.uses && !candidate.uses.startsWith("./"))
      .forEach((action) => {
        expect(action.uses, action.name).toMatch(fullShaAction);
      });
    expect(step(publisher, "Checkout").with?.["persist-credentials"]).toBe(false);
    expect(step(publisher, "Checkout").with?.["fetch-depth"]).toBe(0);
    const restoreBase = step(publisher, "Restore exact base image contract");
    expect(restoreBase.run).toContain('base64 --decode > "$contract_root/contract.json"');
    expect(restoreBase.env?.OPENCLAW_CONTRACT_BASE64).toBe(
      "${{ inputs.openclaw-base-contract-base64 }}",
    );
    const canonicalBase = runManagedImageBaseRestore(
      restoreBase.run ?? "",
      Buffer.from("{}\n").toString("base64"),
    );
    expect(canonicalBase.status, canonicalBase.stderr).toBe(0);
    expect(canonicalBase.restored).toBe(true);
    const noncanonicalBase = runManagedImageBaseRestore(restoreBase.run ?? "", "TR==");
    expect(noncanonicalBase.status).not.toBe(0);
    expect(noncanonicalBase.restored).toBe(false);
    expect(noncanonicalBase.stderr).toContain(
      "exact base image producer output is not canonical base64",
    );
    expect(noncanonicalBase.stderr).not.toContain("TR==");

    const guard = step(publisher, "Validate production build args");
    const releaseIdentity = step(publisher, "Resolve managed image release identity");
    const validate = step(publisher, "Validate exact managed image before promotion");
    const evidence = step(publisher, "Capture exact managed image publication evidence");
    const dependencies = step(publisher, "Install managed-image publication harness dependencies");
    expect(dependencies.run).toContain("npm ci --ignore-scripts --no-audit --no-fund");
    expect(releaseIdentity.id).toBe("release");
    expect(releaseIdentity.env?.RELEASE).toBe(needsOutput("publication-identity", "release"));
    expect(releaseIdentity.run).toContain("managed image release identity does not match");
    expect(guard.run).toContain('--build-arg "TARGETARCH=${target_arch}"');
    expect(guard.run).toContain('scripts/check-production-build-args.sh "${build_args[@]}"');

    const base = step(publisher, "Validate exact base image contract");
    expect(base.run).toContain(".platformReferences[$platform]");
    expect(base.run).toContain('imagetools inspect "$platform_reference"');

    const contract = step(publisher, "Export validated managed image candidate");
    const contractMarkers = [
      "--arg baseReference",
      "--arg digest",
      "--arg platform",
      "--arg cohort",
      "--arg revision",
      "--argjson runAttempt",
      "--argjson runId",
      "contractVersion: 2",
      'phase: "candidate"',
      "--slurpfile publicationEvidence",
      "publicationEvidence: $publicationEvidence[0]",
      "https://slsa.dev/provenance/v1",
      "https://spdx.dev/Document",
    ];
    expect(contractMarkers.filter((marker) => contract.run?.includes(marker) !== true)).toEqual([]);
    expect(step(publisher, "Upload validated managed image candidate").with).toMatchObject({
      name: "managed-image-candidate-${{ github.run_id }}-${{ matrix.agent }}-${{ matrix.artifact_platform }}",
      path: "${{ runner.temp }}/managed-image-candidate/contract.json",
      "if-no-files-found": "error",
      overwrite: true,
      "retention-days": 1,
    });
    const validation = required(validate.run, "managed image validation script is missing");
    expect(validate.env?.RELEASE).toBe("${{ steps.release.outputs.value }}");
    expect(validation).toContain('release_label="$(');
    expect(validation).toContain('[ "$release_label" != "$RELEASE" ]');
    expect(validation.match(/docker run/g)).toHaveLength(2);
    expect(validation).toContain("run-managed-image-direct-e2e.ts");
    expect(validation).toContain("npx --no-install tsx");
    expect(validation).toContain('metadata.version("agent-client-protocol") != "0.9.0"');
    expect(validation).toContain("/usr/local/bin/hermes acp --check");
    expect(validation).toContain('if [ "$AGENT" = "langchain-deepagents-code" ]');
    expect(validation).toContain("scripts/checks/validate-dcode-runtime-contract.mts");
    expect(validation).toContain('--reference "$reference"');
    expect(validation).toContain('--platform "$PLATFORM"');
    expect(validation).toContain('--image "$reference"');
    expect(validation).toContain("printf 'local_id=%s\\n' \"$image_id\"");
    expect(validation).not.toContain("NEMOCLAW_STARTUP_PROFILE_B64");
    expect(validation).not.toContain("NEMOCLAW_CORPORATE_CA_B64");
    expect(validation).not.toContain(".Config.Entrypoint");
    expect(validation).not.toContain(".Config.Cmd");
    expect(evidence.run).toContain("verify-managed-image-publication-evidence.sh");
    expect(evidence.run).toContain('--reference "$REFERENCE"');
    expect(evidence.run).toContain('--digest "$DIGEST"');
    expect(evidence.run).toContain('--platform "$PLATFORM"');
    expect(evidence.run).toContain('--agent "$AGENT"');
    expect(evidence.run).toContain('--base-reference "$BASE_REFERENCE"');
    expect(evidence.run).toContain('--repository "$GITHUB_REPOSITORY"');
    expect(evidence.run).toContain('--revision "$GITHUB_SHA"');
    expect(evidence.run).toContain('--cohort "$COHORT"');
    expect(evidence.run).toContain('--run-id "$GITHUB_RUN_ID"');
    expect(evidence.run).toContain('--run-attempt "$GITHUB_RUN_ATTEMPT"');
    expect(steps.indexOf(dependencies)).toBeLessThan(steps.indexOf(validate));
    expect(steps.indexOf(validate)).toBeLessThan(steps.indexOf(evidence));
    expect(steps.indexOf(evidence)).toBeLessThan(steps.indexOf(contract));
  });

  it("cannot publish a public mutable alias from an individual agent lane (#7744)", () => {
    const workflow = readWorkflow("managed-images.yaml");
    const publisher = managedPublisher(workflow);
    const steps = publisher.steps ?? [];
    const source = steps.map((candidate) => candidate.run ?? "").join("\n");
    const contract = step(publisher, "Export validated managed image candidate");

    expect(publisher.strategy?.matrix?.include).toHaveLength(6);
    expect(steps.map((candidate) => candidate.name)).not.toContain(
      "Promote validated managed image aliases",
    );
    expect(source).not.toContain('aliases=("${IMAGE}:${GITHUB_SHA}")');
    expect(source).not.toContain("docker buildx imagetools create");
    expect(source).not.toMatch(/(?:^|\s)docker\s+(?:tag|push)\s/u);
    expect(contract.run).toContain('(has("aliases") | not)');
    expect(contract.run).not.toContain("aliases:");
  });

  it("binds non-PR OpenClaw publication to same-run reviewed audit evidence", () => {
    const workflow = readWorkflow("managed-images.yaml"),
      publisher = managedPublisher(workflow),
      action = readAction("publish-managed-image-digest"),
      source = JSON.stringify(workflow);
    const auditEvidence = step(publisher, "Prepare same-run mcporter audit evidence");
    expect(workflow.jobs?.["reviewed-npm-audit"]?.if).toBe("github.event_name != 'pull_request'");
    expect(publisher.needs).toEqual(["publication-identity", "reviewed-npm-audit"]);
    expect(
      [
        "Download same-run npm audit evidence",
        "Prepare same-run mcporter audit evidence",
        "mcporter-runtime.receipt.json",
        "mcporter-runtime.raw.json",
        "mcporter-runtime.policy.json",
        "nemoclaw-mcporter-audit-receipt",
        "nemoclaw-mcporter-audit-raw-report",
        "nemoclaw-mcporter-audit-policy-result",
        "NEMOCLAW_MCPORTER_AUDIT_RECEIPT_SHA256",
        "NEMOCLAW_MCPORTER_AUDIT_POLICY_RESULT_SHA256",
      ].filter((marker) => !source.includes(marker)),
    ).toEqual([]);
    expect(source).not.toContain("NEMOCLAW_MCPORTER_AUDIT_RAW_REPORT_SHA256");
    expect(auditEvidence.run).toContain('test -s "$policy"');
    expect(auditEvidence.run).toContain('test ! -L "$policy"');
    const actionSource = JSON.stringify(action);
    expect([
      actionSource.includes('"secret-files":{"description"'),
      actionSource.includes('"secret-files":"${{ inputs.secret-files }}"'),
    ]).toEqual([true, true]);
  });
  it("holds every alias behind the exact six-candidate aggregate barrier (#7744)", () => {
    const workflow = readWorkflow("managed-images.yaml");
    const identity = workflow.jobs?.["publication-identity"];
    const publisher = managedPublisher(workflow);
    const promoter = managedPromoter(workflow);
    const steps = promoter.steps ?? [];
    const restoreCandidates = step(promoter, "Restore all validated managed image candidates");
    const barrier = step(promoter, "Validate complete managed image candidate set");
    const revalidate = step(promoter, "Revalidate exact managed image publication evidence");
    const promotion = step(
      promoter,
      "Stage validated multi-platform managed image cohort and contracts",
    );
    const pointer = step(promoter, "Promote durable managed image cohort pointers");
    const durableUploads = steps.filter(
      (candidate) =>
        candidate.uses?.startsWith("actions/upload-artifact@") &&
        String(candidate.with?.name ?? "").startsWith("managed-image-"),
    );

    expect(identity?.outputs).toEqual({
      cohort: "${{ steps.identity.outputs.cohort }}",
      release: "${{ steps.release.outputs.value }}",
    });
    expect(publisher.needs).toEqual(["publication-identity", "reviewed-npm-audit"]);
    expect(publisher.outputs).toBeUndefined();
    expect(JSON.stringify(workflow)).not.toContain('rm -rf -- "$ANONYMOUS_CONFIG"');
    expect(publisher.steps?.map((candidate) => candidate.name)).not.toContain(
      "Export validated managed image candidate output",
    );
    expect(promoter.needs).toEqual(["publication-identity", "build-and-validate"]);
    expect(restoreCandidates).toMatchObject({
      uses: "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c",
      with: {
        pattern: "managed-image-candidate-${{ github.run_id }}-*",
        path: "${{ runner.temp }}/managed-image-candidates",
      },
    });
    expect(barrier.env?.PUBLICATION_COHORT).toBe(
      "${{ needs.publication-identity.outputs.cohort }}",
    );
    expect(barrier.run).toContain("expected exactly six managed image candidate artifacts");
    expect(barrier.run).toContain("managed image candidate producer attempt is invalid");
    expect(barrier.run).toContain('expected_attempts+=("$expected_attempt")');
    expect(barrier.run).toContain("length == 6");
    expect(barrier.run).toContain('([.[].platform] | sort) == ["linux/amd64", "linux/arm64"]');
    expect(barrier.run).toContain("([.[].reference] | unique | length) == 6");
    expect(barrier.run).toContain("([.[].baseReference] | unique | length) == 6");
    expect(barrier.run).toContain("publicationEvidence.workloadDescriptor.digest");
    expect(barrier.run).toContain("publicationEvidence.attestations.manifestDescriptor.digest");
    expect(barrier.run).toContain("https://slsa.dev/provenance/v1");
    expect(barrier.run).toContain("https://in-toto.io/Statement/v1");
    expect(barrier.run).toContain("publicationEvidence.attestations.slsa.statement");
    expect(barrier.run).toContain("publicationEvidence.attestations.spdx.statement");
    expect(barrier.run).toContain("https://spdx.dev/Document");
    expect(barrier.run).not.toContain("docker buildx imagetools create");
    expect(revalidate.run).toContain("verify-managed-image-publication-evidence.sh");
    expect(revalidate.run).toContain('--base-reference "$base_reference"');
    expect(revalidate.run).toContain('--run-attempt "$run_attempt"');
    expect(revalidate.run).toContain("registry publication evidence changed");
    expect(steps.indexOf(barrier)).toBeLessThan(steps.indexOf(promotion));
    expect(steps.indexOf(revalidate)).toBeLessThan(steps.indexOf(promotion));
    expect(durableUploads.map((upload) => upload.with)).toEqual([
      {
        name: "managed-image-cohort-${{ github.run_id }}-${{ github.run_attempt }}",
        path: "${{ runner.temp }}/managed-image-contracts/cohort.json",
        "if-no-files-found": "error",
        "retention-days": 90,
      },
      ...publicationAgents.flatMap((agent) =>
        publicationPlatforms.map((platform) => ({
          name:
            "managed-image-${{ github.run_id }}-${{ github.run_attempt }}-" +
            `${agent}-${platform.replaceAll("/", "-")}`,
          path: `\${{ runner.temp }}/managed-image-contracts/${agent}/${platform.replaceAll("/", "-")}/contract.json`,
          "if-no-files-found": "error",
          "retention-days": 90,
        })),
      ),
    ]);
    durableUploads.forEach((upload) => {
      expect(steps.indexOf(promotion)).toBeLessThan(steps.indexOf(upload));
      expect(steps.indexOf(upload)).toBeLessThan(steps.indexOf(pointer));
    });

    expect(promotion.run).toContain("for agent in openclaw hermes langchain-deepagents-code");
    expect(promotion.run).toContain('--metadata-file "$cohort_metadata"');
    expect(promotion.run).toContain('"${descriptor_args[@]}"');
    expect(promotion.run).toContain('cmp -s "$expected_descriptors" "$actual_descriptors"');
    expect(promotion.run).toContain(') == ["linux/amd64", "linux/arm64"]');
    expect(promotion.run).toContain("shipped_agents=(openclaw hermes langchain-deepagents-code)");
    expect(promotion.run).toContain(
      'aliases+=("$(jq -r \'.image\' <<<"$cohort_manifest"):${GITHUB_SHA}")',
    );
    expect(promotion.run).not.toContain('imagetools create "${consumer_tag_args[@]}"');
    expect(pointer.run).toContain("shipped_agents=(openclaw hermes langchain-deepagents-code)");
    expect(pointer.run).toContain(
      'exact_reference="$(jq -er --arg agent "$agent" \'.agents[$agent].reference\'',
    );
    expect(pointer.run).toContain('imagetools create "${consumer_tag_args[@]}" "$exact_reference"');
    expect(pointer.run).toContain('cmp -s "$exact_raw" "$alias_raw"');
    expect(pointer.run).not.toContain("$openclaw_alias");
    expect(promotion.run).not.toContain(":latest");
  });

  it("fails the barrier before alias code when either architecture is absent (#7744)", () => {
    const promoter = managedPromoter(readWorkflow("managed-images.yaml"));
    const barrier = step(promoter, "Validate complete managed image candidate set");
    const promotion = step(
      promoter,
      "Stage validated multi-platform managed image cohort and contracts",
    );
    const result = runPublicationBarrier(
      barrier.run ?? "",
      (candidates) => candidates.slice(0, -1),
      promotion.run,
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("expected exactly six managed image candidate artifacts");
    expect(result.dockerCalls).toEqual([]);
    expect(barrier.run).not.toContain("imagetools create");
  });

  it("fails the barrier before alias code on a duplicated architecture (#7744)", () => {
    const promoter = managedPromoter(readWorkflow("managed-images.yaml"));
    const barrier = step(promoter, "Validate complete managed image candidate set");
    const promotion = step(
      promoter,
      "Stage validated multi-platform managed image cohort and contracts",
    );
    const result = runPublicationBarrier(
      barrier.run ?? "",
      (candidates) =>
        candidates.map((candidate) =>
          candidate.artifact === "managed-image-candidate-7744-openclaw-linux-arm64"
            ? {
                ...candidate,
                contract: { ...candidate.contract, platform: "linux/amd64" },
              }
            : candidate,
        ),
      promotion.run,
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("candidate artifact identity is invalid");
    expect(result.dockerCalls).toEqual([]);
    expect(barrier.run).not.toContain("imagetools create");
  });

  it("fails the barrier before alias code on a mixed-run cohort (#7744)", () => {
    const promoter = managedPromoter(readWorkflow("managed-images.yaml"));
    const barrier = step(promoter, "Validate complete managed image candidate set");
    const promotion = step(
      promoter,
      "Stage validated multi-platform managed image cohort and contracts",
    );
    const result = runPublicationBarrier(
      barrier.run ?? "",
      (candidates) =>
        candidates.map((candidate, index) =>
          index === 0
            ? {
                ...candidate,
                contract: {
                  ...candidate.contract,
                  source: {
                    ...(candidate.contract.source as Record<string, unknown>),
                    revision: "b".repeat(40),
                  },
                },
              }
            : candidate,
        ),
      promotion.run,
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "complete managed image candidate set failed closed validation",
    );
    expect(result.dockerCalls).toEqual([]);
    expect(barrier.run).not.toContain("imagetools create");
  });

  it("fails closed before alias code when a candidate omits real SPDX evidence", () => {
    const promoter = managedPromoter(readWorkflow("managed-images.yaml"));
    const barrier = step(promoter, "Validate complete managed image candidate set");
    const promotion = step(
      promoter,
      "Stage validated multi-platform managed image cohort and contracts",
    );
    const result = runPublicationBarrier(
      barrier.run ?? "",
      (candidates) => {
        const candidate = candidates[0]!;
        const contract = structuredClone(candidate.contract);
        const evidence = contract.publicationEvidence as Record<string, unknown>;
        const attestations = evidence.attestations as Record<string, unknown>;
        delete attestations.spdx;
        return [{ ...candidate, contract }, ...candidates.slice(1)];
      },
      promotion.run,
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "complete managed image candidate set failed closed validation",
    );
    expect(result.dockerCalls).toEqual([]);
  });

  it("fails closed before alias code on mixed workload and attestation descriptors", () => {
    const promoter = managedPromoter(readWorkflow("managed-images.yaml"));
    const barrier = step(promoter, "Validate complete managed image candidate set");
    const promotion = step(
      promoter,
      "Stage validated multi-platform managed image cohort and contracts",
    );
    const result = runPublicationBarrier(
      barrier.run ?? "",
      (candidates) => {
        const candidate = candidates[0]!;
        const contract = structuredClone(candidate.contract);
        const evidence = contract.publicationEvidence as Record<string, unknown>;
        const attestations = evidence.attestations as Record<string, unknown>;
        const manifest = attestations.manifestDescriptor as Record<string, unknown>;
        const annotations = manifest.annotations as Record<string, unknown>;
        annotations["vnd.docker.reference.digest"] = `sha256:${"f".repeat(64)}`;
        return [{ ...candidate, contract }, ...candidates.slice(1)];
      },
      promotion.run,
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "complete managed image candidate set failed closed validation",
    );
    expect(result.dockerCalls).toEqual([]);
  });

  it("accepts one exact candidate for every agent and architecture (#7744)", () => {
    const barrier = step(
      managedPromoter(readWorkflow("managed-images.yaml")),
      "Validate complete managed image candidate set",
    );

    expect(runPublicationBarrier(barrier.run ?? "").status).toBe(0);
    const mixedAttempts = runPublicationBarrier(
      barrier.run ?? "",
      reuseOpenclawAmd64FromAttemptOne,
      "",
      {
        publicationCohort: "ghrun-7744-1",
      },
    );
    expect(mixedAttempts.status, mixedAttempts.stderr).toBe(0);
    const futureCohort = runPublicationBarrier(barrier.run ?? "", (value) => value, "", {
      publicationCohort: "ghrun-7744-3",
    });
    expect(futureCohort.status).not.toBe(0);
    expect(futureCohort.stderr).toContain("publication cohort is invalid");
    expect(futureCohort.dockerCalls).toEqual([]);
    const wrongRunCohort = runPublicationBarrier(barrier.run ?? "", (value) => value, "", {
      publicationCohort: "ghrun-8877-1",
    });
    expect(wrongRunCohort.status).not.toBe(0);
    expect(wrongRunCohort.stderr).toContain("publication cohort is invalid");
    expect(wrongRunCohort.dockerCalls).toEqual([]);
  });

  it.each([0, 3])("rejects producer attempt %s without publishing aliases", (producerAttempt) => {
    const barrier = step(
      managedPromoter(readWorkflow("managed-images.yaml")),
      "Validate complete managed image candidate set",
    );
    const invalidAttempt = runPublicationBarrier(barrier.run ?? "", (candidates) => {
      const candidate = candidates[0]!;
      return [
        {
          ...candidate,
          contract: {
            ...candidate.contract,
            run: { id: 7744, attempt: producerAttempt },
          },
        },
        ...candidates.slice(1),
      ];
    });

    expect(invalidAttempt.status).not.toBe(0);
    expect(invalidAttempt.stderr).toContain("candidate producer attempt is invalid");
    expect(invalidAttempt.dockerCalls).toEqual([]);
  });
});
