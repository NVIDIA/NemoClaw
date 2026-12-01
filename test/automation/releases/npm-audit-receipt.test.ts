// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalAuditReceipt,
  createAuditReceipt,
  parseAndVerifyAuditReceipt,
  reviewedLockedGraphSha256s,
  sha256,
} from "../../../scripts/lib/npm-audit-receipt.mts";

import {
  parseAuditConfig,
  selectReviewedLockedGraphIdentity,
} from "../../../scripts/audit-reviewed-npm-graph.mts";
import { verifyReviewedNpmLock } from "../../../scripts/lib/reviewed-npm-archive.mts";

const NOW = new Date("2026-09-04T00:00:00.000Z");
const reviewedNpmIdentity = {
  npmArchiveSha256: "5dbb86c71d07a1957f2e90734092dd6a58bdcd9ebc2d8d41ca1c6e6a21d364e1",
  npmIntegrity:
    "sha512-uIXokLlBj6FpNUTQX1PmT5pz7BlIN9QlixX+zdaSNHsd0qUXsbDLr50xzY6Sw7cJVr0uzHKDOle0swmPW/p5Qw==",
  npmVersion: "12.0.2",
};
const inputs = {
  approvedPackageLockSha256s: [sha256("lock")],
  graphId: "mcporter-runtime",
  reviewedNpmIdentity,
  exceptionPolicy: '{"schemaVersion":1,"exceptions":[]}\n',
  severityThreshold: "high",
  packageJson: "package",
  packageLock: "lock",
  rawResponse:
    '{"vulnerabilities":{},"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":0,"critical":0}}}',
  registryOrigin: "https://registry.yarnpkg.com",
  now: NOW,
} as const;
function receipt(createdAt = NOW, packageLock: string | Buffer = inputs.packageLock) {
  return createAuditReceipt({
    acceptedAdvisoryIds: ["GHSA-b", "GHSA-a"],
    blockingAdvisoryIds: [],
    createdAt,
    exceptionPolicySha256: sha256(inputs.exceptionPolicy),
    graphId: inputs.graphId,
    reviewedNpmIdentity,
    packageJson: inputs.packageJson,
    packageLock,
    rawResponse:
      '{"vulnerabilities":{},"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":0,"critical":0}}}',
    registryOrigin: inputs.registryOrigin,
    severityThreshold: "high",
  });
}

const reviewedConfig = {
  lockedGraphs: [
    {
      id: inputs.graphId,
      integrity: "sha512-primary",
      label: "mcporter primary",
      lockSha256: "a".repeat(64),
      packageSpec: "mcporter@1.0.0",
      replacement: {
        integrity: "sha512-replacement",
        label: "mcporter replacement",
        lockSha256: "b".repeat(64),
        packageSpec: "mcporter@1.0.1",
        tarballUrl: "https://registry.npmjs.org/mcporter/-/mcporter-1.0.1.tgz",
      },
      tarballUrl: "https://registry.npmjs.org/mcporter/-/mcporter-1.0.0.tgz",
    },
  ],
};

const reviewedCliConfig = {
  ...reviewedNpmIdentity,
  registryOrigin: "https://registry.npmjs.org/",
  lockedGraphs: [
    {
      id: inputs.graphId,
      integrity: "sha512-fixture",
      label: "mcporter fixture",
      lockSha256: sha256(inputs.packageLock),
      packageSpec: "mcporter@1.0.0",
      tarballUrl: "https://registry.npmjs.org/mcporter/-/mcporter-1.0.0.tgz",
    },
  ],
};

function reviewedDigests(config: unknown): readonly string[] {
  return reviewedLockedGraphSha256s(JSON.stringify(config), inputs.graphId);
}

describe("npm audit receipt", () => {
  it("accepts only lock digests reviewed for the selected graph", () => {
    expect(reviewedDigests(reviewedConfig)).toEqual(["a".repeat(64), "b".repeat(64)]);

    const unapprovedLock = "unapproved lock";
    expect(() =>
      parseAndVerifyAuditReceipt(canonicalAuditReceipt(receipt(NOW, unapprovedLock)), {
        ...inputs,
        packageLock: unapprovedLock,
      }),
    ).toThrow(/not a reviewed lock digest/);
  });

  it.each([
    ["a missing field", { ...reviewedConfig.lockedGraphs[0]!.replacement, label: "" }],
    [
      "a duplicate package specification",
      {
        ...reviewedConfig.lockedGraphs[0]!.replacement,
        packageSpec: reviewedConfig.lockedGraphs[0]!.packageSpec,
      },
    ],
    [
      "a different package name",
      {
        ...reviewedConfig.lockedGraphs[0]!.replacement,
        packageSpec: "different-package@1.0.1",
      },
    ],
  ])("rejects a replacement identity with %s", (_case, replacement) => {
    expect(() =>
      reviewedDigests({
        lockedGraphs: [{ ...reviewedConfig.lockedGraphs[0], replacement }],
      }),
    ).toThrow();
  });

  it("canonically binds all receipt inputs and verifies a fresh passing result", () => {
    const parsed = parseAndVerifyAuditReceipt(canonicalAuditReceipt(receipt()), inputs);
    expect(parsed.acceptedAdvisoryIds).toEqual(["GHSA-a", "GHSA-b"]);
    expect(parsed.argv).toEqual([
      "audit",
      "--registry=https://registry.yarnpkg.com",
      "--omit=dev",
      "--json",
    ]);
    expect(parsed).toMatchObject(reviewedNpmIdentity);
    expect(new Date(parsed.expiresAt).getTime() - NOW.getTime()).toBeLessThan(12 * 60 * 60 * 1000);
  });

  it("rejects a receipt that omits the reviewed npm archive identity", () => {
    const { npmArchiveSha256: _npmArchiveSha256, ...incomplete } = receipt();
    expect(() => parseAndVerifyAuditReceipt(JSON.stringify(incomplete), inputs)).toThrow(
      /unexpected or missing keys/,
    );
  });

  it.each([
    [
      "SHA-512 SRI",
      { ...reviewedNpmIdentity, npmIntegrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}` },
    ],
    ["archive SHA-256", { ...reviewedNpmIdentity, npmArchiveSha256: "1".repeat(64) }],
  ] as const)("rejects a receipt when the expected npm %s changes", (_field, changedIdentity) => {
    expect(() =>
      parseAndVerifyAuditReceipt(canonicalAuditReceipt(receipt()), {
        ...inputs,
        reviewedNpmIdentity: changedIdentity,
      }),
    ).toThrow(/receipt identity/);
  });

  it("rejects a receipt whose registry identity differs from its audit command", () => {
    expect(() =>
      parseAndVerifyAuditReceipt(canonicalAuditReceipt(receipt()), {
        ...inputs,
        registryOrigin: "https://registry.npmjs.org/",
      }),
    ).toThrow(/registry/);
  });

  it.each([
    [
      "extra key",
      (value: any) => {
        value.extra = true;
      },
    ],
    [
      "changed command",
      (value: any) => {
        value.argv = ["audit", "--json"];
      },
    ],
    [
      "blocking result",
      (value: any) => {
        value.blockingAdvisoryIds = ["GHSA-x"];
      },
    ],
    [
      "long lifetime",
      (value: any) => {
        value.expiresAt = new Date(NOW.getTime() + 12 * 60 * 60 * 1000).toISOString();
      },
    ],
    [
      "weaker threshold",
      (value: any) => {
        value.severityThreshold = "critical";
      },
    ],
    [
      "different exception policy",
      (value: any) => {
        value.exceptionPolicySha256 = "a".repeat(64);
      },
    ],
  ])("fails closed for %s", (_label, mutate) => {
    const value: any = receipt();
    mutate(value);
    expect(() => parseAndVerifyAuditReceipt(JSON.stringify(value), inputs)).toThrow();
  });

  it("rejects expiry, excessive future skew, and graph bytes that differ", () => {
    expect(() =>
      parseAndVerifyAuditReceipt(
        canonicalAuditReceipt(receipt(new Date(NOW.getTime() - 12 * 60 * 60 * 1000))),
        inputs,
      ),
    ).toThrow(/expired/);
    expect(() =>
      parseAndVerifyAuditReceipt(
        canonicalAuditReceipt(receipt(new Date(NOW.getTime() + 5 * 60 * 1000 + 1))),
        inputs,
      ),
    ).toThrow(/future/);
    expect(() =>
      parseAndVerifyAuditReceipt(canonicalAuditReceipt(receipt()), {
        ...inputs,
        packageLock: "changed",
      }),
    ).toThrow(/packageLockSha256/);
    expect(() =>
      parseAndVerifyAuditReceipt(canonicalAuditReceipt(receipt()), {
        ...inputs,
        rawResponse: `${inputs.rawResponse}\n`,
      }),
    ).toThrow(/rawResponseSha256/);
  });

  it("provides a local CLI verifier for a BuildKit secret mount", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-cli-"));
    try {
      fs.writeFileSync(path.join(root, "package.json"), inputs.packageJson);
      fs.writeFileSync(path.join(root, "package-lock.json"), inputs.packageLock);
      fs.writeFileSync(path.join(root, "exceptions.json"), inputs.exceptionPolicy);
      fs.writeFileSync(path.join(root, "raw.json"), inputs.rawResponse);
      fs.writeFileSync(
        path.join(root, "reviewed-npm-audit.json"),
        JSON.stringify(reviewedCliConfig),
      );
      fs.writeFileSync(path.join(root, "receipt.json"), canonicalAuditReceipt(receipt(new Date())));
      const verifierArgs = [
        path.join(import.meta.dirname, "../../../scripts/lib/npm-audit-receipt.mts"),
        "--receipt",
        path.join(root, "receipt.json"),
        "--package-json",
        path.join(root, "package.json"),
        "--package-lock",
        path.join(root, "package-lock.json"),
        "--raw-report",
        path.join(root, "raw.json"),
        "--exceptions",
        path.join(root, "exceptions.json"),
        "--graph",
        inputs.graphId,
        "--audit-config",
        path.join(root, "reviewed-npm-audit.json"),
        "--registry",
        inputs.registryOrigin,
        "--threshold",
        inputs.severityThreshold,
      ];
      const result = spawnSync(process.execPath, verifierArgs, { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("current policy verified");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects the removed raw-copy option before writing either output", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-removed-option-"));
    const resultFile = path.join(root, "policy.json");
    const rawCopyFile = path.join(root, "copied-raw.json");
    try {
      fs.writeFileSync(path.join(root, "package.json"), inputs.packageJson);
      fs.writeFileSync(path.join(root, "package-lock.json"), inputs.packageLock);
      fs.writeFileSync(path.join(root, "exceptions.json"), inputs.exceptionPolicy);
      fs.writeFileSync(path.join(root, "raw.json"), inputs.rawResponse);
      fs.writeFileSync(
        path.join(root, "reviewed-npm-audit.json"),
        JSON.stringify(reviewedNpmIdentity),
      );
      fs.writeFileSync(path.join(root, "receipt.json"), canonicalAuditReceipt(receipt(new Date())));

      const result = spawnSync(
        process.execPath,
        [
          path.join(import.meta.dirname, "../../../scripts/lib/npm-audit-receipt.mts"),
          "--receipt",
          path.join(root, "receipt.json"),
          "--package-json",
          path.join(root, "package.json"),
          "--package-lock",
          path.join(root, "package-lock.json"),
          "--raw-report",
          path.join(root, "raw.json"),
          "--exceptions",
          path.join(root, "exceptions.json"),
          "--graph",
          inputs.graphId,
          "--audit-config",
          path.join(root, "reviewed-npm-audit.json"),
          "--registry",
          inputs.registryOrigin,
          "--threshold",
          inputs.severityThreshold,
          "--result",
          resultFile,
          "--raw-copy",
          rawCopyFile,
        ],
        { encoding: "utf8" },
      );

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("unexpected or missing keys");
      expect(fs.existsSync(resultFile)).toBe(false);
      expect(fs.existsSync(rawCopyFile)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("rejects a receipt produced by a different npm artifact before writing a result", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-npm-identity-"));
    const resultFile = path.join(root, "policy.json");
    try {
      fs.writeFileSync(path.join(root, "package.json"), inputs.packageJson);
      fs.writeFileSync(path.join(root, "package-lock.json"), inputs.packageLock);
      fs.writeFileSync(path.join(root, "exceptions.json"), inputs.exceptionPolicy);
      fs.writeFileSync(path.join(root, "raw.json"), inputs.rawResponse);
      fs.writeFileSync(
        path.join(root, "reviewed-npm-audit.json"),
        JSON.stringify({ ...reviewedCliConfig, npmVersion: "11.18.0" }),
      );
      fs.writeFileSync(path.join(root, "receipt.json"), canonicalAuditReceipt(receipt(new Date())));

      const result = spawnSync(
        process.execPath,
        [
          path.join(import.meta.dirname, "../../../scripts/lib/npm-audit-receipt.mts"),
          "--receipt",
          path.join(root, "receipt.json"),
          "--package-json",
          path.join(root, "package.json"),
          "--package-lock",
          path.join(root, "package-lock.json"),
          "--raw-report",
          path.join(root, "raw.json"),
          "--exceptions",
          path.join(root, "exceptions.json"),
          "--graph",
          inputs.graphId,
          "--audit-config",
          path.join(root, "reviewed-npm-audit.json"),
          "--registry",
          inputs.registryOrigin,
          "--threshold",
          inputs.severityThreshold,
          "--result",
          resultFile,
        ],
        { encoding: "utf8" },
      );

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        "receipt identity does not match expected graph and reviewed npm",
      );
      expect(fs.existsSync(resultFile)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

const transitionArtifact = {
  label: "Fixture runtime",
  packageSpec: "fixture-runtime@1.0.0",
  integrity: "sha512-" + Buffer.alloc(64, 1).toString("base64"),
  tarballUrl: "https://registry.npmjs.org/fixture-runtime/-/fixture-runtime-1.0.0.tgz",
};

function transitionLockBytes(dependencyVersion: string): string {
  return JSON.stringify({
    name: "transition-fixture",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { "fixture-runtime": "1.0.0" } },
      "node_modules/fixture-runtime": {
        version: "1.0.0",
        resolved: transitionArtifact.tarballUrl,
        integrity: transitionArtifact.integrity,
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

function transitionDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function transitionGraphFixture() {
  return {
    ...transitionArtifact,
    id: "fixture-runtime",
    directory: "runtime",
    lockSha256: transitionDigest(transitionLockBytes("1.0.0")),
    replacement: {
      ...transitionArtifact,
      lockSha256: transitionDigest(transitionLockBytes("1.0.1")),
    },
  };
}

function transitionConfigFixture(graph = transitionGraphFixture()) {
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
      ...transitionArtifact,
      artifactName: "fixture-runtime-1.0.0.tgz",
    },
    lockedGraphs: [graph],
  };
}

describe("reviewed transitive lock transitions", () => {
  it("retains both reviewed hashes for audit receipt verification", () => {
    const graph = transitionGraphFixture();
    expect(
      reviewedLockedGraphSha256s(JSON.stringify(transitionConfigFixture(graph)), graph.id),
    ).toEqual([graph.lockSha256, graph.replacement.lockSha256]);
  });

  it.each(["1.0.0", "1.0.1"])("verifies the reviewed graph with dependency %s", (version) => {
    const config = parseAuditConfig(JSON.stringify(transitionConfigFixture()));
    const graph = config.lockedGraphs[0]!;
    const root = mkdtempSync(path.join(tmpdir(), "reviewed-lock-transition-"));
    const lockfile = path.join(root, "package-lock.json");
    const bytes = transitionLockBytes(version);
    try {
      writeFileSync(lockfile, bytes);
      const selected = selectReviewedLockedGraphIdentity(lockfile, graph);
      expect(selected).toEqual({ ...transitionArtifact, lockSha256: transitionDigest(bytes) });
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
      writeFileSync(lockfile, transitionLockBytes("1.0.2"));
      expect(() => selectReviewedLockedGraphIdentity(lockfile, transitionGraphFixture())).toThrow(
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
    ["duplicate lock", { lockSha256: transitionDigest(transitionLockBytes("1.0.0")) }],
    ["malformed lock", { lockSha256: "not-a-transitionDigest" }],
    ["floating version", { packageSpec: "fixture-runtime@latest" }],
  ] as const)("rejects replacement %s drift", (_label, changes) => {
    const graph = transitionGraphFixture();
    graph.replacement = { ...graph.replacement, ...changes };
    expect(() => parseAuditConfig(JSON.stringify(transitionConfigFixture(graph)))).toThrow(
      "ci/reviewed-npm-audit.json is invalid",
    );
    expect(() =>
      reviewedLockedGraphSha256s(JSON.stringify(transitionConfigFixture(graph)), graph.id),
    ).toThrow("npm audit configuration");
  });

  it("retains reviewed transitions to a different package version", () => {
    const graph = transitionGraphFixture();
    graph.replacement = {
      ...graph.replacement,
      packageSpec: "fixture-runtime@2.0.0",
      integrity: "sha512-" + Buffer.alloc(64, 5).toString("base64"),
      tarballUrl: "https://registry.npmjs.org/fixture-runtime/-/fixture-runtime-2.0.0.tgz",
    };
    expect(() => parseAuditConfig(JSON.stringify(transitionConfigFixture(graph)))).not.toThrow();
    expect(() =>
      reviewedLockedGraphSha256s(JSON.stringify(transitionConfigFixture(graph)), graph.id),
    ).not.toThrow();
  });
});
