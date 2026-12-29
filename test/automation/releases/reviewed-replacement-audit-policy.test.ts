// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseAuditConfig,
  reviewedLockedGraphExceptionFile,
  selectReviewedLockedGraphIdentity,
} from "../../../scripts/audit-reviewed-npm-graph.mts";
import {
  evaluateAuditPolicy,
  parseAuditExceptionRegistry,
  readAuditExceptionRegistry,
} from "../../../scripts/lib/reviewed-npm-audit.mts";

const repo = path.resolve(import.meta.dirname, "../../..");
const configPath = path.join(repo, "ci/reviewed-npm-audit.json");
const config = parseAuditConfig(fs.readFileSync(configPath, "utf8"));
const graph = config.lockedGraphs.find(({ id }) => id === "openclaw-runtime")!;
const fallback = path.join(repo, config.exceptionFile);
const replacementPolicy = path.join(repo, "ci/npm-audit-exceptions-tar8.json");
const futureLock = "reviewed replacement lock fixture";
const reviewed = {
  ...graph,
  replacement: {
    ...graph.replacement!,
    lockSha256: createHash("sha256").update(futureLock).digest("hex"),
  },
};
let root: string;
let lockfile: string;
const graphIds = [
  "openclaw-runtime",
  "openclaw-migration-2026.9.5-runtime",
  "openclaw-migration-2026.9.7-runtime",
];
function schemaFixture() {
  const identity = {
    label: "Synthetic reviewed package",
    packageSpec: "fixture@1.0.0",
    integrity: "sha512-" + "A".repeat(86) + "==",
    tarballUrl: "https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz",
  };
  return {
    schemaVersion: 2,
    npmVersion: "12.0.2",
    npmIntegrity: identity.integrity,
    npmArchiveSha256: "a".repeat(64),
    registryOrigin: "https://registry.npmjs.org/",
    severityThreshold: "high",
    archiveGraphId: "fixture-archive",
    archiveTarVersion: "8.1.0",
    archivePackages: [],
    exceptionFile: "ci/fixture-exceptions.json",
    sourceNestedShrinkwrapPackages: [],
    sourceRegistryPackagesWithoutIntegrity: [],
    sourceRegistryPackage: { ...identity, artifactName: "fixture-1.0.0.tgz" },
    lockedGraphs: [
      {
        ...identity,
        id: "fixture-runtime",
        directory: "fixture",
        lockSha256: "b".repeat(64),
        replacement: {
          ...identity,
          lockSha256: "c".repeat(64),
          exceptionFile: "ci/fixture-replacement-exceptions.json" as unknown,
        },
      },
    ],
  };
}
function originalPolicyFixture() {
  const source = JSON.stringify({
    schemaVersion: 1,
    exceptions: [
      {
        graph: "openclaw-runtime",
        package: "tar",
        installedVersion: "7.5.22",
        advisory: "GHSA-aaaa-bbbb-cccc",
        severity: "high",
        decision: "not-affected",
        owner: "@NVIDIA/nemoclaw-maintainer",
        trackingIssue: "https://github.com/NVIDIA/NemoClaw/issues/14974",
        expires: "2026-12-29",
        rationale: "Synthetic policy for the prior tar graph.",
      },
    ],
  });
  return {
    policy: parseAuditExceptionRegistry(source, new Date("2026-12-03T00:00:00Z")),
    sha256: createHash("sha256").update(source).digest("hex"),
  };
}
const cleanReport = {
  vulnerabilities: {},
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "reviewed-replacement-policy-"));
  lockfile = path.join(root, "package-lock.json");
  fs.writeFileSync(lockfile, futureLock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("reviewed replacement audit policy", () => {
  it.each(graphIds)("keeps the primary %s identity on the original exception policy", (id) => {
    const primaryLock = "synthetic primary lock";
    fs.writeFileSync(lockfile, primaryLock);
    const current = config.lockedGraphs.find((entry) => entry.id === id)!;
    const identity = selectReviewedLockedGraphIdentity(lockfile, {
      ...current,
      lockSha256: createHash("sha256").update(primaryLock).digest("hex"),
    });
    expect(reviewedLockedGraphExceptionFile(identity, fallback)).toBe(fallback);
  });

  it.each(graphIds)("selects the %s replacement policy only for the admitted digest", (id) => {
    const current = config.lockedGraphs.find((entry) => entry.id === id)!;
    const selectedGraph = {
      ...current,
      replacement: { ...current.replacement!, lockSha256: reviewed.replacement.lockSha256 },
    };
    const identity = selectReviewedLockedGraphIdentity(lockfile, selectedGraph);
    expect(reviewedLockedGraphExceptionFile(identity, fallback)).toBe(replacementPolicy);
    fs.appendFileSync(lockfile, "drift");
    expect(() => selectReviewedLockedGraphIdentity(lockfile, selectedGraph)).toThrow(
      "SHA-256 mismatch",
    );
  });

  it("loads the policy from the trusted checkout even when a target policy exists", () => {
    vi.stubEnv("NEMOCLAW_REVIEWED_NPM_AUDIT_TARGET_ROOT", root);
    fs.mkdirSync(path.join(root, "ci"));
    fs.writeFileSync(
      path.join(root, "ci/npm-audit-exceptions-tar8.json"),
      "untrusted target policy",
    );
    const identity = selectReviewedLockedGraphIdentity(lockfile, reviewed);
    const selected = reviewedLockedGraphExceptionFile(identity, fallback);
    expect(selected).toBe(replacementPolicy);
    expect(readAuditExceptionRegistry(selected).sha256).toBe(
      createHash("sha256").update(fs.readFileSync(replacementPolicy)).digest("hex"),
    );
  });

  it.each(["../ci/npm-audit-exceptions-tar8.json", "/tmp/npm-audit-exceptions-tar8.json"])(
    "rejects an exception policy outside the trusted checkout: %s",
    (exceptionFile) => {
      expect(() =>
        reviewedLockedGraphExceptionFile({ ...reviewed.replacement, exceptionFile }, fallback),
      ).toThrow();
    },
  );

  it.each([null, 1, {}, [], ""].map((value) => [value]))(
    "rejects a malformed replacement policy path: %j",
    (value) => {
      const malformed = schemaFixture();
      expect(() => parseAuditConfig(JSON.stringify(malformed))).not.toThrow();
      malformed.lockedGraphs[0].replacement.exceptionFile = value;
      expect(() => parseAuditConfig(JSON.stringify(malformed))).toThrow("is invalid");
    },
  );

  it("keeps unused exceptions rejected and accepts a clean replacement graph without exceptions", () => {
    const original = originalPolicyFixture();
    expect(() =>
      evaluateAuditPolicy({
        directory: root,
        exceptionPolicy: original.policy,
        exceptionPolicySha256: original.sha256,
        graph: graph.id,
        report: cleanReport,
        threshold: "high",
      }),
    ).toThrow("unused npm audit exceptions");
    const identity = selectReviewedLockedGraphIdentity(lockfile, reviewed);
    const selected = readAuditExceptionRegistry(
      reviewedLockedGraphExceptionFile(identity, fallback),
    );
    expect(
      evaluateAuditPolicy({
        directory: root,
        exceptionPolicy: selected.policy,
        exceptionPolicySha256: selected.sha256,
        graph: "openclaw-migration-2026.9.5-runtime",
        report: cleanReport,
        threshold: "high",
      }),
    ).toMatchObject({ status: "clean", acceptedAdvisories: [], unacceptedBlockingAdvisories: [] });
  });

  it("rejects a new blocking advisory under the replacement policy", () => {
    const tar = path.join(root, "node_modules/tar");
    fs.mkdirSync(tar, { recursive: true });
    fs.writeFileSync(
      path.join(tar, "package.json"),
      JSON.stringify({ name: "tar", version: "8.1.0" }),
    );
    const identity = selectReviewedLockedGraphIdentity(lockfile, reviewed);
    const selected = readAuditExceptionRegistry(
      reviewedLockedGraphExceptionFile(identity, fallback),
    );
    const result = evaluateAuditPolicy({
      directory: root,
      exceptionPolicy: selected.policy,
      exceptionPolicySha256: selected.sha256,
      graph: "openclaw-migration-2026.9.5-runtime",
      report: {
        vulnerabilities: {
          tar: {
            severity: "high",
            nodes: ["node_modules/tar"],
            via: [
              {
                url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
                severity: "high",
                range: ">=8.0.0",
              },
            ],
          },
        },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
      },
      threshold: "high",
    });
    expect(result.status).toBe("blocked");
    expect(result.acceptedAdvisories).toEqual([]);
    expect(result.unacceptedBlockingAdvisories).toEqual([
      {
        advisory: "GHSA-aaaa-bbbb-cccc",
        package: "tar",
        installedVersion: "8.1.0",
        severity: "high",
      },
    ]);
  });

  it("retains acceptance of the current tar 7 graph's reviewed advisories", () => {
    const tar = path.join(root, "node_modules/tar");
    fs.mkdirSync(tar, { recursive: true });
    fs.writeFileSync(
      path.join(tar, "package.json"),
      JSON.stringify({ name: "tar", version: "7.5.22" }),
    );
    const original = originalPolicyFixture();
    const entries = original.policy.exceptions.filter((entry) => entry.graph === graph.id);
    const result = evaluateAuditPolicy({
      directory: root,
      exceptionPolicy: original.policy,
      exceptionPolicySha256: original.sha256,
      graph: graph.id,
      report: {
        vulnerabilities: {
          tar: {
            severity: "high",
            nodes: ["node_modules/tar"],
            via: entries.map((entry) => ({
              url: "https://github.com/advisories/" + entry.advisory,
              severity: entry.severity,
              range: "<8.0.0",
            })),
          },
        },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
      },
      threshold: "high",
    });
    expect(result.status).toBe("accepted-exceptions");
    expect(result.acceptedAdvisories).toEqual(["GHSA-aaaa-bbbb-cccc"]);
    expect(result.unacceptedBlockingAdvisories).toEqual([]);
  });
});
