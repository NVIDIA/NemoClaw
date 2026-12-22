// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAuditWithVerifiedPromzard } from "../../../scripts/audit-reviewed-npm-graph.mts";
import { patchBundledNpmPromzard } from "../../../scripts/lib/patch-bundled-npm-promzard.mts";
import { buildAuditCacheInput } from "../../../scripts/lib/reviewed-npm-audit.mts";

const advisory = "GHSA-fc4x-77cm-c82f";
const graph = "reviewed-archive-graph";
const policySource = fs.readFileSync(
  new URL("../../../ci/npm-audit-exceptions.json", import.meta.url),
  "utf8",
);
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
  const fakeBin = path.join(directory, "bin");
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(
    path.join(fakeBin, "npm"),
    '#!/bin/sh\necho audit >> npm-calls\n/bin/cat report.json\nexit "$(/bin/cat report-exit-code)"\n',
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", fakeBin);
  fs.writeFileSync(path.join(directory, "report-exit-code"), "1\n");
  const exceptionFile = path.join(directory, "exceptions.json");
  fs.writeFileSync(exceptionFile, policySource);
  return {
    directory,
    ...target,
    inputReport: path.join(directory, "report.json"),
    options: {
      directory,
      graph,
      exceptionFile,
      reportFile: path.join(directory, "audit.json"),
      resultFile: path.join(directory, "policy.json"),
      threshold: "high" as const,
      throwOnBlock: false,
    },
  };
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
  fs.writeFileSync(target.inputReport, JSON.stringify(input));
  return runAuditWithVerifiedPromzard(target.options);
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
      fs.copyFileSync(
        new URL("../../../ci/npm-audit-exceptions-tar8.json", import.meta.url),
        target.options.exceptionFile,
      );
      target.options.graph = selectedGraph;
      expect(evaluate(target).status).toBe("accepted-exceptions");
      fs.writeFileSync(target.source, original);
      expect(() => evaluate(target)).toThrow(/reviewed context-validation patch/);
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
    expect(fs.existsSync(target.options.resultFile)).toBe(false);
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
    fs.writeFileSync(
      target.options.exceptionFile,
      JSON.stringify({ schemaVersion: 1, exceptions: [] }),
    );
    expect(evaluate(target).status).toBe("blocked");
    const policy = JSON.parse(policySource);
    policy.exceptions[0].decision = "temporary-risk-acceptance";
    policy.exceptions[0].compensatingControls = ["Temporary test policy"];
    fs.writeFileSync(target.options.exceptionFile, JSON.stringify(policy));
    expect(() => evaluate(target)).toThrow(/not-affected decision/);
  });

  it("rejects an unused exception after the upstream finding disappears", () => {
    const target = fixture();
    const clearedReport = report([target.node]);
    fs.writeFileSync(path.join(target.directory, "report-exit-code"), "0\n");
    fs.writeFileSync(
      target.inputReport,
      JSON.stringify({
        ...clearedReport,
        vulnerabilities: {},
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
      }),
    );
    expect(() => runAuditWithVerifiedPromzard(target.options)).toThrow(
      /unused npm audit exceptions/,
    );
  });

  it("revalidates source bytes when a raw advisory response is reused from cache", () => {
    const target = fixture();
    fs.writeFileSync(target.inputReport, JSON.stringify(report([target.node])));
    fs.writeFileSync(
      path.join(target.directory, "package.json"),
      JSON.stringify({ name: "fixture", version: "1.0.0" }),
    );
    fs.writeFileSync(
      path.join(target.directory, "package-lock.json"),
      JSON.stringify({ lockfileVersion: 3, packages: {} }),
    );
    const options = {
      ...target.options,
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
    expect(runAuditWithVerifiedPromzard(options).status).toBe("accepted-exceptions");
    expect(runAuditWithVerifiedPromzard(options).status).toBe("accepted-exceptions");
    expect(fs.readFileSync(path.join(target.directory, "npm-calls"), "utf8")).toBe("audit\n");
    const updatedPolicy = JSON.stringify(JSON.parse(policySource));
    fs.writeFileSync(options.exceptionFile, updatedPolicy);
    expect(runAuditWithVerifiedPromzard(options).status).toBe("accepted-exceptions");
    fs.writeFileSync(target.source, original);
    expect(() => runAuditWithVerifiedPromzard(options)).toThrow(
      /reviewed context-validation patch/,
    );
    expect(fs.readFileSync(path.join(target.directory, "npm-calls"), "utf8")).toBe(
      "audit\naudit\n",
    );
    const policyHash = createHash("sha256").update(updatedPolicy).digest("hex");
    const record = JSON.parse(fs.readFileSync(`${options.cacheFile}.${policyHash}.json`, "utf8"));
    expect(record.result.stdout).toBe(JSON.stringify(report([target.node])));
  });
});
