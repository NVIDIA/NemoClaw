// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  publicationAgents,
  publicationPlatforms,
  reuseOpenclawAmd64FromAttemptOne,
  runManagedImagePromotion,
} from "../../helpers/managed-image-publication-barrier";
import {
  managedPromoter,
  readWorkflow,
  required,
  step,
} from "../../helpers/managed-image-publication-workflow";
import { validateManagedImageCohort } from "../../../tools/e2e/managed-image-cohort-contract.mts";

const revision = "a".repeat(40);
const runAttempt = 2;
const runId = 7744;

function workloadReference(agent: string, digestSuffix: string): string {
  return `ghcr.io/nvidia/nemoclaw/${agent}-sandbox@sha256:${digestSuffix.padStart(64, "0")}`;
}

const expectedImages = {
  openclaw: {
    "linux/amd64": workloadReference("openclaw", "28"),
    "linux/arm64": workloadReference("openclaw", "29"),
  },
  hermes: {
    "linux/amd64": workloadReference("hermes", "2a"),
    "linux/arm64": workloadReference("hermes", "2b"),
  },
  "langchain-deepagents-code": {
    "linux/amd64": workloadReference("langchain-deepagents-code", "2c"),
    "linux/arm64": workloadReference("langchain-deepagents-code", "2d"),
  },
};

function expectedReceipt(cohort: string, receiptAttempt: number): Record<string, unknown> {
  return {
    kind: "nemoclaw-managed-image-cohort-receipt-v1",
    cohort,
    revision,
    runAttempt: receiptAttempt,
    runId,
    images: expectedImages,
  };
}

describe("managed-image publication promotion", () => {
  it("stages all multi-platform cohort aliases before moving the shipped root pointers (#7744, #11228, #11341)", () => {
    const promotion = required(
      step(
        managedPromoter(readWorkflow("managed-images.yaml")),
        "Stage validated multi-platform managed image cohort and contracts",
      ).run,
      "managed image promotion script is missing",
    );
    const pointer = required(
      step(
        managedPromoter(readWorkflow("managed-images.yaml")),
        "Promote durable managed image cohort pointers",
      ).run,
      "managed image pointer script is missing",
    );
    const cohort = "ghrun-7744-2";

    const failed = runManagedImagePromotion(promotion, "langchain-deepagents-code");
    const failedCalls = failed.calls.join("\n");
    expect(failed.status, failed.stderr).toBe(91);
    expect(failedCalls).toContain(`hermes-sandbox:cohort-${cohort}`);
    expect(failedCalls).toContain(`langchain-deepagents-code-sandbox:cohort-${cohort}`);
    expect(failedCalls).toContain(`openclaw-sandbox:cohort-${cohort}`);
    expect(failedCalls).not.toContain(`openclaw-sandbox:${revision}`);
    expect(failedCalls).not.toContain(`hermes-sandbox:${revision}`);
    expect(failedCalls).not.toContain(`langchain-deepagents-code-sandbox:${revision}`);

    const accepted = runManagedImagePromotion(promotion, "", pointer);
    const acceptedCalls = accepted.calls.join("\n");
    expect(accepted.status, accepted.stderr).toBe(0);
    const cohortAgents = (accepted.cohortContract?.agents ?? {}) as Record<
      string,
      { reference?: string }
    >;
    const expectedPullCalls = publicationAgents.flatMap((agent) => {
      const reference = cohortAgents[agent]?.reference;
      expect(reference).toMatch(/^ghcr\.io\/nvidia\/nemoclaw\/.+@sha256:[0-9a-f]{64}$/u);
      return publicationPlatforms.map((platform) => `pull --platform ${platform} ${reference}`);
    });
    const lastCohortStage = Math.max(
      acceptedCalls.lastIndexOf(`hermes-sandbox:cohort-${cohort}`),
      acceptedCalls.lastIndexOf(`langchain-deepagents-code-sandbox:cohort-${cohort}`),
      acceptedCalls.lastIndexOf(`openclaw-sandbox:cohort-${cohort}`),
    );
    const rootPointer = acceptedCalls.indexOf(`openclaw-sandbox:${revision}`);
    const hermesPointer = acceptedCalls.indexOf(`hermes-sandbox:${revision}`);
    const dcodePointer = acceptedCalls.indexOf(`langchain-deepagents-code-sandbox:${revision}`);

    expect(accepted.calls.filter((call) => call.startsWith("pull ")).sort()).toEqual(
      expectedPullCalls.sort(),
    );
    expectedPullCalls.forEach((pull) => {
      const index = accepted.calls.indexOf(pull);
      const reference = pull.match(/^pull --platform linux\/(?:amd64|arm64) (.+)$/u)?.[1];
      expect(reference).toBeDefined();
      expect(index).toBeGreaterThanOrEqual(0);
      expect(accepted.calls[index + 1]).toBe(`image rm ${reference}`);
    });
    expect(lastCohortStage).toBeGreaterThanOrEqual(0);
    expect(rootPointer).toBeGreaterThan(lastCohortStage);
    // Every shipped agent's root pointer moves only after all cohort aliases
    // stage: Hermes per #11228, Deep Agents Code per #11341.
    expect(hermesPointer).toBeGreaterThan(lastCohortStage);
    expect(dcodePointer).toBeGreaterThan(lastCohortStage);
    expect(Object.keys(accepted.platformContracts).sort()).toEqual(
      publicationAgents
        .flatMap((agent) => publicationPlatforms.map((platform) => `${agent}|${platform}`))
        .sort(),
    );
    expect(accepted.cohortContract).toMatchObject({
      contractVersion: 2,
      cohort,
      platforms: ["linux/amd64", "linux/arm64"],
      agents: {
        openclaw: expect.objectContaining({
          descriptor: expect.objectContaining({
            mediaType: "application/vnd.oci.image.index.v1+json",
            digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
          }),
          platforms: expect.objectContaining({
            "linux/amd64": expect.objectContaining({
              publicationEvidence: expect.objectContaining({
                workloadDescriptor: expect.any(Object),
                attestations: expect.any(Object),
              }),
            }),
            "linux/arm64": expect.any(Object),
          }),
        }),
        hermes: expect.any(Object),
        "langchain-deepagents-code": expect.any(Object),
      },
    });
    expect(
      validateManagedImageCohort(accepted.cohortContract, {
        revision,
        runAttempt,
        runId,
      }),
    ).toEqual(expectedReceipt(cohort, runAttempt));

    const reusedKey = "openclaw|linux/amd64";
    const mixedPromotion = runManagedImagePromotion(promotion, "", "", {
      mutate: reuseOpenclawAmd64FromAttemptOne,
      publicationCohort: "ghrun-7744-1",
    });
    expect(mixedPromotion.status, mixedPromotion.stderr).toBe(0);
    expect(mixedPromotion.platformContracts[reusedKey]?.run).toEqual({ id: 7744, attempt: 1 });
    expect(
      validateManagedImageCohort(mixedPromotion.cohortContract, {
        revision,
        runAttempt,
        runId,
      }),
    ).toEqual(expectedReceipt("ghrun-7744-1", 1));
  });

  it("publishes the Deep Agents release alias with the exact cohort bytes after staging (#11341)", () => {
    const workflow = managedPromoter(readWorkflow("managed-images.yaml"));
    const promotion = required(
      step(workflow, "Stage validated multi-platform managed image cohort and contracts").run,
      "managed image promotion script is missing",
    );
    const pointer = required(
      step(workflow, "Promote durable managed image cohort pointers").run,
      "managed image pointer script is missing",
    );
    const releaseTag = "v0.1.0";
    const released = runManagedImagePromotion(promotion, "", pointer, { releaseTag });
    expect(released.status, released.stderr).toBe(0);

    const image = "ghcr.io/nvidia/nemoclaw/langchain-deepagents-code-sandbox";
    const alias = `${image}:${releaseTag}`;
    const agent = required(
      (released.cohortContract?.agents as Record<string, { reference: string; digest: string }>)[
        "langchain-deepagents-code"
      ],
      "Deep Agents cohort reference is missing",
    );
    const pointerCall = `buildx imagetools create --tag ${image}:${revision} --tag ${alias} ${agent.reference}`;
    const lastCohortStage = Math.max(
      ...publicationAgents.map((name) =>
        released.calls.findIndex((call) =>
          call.startsWith(
            `buildx imagetools create --tag ghcr.io/nvidia/nemoclaw/${name}-sandbox:cohort-`,
          ),
        ),
      ),
    );
    expect(lastCohortStage).toBeGreaterThanOrEqual(0);
    expect(released.calls.indexOf(pointerCall)).toBeGreaterThan(lastCohortStage);
    expect(released.calls).toContain(`buildx imagetools inspect ${alias} --raw`);
    const aliasBytes = required(released.aliasBytes[alias], "Deep Agents release alias is missing");
    expect(`sha256:${createHash("sha256").update(aliasBytes).digest("hex")}`).toBe(agent.digest);
    expect(released.cohortContract?.source).toMatchObject({
      release: releaseTag,
    });
  });

  it("rejects promotion when a candidate names another workflow run", () => {
    const promotion = required(
      step(
        managedPromoter(readWorkflow("managed-images.yaml")),
        "Stage validated multi-platform managed image cohort and contracts",
      ).run,
      "managed image promotion script is missing",
    );
    const foreignRunPromotion = runManagedImagePromotion(promotion, "", "", {
      mutate: (candidates) => {
        const candidate = candidates[0]!;
        const contract = structuredClone(candidate.contract);
        (contract.run as Record<string, unknown>).id = 8877;
        return [{ ...candidate, contract }, ...candidates.slice(1)];
      },
    });

    expect(foreignRunPromotion.status).not.toBe(0);
    expect(foreignRunPromotion.stderr).toContain(
      "staged multi-platform cohort failed exact validation",
    );
    expect(foreignRunPromotion.cohortContract).toBeNull();
  });

  it("rejects a successful pointer command that leaves stale alias bytes", () => {
    const workflow = managedPromoter(readWorkflow("managed-images.yaml"));
    const promotion = required(
      step(workflow, "Stage validated multi-platform managed image cohort and contracts").run,
      "managed image promotion script is missing",
    );
    const pointer = required(
      step(workflow, "Promote durable managed image cohort pointers").run,
      "managed image pointer script is missing",
    );

    const stalePointer = runManagedImagePromotion(promotion, "", pointer, {
      retainStalePointerAliases: true,
    });

    expect(stalePointer.status).not.toBe(0);
    expect(stalePointer.stderr).toContain("cohort pointer is not exact");
  });

  it.each([
    {
      label: "staged cohort alias",
      referencePattern: "openclaw-sandbox:cohort-ghrun-7744-2",
    },
    {
      label: "staged exact cohort digest",
      referencePattern: "openclaw-sandbox@sha256:",
    },
    {
      label: "final shipped pointer alias",
      referencePattern: `openclaw-sandbox:${revision}`,
    },
  ])(
    "recovers when post-push readback of the $label transiently returns not found",
    ({ referencePattern }) => {
      const workflow = managedPromoter(readWorkflow("managed-images.yaml"));
      const promotion = required(
        step(workflow, "Stage validated multi-platform managed image cohort and contracts").run,
        "managed image promotion script is missing",
      );
      const pointer = required(
        step(workflow, "Promote durable managed image cohort pointers").run,
        "managed image pointer script is missing",
      );

      const recovered = runManagedImagePromotion(promotion, "", pointer, {
        inspectFault: {
          referencePattern,
          failures: 2,
        },
      });

      expect(recovered.status, recovered.stderr).toBe(0);
      expect(recovered.stderr).toContain("Post-push manifest readback recovered");
      expect(
        recovered.calls.filter(
          (call) => call.includes(referencePattern) && call.startsWith("buildx imagetools inspect"),
        ).length,
      ).toBeGreaterThanOrEqual(3);
      expect(
        validateManagedImageCohort(recovered.cohortContract, {
          revision,
          runAttempt,
          runId,
        }),
      ).toEqual(expectedReceipt("ghrun-7744-2", runAttempt));
      const openclawAlias = `ghcr.io/nvidia/nemoclaw/openclaw-sandbox:${revision}`;
      const openclawCohort = required(
        (recovered.cohortContract?.agents as Record<string, { digest: string }>).openclaw,
        "OpenClaw cohort entry is missing",
      );
      const aliasBytes = required(
        recovered.aliasBytes[openclawAlias],
        "OpenClaw pointer alias is missing",
      );
      expect(`sha256:${createHash("sha256").update(aliasBytes).digest("hex")}`).toBe(
        openclawCohort.digest,
      );
    },
  );

  it("fails immediately without retrying when staged cohort readback hits an authorization error", () => {
    const workflow = managedPromoter(readWorkflow("managed-images.yaml"));
    const promotion = required(
      step(workflow, "Stage validated multi-platform managed image cohort and contracts").run,
      "managed image promotion script is missing",
    );
    const pointer = required(
      step(workflow, "Promote durable managed image cohort pointers").run,
      "managed image pointer script is missing",
    );
    const cohortAlias = "ghcr.io/nvidia/nemoclaw/openclaw-sandbox:cohort-ghrun-7744-2";

    const denied = runManagedImagePromotion(promotion, "", pointer, {
      inspectFault: {
        referencePattern: cohortAlias,
        failures: 3,
        stderr: "ERROR: failed to authorize: token request returned 403 Forbidden",
      },
    });

    expect(denied.status).toBe(1);
    expect(denied.stderr).toContain("failed without retry");
    expect(
      denied.calls.filter((call) => call === `buildx imagetools inspect ${cohortAlias} --raw`),
    ).toHaveLength(1);
    expect(denied.calls.join("\n")).not.toContain(`openclaw-sandbox:${revision}`);
  });

  it("stops before moving shipped pointers when staged cohort readback stays not found", () => {
    const workflow = managedPromoter(readWorkflow("managed-images.yaml"));
    const promotion = required(
      step(workflow, "Stage validated multi-platform managed image cohort and contracts").run,
      "managed image promotion script is missing",
    );
    const pointer = required(
      step(workflow, "Promote durable managed image cohort pointers").run,
      "managed image pointer script is missing",
    );
    const cohortAlias = "ghcr.io/nvidia/nemoclaw/openclaw-sandbox:cohort-ghrun-7744-2";

    const exhausted = runManagedImagePromotion(promotion, "", pointer, {
      inspectFault: {
        referencePattern: cohortAlias,
        failures: 8,
      },
    });

    expect(exhausted.status).toBe(1);
    expect(exhausted.stderr).toContain("remained not found");
    expect(exhausted.stderr).toContain("after 8 attempts");
    expect(
      exhausted.calls.filter((call) => call === `buildx imagetools inspect ${cohortAlias} --raw`),
    ).toHaveLength(8);
    expect(exhausted.cohortContract).toBeNull();
    expect(exhausted.calls.join("\n")).not.toContain(`openclaw-sandbox:${revision}`);
  });

  it("reserves enough promote job timeout headroom for worst-case release readback backoff", () => {
    const workflow = managedPromoter(readWorkflow("managed-images.yaml"));
    const promotion = required(
      step(workflow, "Stage validated multi-platform managed image cohort and contracts").run,
      "managed image promotion script is missing",
    );
    const pointer = required(
      step(workflow, "Promote durable managed image cohort pointers").run,
      "managed image pointer script is missing",
    );
    const promoteTimeoutMinutes = required(
      workflow["timeout-minutes"],
      "promote job timeout-minutes is missing",
    );

    const worstCaseRelease = runManagedImagePromotion(promotion, "", pointer, {
      releaseTag: "v0.1.0",
      inspectFault: {
        referencePattern: "ghcr.io/nvidia/nemoclaw/",
        failures: 7,
      },
    });

    expect(worstCaseRelease.status, worstCaseRelease.stderr).toBe(0);
    // 3 agents x (staged alias + staged exact digest + pre-pointer exact digest + SHA alias + release alias) = 15 readbacks x 120s backoff
    expect(worstCaseRelease.sleepSeconds).toBe(15 * 120);
    // Keep at least 15 minutes of headroom beyond worst-case sequential retry backoff for validation, pulls, and uploads.
    expect(promoteTimeoutMinutes * 60).toBeGreaterThanOrEqual(
      worstCaseRelease.sleepSeconds + 15 * 60,
    );
  });
});
