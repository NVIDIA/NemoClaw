// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { patchBundledNpmPromzard } from "../../../scripts/lib/patch-bundled-npm-promzard.mts";
import {
  buildAuditCacheInput,
  evaluateAuditPolicy,
  parseAuditExceptionRegistry,
  runReviewedNpmAudit,
} from "../../../scripts/lib/reviewed-npm-audit.mts";

const advisory = "GHSA-fc4x-77cm-c82f";
const graph = "reviewed-archive-graph";
const policySource = fs.readFileSync(
  new URL("../../../ci/npm-audit-exceptions.json", import.meta.url),
  "utf8",
);
const policy = parseAuditExceptionRegistry(policySource);
const original = fs.readFileSync(
  new URL("../../fixtures/promzard-4.0.0.txt", import.meta.url),
  "utf8",
);
const roots: string[] = [];

function installedCopy(root: string, npmNode = "node_modules/npm") {
  const npmRoot = path.join(root, npmNode);
  const node = `${npmNode}/node_modules/promzard`;
  const packageRoot = path.join(root, node);
  const source = path.join(packageRoot, "lib/index.js");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(
    path.join(npmRoot, "package.json"),
    JSON.stringify({ name: "npm", version: "12.2.1" }),
  );
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "promzard", version: "4.0.0", main: "lib/index.js" }),
  );
  fs.writeFileSync(source, original);
  return { npmRoot, node, packageRoot, source };
}

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-promzard-audit-"));
  roots.push(directory);
  const target = installedCopy(directory);
  patchBundledNpmPromzard(target.npmRoot);
  return { directory, ...target };
}

function report(nodes: string[]) {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      promzard: {
        name: "promzard",
        severity: "high",
        isDirect: false,
        effects: [],
        nodes,
        via: [
          {
            source: 1253802,
            name: "promzard",
            dependency: "promzard",
            title: "Context injection",
            url: `https://github.com/advisories/${advisory}`,
            severity: "high",
            range: "<=4.0.0",
          },
        ],
      },
    },
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
  };
}

function evaluate(target: ReturnType<typeof fixture>, input = report([target.node])) {
  return evaluateAuditPolicy({
    directory: target.directory,
    graph,
    report: input,
    exceptionPolicy: policy,
    exceptionPolicySha256: "a".repeat(64),
    threshold: "high",
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("promzard source remediation audit", () => {
  it.each(["openclaw-runtime", "openclaw-migration-2026.9.7-runtime"])(
    "applies the same source requirement to %s",
    (selectedGraph) => {
      const target = fixture();
      const exceptionPolicy = parseAuditExceptionRegistry(
        fs.readFileSync(
          new URL("../../../ci/npm-audit-exceptions-tar8.json", import.meta.url),
          "utf8",
        ),
      );
      const options = {
        directory: target.directory,
        graph: selectedGraph,
        report: report([target.node]),
        exceptionPolicy,
        exceptionPolicySha256: "a".repeat(64),
        threshold: "high" as const,
      };
      expect(evaluateAuditPolicy(options).status).toBe("accepted-exceptions");
      fs.writeFileSync(target.source, original);
      expect(() => evaluateAuditPolicy(options)).toThrow(/reviewed context-validation patch/);
    },
  );

  it("accepts the actual patched source while retaining the upstream finding", () => {
    const target = fixture();
    const before = fs.readFileSync(target.source);
    expect(evaluate(target)).toMatchObject({
      status: "accepted-exceptions",
      acceptedAdvisories: [advisory],
      reported: { high: 1 },
      unacceptedBlockingAdvisories: [],
    });
    expect(fs.readFileSync(target.source)).toEqual(before);
    expect(
      JSON.parse(fs.readFileSync(path.join(target.packageRoot, "package.json"), "utf8")).version,
    ).toBe("4.0.0");
  });

  it.each([
    ["original", (target: ReturnType<typeof fixture>) => fs.writeFileSync(target.source, original)],
    ["missing", (target: ReturnType<typeof fixture>) => fs.unlinkSync(target.source)],
    [
      "drifted",
      (target: ReturnType<typeof fixture>) => fs.appendFileSync(target.source, "\n// drift\n"),
    ],
    [
      "oversized",
      (target: ReturnType<typeof fixture>) => fs.writeFileSync(target.source, "x".repeat(65537)),
    ],
    [
      "alternate entry point",
      (target: ReturnType<typeof fixture>) =>
        fs.writeFileSync(
          path.join(target.packageRoot, "package.json"),
          JSON.stringify({ name: "promzard", version: "4.0.0", main: "other.js" }),
        ),
    ],
  ] as const)("rejects %s source without repairing it during audit", (_name, change) => {
    const target = fixture();
    change(target);
    expect(() => evaluate(target)).toThrow();
  });

  it.each(["lib/index.js", "lib", "package.json", "."])("rejects a linked %s", (member) => {
    const target = fixture();
    const source = path.join(target.packageRoot, member);
    const moved = path.join(target.directory, "moved");
    fs.renameSync(source, moved);
    fs.symlinkSync(moved, source);
    expect(() => evaluate(target)).toThrow();
  });

  it.each([
    "node_modules/../node_modules/npm/node_modules/promzard",
    "/node_modules/npm/node_modules/promzard",
  ])("rejects noncanonical node %s", (node) => {
    expect(() => evaluate(fixture(), report([node]))).toThrow();
  });

  it("requires every installed copy to be patched even when findings share a version", () => {
    const target = fixture();
    const other = installedCopy(target.directory, "node_modules/other/node_modules/npm");
    const input = report([target.node, other.node]);
    expect(() => evaluate(target, input)).toThrow(/reviewed context-validation patch/);
    expect(fs.readFileSync(other.source, "utf8")).toBe(original);
    patchBundledNpmPromzard(other.npmRoot);
    expect(evaluate(target, input).status).toBe("accepted-exceptions");
  });

  it("continues to block an unrelated advisory on the same package", () => {
    const target = fixture();
    const input = report([target.node]);
    input.vulnerabilities.promzard.via.push({
      ...input.vulnerabilities.promzard.via[0],
      url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
    });
    expect(evaluate(target, input)).toMatchObject({
      status: "blocked",
      unacceptedBlockingAdvisories: [{ advisory: "GHSA-aaaa-bbbb-cccc", package: "promzard" }],
    });
  });

  it("requires explicit not-affected policy in addition to patched bytes", () => {
    const target = fixture();
    const options = {
      directory: target.directory,
      graph,
      report: report([target.node]),
      exceptionPolicySha256: "a".repeat(64),
      threshold: "high" as const,
    };
    expect(
      evaluateAuditPolicy({ ...options, exceptionPolicy: { schemaVersion: 1, exceptions: [] } })
        .status,
    ).toBe("blocked");
    expect(() =>
      evaluateAuditPolicy({
        ...options,
        exceptionPolicy: {
          ...policy,
          exceptions: policy.exceptions.map((entry) => ({
            ...entry,
            decision: "temporary-risk-acceptance",
          })),
        },
      }),
    ).toThrow(/not-affected decision/);
  });

  it("rejects an unused exception after the upstream finding disappears", () => {
    const target = fixture();
    expect(() =>
      evaluateAuditPolicy({
        directory: target.directory,
        graph,
        report: {
          vulnerabilities: {},
          metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
        },
        exceptionPolicy: policy,
        exceptionPolicySha256: "a".repeat(64),
        threshold: "high",
      }),
    ).toThrow(/unused npm audit exceptions/);
  });

  it("revalidates source bytes when a raw advisory response is reused from cache", () => {
    const target = fixture();
    const fakeBin = path.join(target.directory, "bin");
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(
      path.join(fakeBin, "npm"),
      "#!/bin/sh\necho audit >> npm-calls\n/bin/cat report.json\nexit 1\n",
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(target.directory, "report.json"),
      JSON.stringify(report([target.node])),
    );
    fs.writeFileSync(
      path.join(target.directory, "package.json"),
      JSON.stringify({ name: "fixture", version: "1.0.0" }),
    );
    fs.writeFileSync(
      path.join(target.directory, "package-lock.json"),
      JSON.stringify({ lockfileVersion: 3, packages: {} }),
    );
    const exceptionFile = path.join(target.directory, "exceptions.json");
    fs.writeFileSync(exceptionFile, policySource);
    vi.stubEnv("PATH", fakeBin);
    const options = {
      directory: target.directory,
      graph,
      exceptionFile,
      cacheFile: path.join(target.directory, "cache.json"),
      reviewedNpmIdentity: {
        npmVersion: "12.2.1",
        npmIntegrity: `sha512-${"A".repeat(86)}==`,
        npmArchiveSha256: "a".repeat(64),
      },
      threshold: "high" as const,
    };
    // A report cached before this policy knew the advisory must be fetched again.
    fs.writeFileSync(
      options.cacheFile,
      JSON.stringify({
        schemaVersion: 2,
        createdAt: new Date().toISOString(),
        input: buildAuditCacheInput(
          target.directory,
          options.reviewedNpmIdentity,
          "https://registry.yarnpkg.com",
        ),
        result: {
          exitCode: 0,
          stdout: JSON.stringify({
            vulnerabilities: {},
            metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
          }),
        },
      }),
    );
    expect(runReviewedNpmAudit(options).status).toBe("accepted-exceptions");
    expect(runReviewedNpmAudit(options).status).toBe("accepted-exceptions");
    expect(fs.readFileSync(path.join(target.directory, "npm-calls"), "utf8")).toBe("audit\n");
    fs.writeFileSync(exceptionFile, JSON.stringify(JSON.parse(policySource)));
    expect(runReviewedNpmAudit(options).status).toBe("accepted-exceptions");
    fs.writeFileSync(target.source, original);
    expect(() => runReviewedNpmAudit(options)).toThrow(/reviewed context-validation patch/);
    expect(fs.readFileSync(path.join(target.directory, "npm-calls"), "utf8")).toBe(
      "audit\naudit\n",
    );
    expect(JSON.parse(fs.readFileSync(options.cacheFile, "utf8")).result.stdout).toBe(
      JSON.stringify(report([target.node])),
    );
  });
});
