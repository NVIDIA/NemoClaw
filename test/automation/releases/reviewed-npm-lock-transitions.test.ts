// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseAuditConfig,
  selectReviewedLockedGraphIdentity,
} from "../../../scripts/audit-reviewed-npm-graph.mts";
import { verifyReviewedNpmLock } from "../../../scripts/lib/reviewed-npm-archive.mts";
import { reviewedLockedGraphSha256s } from "../../../scripts/lib/npm-audit-receipt.mts";

const artifact = {
  label: "Fixture runtime",
  packageSpec: "fixture-runtime@1.0.0",
  integrity: "sha512-" + Buffer.alloc(64, 1).toString("base64"),
  tarballUrl: "https://registry.npmjs.org/fixture-runtime/-/fixture-runtime-1.0.0.tgz",
};

function lockBytes(dependencyVersion: string): string {
  return JSON.stringify({
    name: "transition-fixture",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { "fixture-runtime": "1.0.0" } },
      "node_modules/fixture-runtime": {
        version: "1.0.0",
        resolved: artifact.tarballUrl,
        integrity: artifact.integrity,
        dependencies: { "fixture-dependency": "^1.0.0" },
      },
      "node_modules/fixture-dependency": {
        version: dependencyVersion,
        resolved:
          "https://registry.npmjs.org/fixture-dependency/-/fixture-dependency-" +
          dependencyVersion +
          ".tgz",
        integrity: "sha512-" + Buffer.alloc(64, 2).toString("base64"),
      },
    },
  });
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function graphFixture() {
  return {
    ...artifact,
    id: "fixture-runtime",
    directory: "runtime",
    lockSha256: digest(lockBytes("1.0.0")),
    replacement: { ...artifact, lockSha256: digest(lockBytes("1.0.1")) },
  };
}

function configFixture(graph = graphFixture()) {
  return {
    schemaVersion: 2,
    nodeVersion: "24.22.1",
    npmVersion: "12.0.2",
    npmArchiveSha256: "a".repeat(64),
    npmIntegrity: "sha512-" + Buffer.alloc(64, 3).toString("base64"),
    registryOrigin: "https://registry.npmjs.org/",
    severityThreshold: "high",
    exceptionFile: "policy.json",
    archiveGraphId: "archive-fixture",
    archiveTarVersion: "7.5.21",
    artifactDirectory: "artifacts",
    archivePackages: [],
    sourceNestedShrinkwrapPackages: [],
    sourceRegistryPackagesWithoutIntegrity: [],
    sourceRegistryPackage: {
      ...artifact,
      artifactName: "fixture-runtime-1.0.0.tgz",
    },
    lockedGraphs: [graph],
  };
}

describe("reviewed transitive lock transitions", () => {
  it("retains both reviewed hashes for audit receipt verification", () => {
    const graph = graphFixture();
    expect(reviewedLockedGraphSha256s(JSON.stringify(configFixture(graph)), graph.id)).toEqual([
      graph.lockSha256,
      graph.replacement.lockSha256,
    ]);
  });

  it.each(["1.0.0", "1.0.1"])("verifies the reviewed graph with dependency %s", (version) => {
    const config = parseAuditConfig(JSON.stringify(configFixture()));
    const graph = config.lockedGraphs[0]!;
    const root = mkdtempSync(path.join(tmpdir(), "reviewed-lock-transition-"));
    const lockfile = path.join(root, "package-lock.json");
    const bytes = lockBytes(version);
    try {
      writeFileSync(lockfile, bytes);
      const selected = selectReviewedLockedGraphIdentity(lockfile, graph);
      expect(selected).toEqual({ ...artifact, lockSha256: digest(bytes) });
      expect(() =>
        verifyReviewedNpmLock(
          {
            label: selected.label,
            packageSpec: selected.packageSpec,
            expectedIntegrity: selected.integrity,
            expectedLockSha256: selected.lockSha256,
            lockfilePath: lockfile,
            registryOrigin: config.registryOrigin,
            tarballUrl: selected.tarballUrl,
          },
          (args, request) => {
            const metadata = new Map([
              ["dist.integrity", request.expectedIntegrity],
              ["dist.tarball", request.tarballUrl],
            ]);
            expect(metadata.has(args[2]!)).toBe(true);
            return metadata.get(args[2]!)!;
          },
        ),
      ).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an unreviewed transitive dependency update", () => {
    const root = mkdtempSync(path.join(tmpdir(), "unreviewed-lock-transition-"));
    const lockfile = path.join(root, "package-lock.json");
    try {
      writeFileSync(lockfile, lockBytes("1.0.2"));
      expect(() => selectReviewedLockedGraphIdentity(lockfile, graphFixture())).toThrow(
        "lock SHA-256 mismatch",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["archive integrity", { integrity: "sha512-" + Buffer.alloc(64, 4).toString("base64") }],
    ["archive URL", { tarballUrl: "https://example.invalid/fixture-runtime-1.0.0.tgz" }],
    ["package name", { packageSpec: "another-runtime@1.0.0" }],
    ["duplicate lock", { lockSha256: digest(lockBytes("1.0.0")) }],
    ["malformed lock", { lockSha256: "not-a-digest" }],
    ["floating version", { packageSpec: "fixture-runtime@latest" }],
  ] as const)("rejects replacement %s drift", (_label, changes) => {
    const graph = graphFixture();
    graph.replacement = { ...graph.replacement, ...changes };
    expect(() => parseAuditConfig(JSON.stringify(configFixture(graph)))).toThrow(
      "ci/reviewed-npm-audit.json is invalid",
    );
    expect(() =>
      reviewedLockedGraphSha256s(JSON.stringify(configFixture(graph)), graph.id),
    ).toThrow("npm audit configuration");
  });

  it("retains reviewed transitions to a different package version", () => {
    const graph = graphFixture();
    graph.replacement = {
      ...graph.replacement,
      packageSpec: "fixture-runtime@2.0.0",
      integrity: "sha512-" + Buffer.alloc(64, 5).toString("base64"),
      tarballUrl: "https://registry.npmjs.org/fixture-runtime/-/fixture-runtime-2.0.0.tgz",
    };
    expect(() => parseAuditConfig(JSON.stringify(configFixture(graph)))).not.toThrow();
    expect(() =>
      reviewedLockedGraphSha256s(JSON.stringify(configFixture(graph)), graph.id),
    ).not.toThrow();
  });
});
