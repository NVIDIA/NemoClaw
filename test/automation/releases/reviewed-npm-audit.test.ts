// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  reviewedArchiveGraphManifest,
  stageReviewedArchiveForInstall,
} from "../../../scripts/audit-reviewed-npm-graph.mts";
import {
  type AuditExceptionRegistry,
  NPM_AUDIT_ARGV,
  NPM_AUDIT_ATTEMPT_TIMEOUT_MS,
  NPM_AUDIT_CACHE_FUTURE_SKEW_MS,
  NPM_AUDIT_CACHE_MAX_AGE_MS,
  NPM_AUDIT_RETRY_DELAYS_MS,
  assertExceptionGraphs,
  buildAuditCacheInput,
  buildAuditProvenance,
  classifyNpmAuditResponse,
  deriveAuditEndpoints,
  evaluateAuditPolicy,
  exceedsAuditThreshold,
  extractAdvisoryIds,
  parseAuditExceptionRegistry,
  npmAuditProcessOptions,
  parseReviewedNpmAuditCliArgs,
  parseReviewedNpmIdentity,
  parseReviewedNpmIdentityConfig,
  parseAuditReport,
  provenanceSidecarPath,
  readAuditCache,
  readAuditExceptionRegistry,
  runNpmAuditWithRetry,
  runReviewedNpmAudit,
  vulnerabilityCounts,
} from "../../../scripts/lib/reviewed-npm-audit.mts";
import { windowsNpmCli } from "../../../scripts/checks/validation-command.mts";
import { resolveReviewedNpmImageIdentity } from "../../../scripts/lib/reviewed-npm-identity.mts";
import { reviewedNpmAuditWorkflowDeadlines } from "../../helpers/reviewed-npm-audit-workflow";

const REPO_ROOT = path.join(import.meta.dirname, "../../..");
const CONFIG = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "ci", "reviewed-npm-audit.json"), "utf-8"),
) as {
  severityThreshold: "info" | "low" | "moderate" | "high" | "critical";
};

describe("reviewed archive graph materialization", () => {
  it("selects patched npm for the aggregate archive audit", () => {
    expect(reviewedArchiveGraphManifest("7.5.21").overrides.npm).toEqual({
      ".": "12.2.1",
      undici: "6.29.1",
    });
  });

  it("rejects an affected tar release", () => {
    expect(() => reviewedArchiveGraphManifest("7.5.20")).toThrow(
      "reviewed archive graph tar version must be exactly 7.5.21",
    );
  });

  it("stages archives at deterministic graph-relative paths", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-reviewed-archive-stage-"));
    try {
      const firstGraph = path.join(root, "first-random-root", "graph");
      const secondGraph = path.join(root, "second-random-root", "graph");
      const firstArchive = path.join(root, "first-random-root", "fixture-1.0.0.tgz");
      const secondArchive = path.join(root, "second-random-root", "fixture-1.0.0.tgz");
      fs.mkdirSync(firstGraph, { recursive: true });
      fs.mkdirSync(secondGraph, { recursive: true });
      fs.writeFileSync(firstArchive, "reviewed archive bytes");
      fs.writeFileSync(secondArchive, "reviewed archive bytes");

      const firstInstallPath = stageReviewedArchiveForInstall(firstGraph, firstArchive, 0);
      const secondInstallPath = stageReviewedArchiveForInstall(secondGraph, secondArchive, 0);

      expect(firstInstallPath).toBe(
        `.${path.sep}${path.join("reviewed-archives", "0-fixture-1.0.0.tgz")}`,
      );
      expect(secondInstallPath).toBe(firstInstallPath);
      expect(firstInstallPath).not.toContain(root);
      expect(fs.readFileSync(path.join(firstGraph, firstInstallPath))).toEqual(
        fs.readFileSync(path.join(secondGraph, secondInstallPath)),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
const CHECKED_IN_POLICY = parseAuditExceptionRegistry(
  fs.readFileSync(path.join(REPO_ROOT, "ci", "npm-audit-exceptions.json"), "utf-8"),
);
const EMPTY_POLICY: AuditExceptionRegistry = { schemaVersion: 1, exceptions: [] };
const NOW = new Date("2026-07-21T12:00:00Z");
const NPM_INTEGRITY =
  "sha512-uIXokLlBj6FpNUTQX1PmT5pz7BlIN9QlixX+zdaSNHsd0qUXsbDLr50xzY6Sw7cJVr0uzHKDOle0swmPW/p5Qw==";

function withInstalledGraph(
  packages: Readonly<Record<string, string>>,
  run: (directory: string) => void,
): void {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-reviewed-audit-test-"));
  try {
    for (const [name, version] of Object.entries(packages)) {
      const packageDirectory = path.join(directory, "node_modules", ...name.split("/"));
      fs.mkdirSync(packageDirectory, { recursive: true });
      fs.writeFileSync(
        path.join(packageDirectory, "package.json"),
        `${JSON.stringify({ name, version })}\n`,
      );
    }
    run(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function highFindingReport(
  advisory = "GHSA-aaaa-bbbb-cccc",
  packageName = "vulnerable-package",
  range = "<=1.0.0",
) {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      parent: {
        name: "parent",
        severity: "high",
        isDirect: true,
        via: [packageName],
        effects: [],
        nodes: ["node_modules/parent"],
      },
      [packageName]: {
        name: packageName,
        severity: "high",
        isDirect: false,
        via: [
          {
            source: 123456,
            name: packageName,
            dependency: packageName,
            title: "test advisory",
            url: `https://github.com/advisories/${advisory}`,
            severity: "high",
            range,
          },
        ],
        effects: ["parent"],
        nodes: [`node_modules/${packageName}`],
      },
    },
    metadata: {
      vulnerabilities: { info: 0, low: 0, moderate: 0, high: 2, critical: 0 },
    },
  };
}

function exceptionPolicy(
  overrides: Readonly<Record<string, unknown>> = {},
): AuditExceptionRegistry {
  return parseAuditExceptionRegistry(
    JSON.stringify({
      schemaVersion: 1,
      exceptions: [
        {
          advisory: "GHSA-aaaa-bbbb-cccc",
          package: "vulnerable-package",
          installedVersion: "1.0.0",
          graph: "test-graph",
          severity: "high",
          decision: "temporary-risk-acceptance",
          expires: "2026-07-28",
          owner: "security-maintainers",
          trackingIssue: "https://github.com/NVIDIA/NemoClaw/issues/1234",
          rationale: "The fix is in validation.",
          compensatingControls: ["The vulnerable input is rejected before this package runs."],
          ...overrides,
        },
      ],
    }),
    NOW,
  );
}

describe("npm audit gate", () => {
  it.each(["GHSA-3jxr-9vmj-r5cp", "GHSA-mh99-v99m-4gvg"])(
    "blocks the retired brace-expansion advisory %s in the CLI graph (#8116)",
    (advisory) => {
      withInstalledGraph({ parent: "2.0.0", "brace-expansion": "5.0.7" }, (directory) => {
        const result = evaluateAuditPolicy({
          directory,
          exceptionPolicy: CHECKED_IN_POLICY,
          exceptionPolicySha256: "a".repeat(64),
          graph: "nemoclaw-cli",
          report: highFindingReport(advisory, "brace-expansion", "<=5.0.7"),
          threshold: "high",
        });
        expect(result.status).toBe("blocked");
        expect(result.unacceptedBlockingAdvisories).toContainEqual({
          advisory,
          package: "brace-expansion",
          installedVersion: "5.0.7",
          severity: "high",
        });
      });
    },
  );

  const npmCallers = {
    "node_modules/npm": "12.2.1",
    "node_modules/npm/node_modules/libnpmdiff": "9.0.4",
    "node_modules/npm/node_modules/node-gyp": "13.0.0",
    "node_modules/npm/node_modules/pacote": "22.0.0",
  };
  const reviewedCallers: Record<string, Record<string, string>> = {
    "openclaw-runtime": { "node_modules/openclaw": "2026.10.5", ...npmCallers },
    "openclaw-migration-2026.9.5-runtime": { "node_modules/openclaw": "2026.9.5" },
    "openclaw-migration-2026.9.7-runtime": { "node_modules/openclaw": "2026.9.7", ...npmCallers },
  };
  const tarPolicy = {
    ...CHECKED_IN_POLICY,
    exceptions: CHECKED_IN_POLICY.exceptions.filter(
      ({ advisory }) => advisory === "GHSA-25mm-r35j-6hgm",
    ),
  };
  const activeTarGraphs = tarPolicy.exceptions.map(({ graph }) => graph);

  it("limits the tar advisory to reviewed graphs", () => {
    expect(() =>
      assertExceptionGraphs(
        tarPolicy,
        new Set([...Object.keys(reviewedCallers), "reviewed-archive-graph"]),
      ),
    ).not.toThrow();
  });

  describe.each(Object.entries(reviewedCallers))(
    "tar consumers in %s",
    (graph, expectedCallers) => {
      it.runIf(activeTarGraphs.includes(graph))(
        "retains the evaluated tar callers while the exception is active",
        () => {
          const cwd = path.join(REPO_ROOT, "agents/openclaw", graph);
          const npmCli = windowsNpmCli(cwd, "npm", process.env);
          const args = [
            "query",
            ':has(> #tar[version="7.5.22"])',
            "--package-lock-only",
            "--offline",
          ];
          const result = execFileSync(
            npmCli ? process.execPath : "npm",
            npmCli ? [npmCli, ...args] : args,
            {
              cwd,
              encoding: "utf-8",
              timeout: 30_000,
            },
          );
          const callers = JSON.parse(result) as { location: string; version: string }[];
          expect(
            Object.fromEntries(callers.map(({ location, version }) => [location, version])),
          ).toEqual(expectedCallers);
        },
      );
    },
  );

  it("fails at high or critical findings while retaining lower severities", () => {
    const report = {
      metadata: {
        vulnerabilities: { info: 3, low: 2, moderate: 1, high: 4, critical: 5 },
      },
    };
    const counts = vulnerabilityCounts(report);
    expect(exceedsAuditThreshold(counts, CONFIG.severityThreshold)).toBe(9);
    expect(exceedsAuditThreshold(counts, "critical")).toBe(5);
  });

  it("accepts npm's nonzero audit status when a complete finding report explains it", () => {
    const report = {
      metadata: {
        vulnerabilities: { info: 0, low: 1, moderate: 0, high: 0, critical: 0 },
      },
    };
    expect(parseAuditReport({ status: 1, stderr: "", stdout: JSON.stringify(report) })).toEqual(
      report,
    );
  });

  it("accepts a complete clean npm audit report", () => {
    const report = {
      vulnerabilities: {},
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
      },
    };

    expect(
      classifyNpmAuditResponse({ status: 0, stderr: "", stdout: JSON.stringify(report) }),
    ).toEqual({ report });
  });

  it.each(["EAI_AGAIN", "ECONNRESET", "ECONNREFUSED"])(
    "classifies the %s registry error without exposing its message (#11088)",
    (transport) => {
      const secret = "https://audit-user:registry-secret@registry.example/private";
      const classified = classifyNpmAuditResponse({
        status: 1,
        stderr: `authorization: Bearer stderr-secret for ${secret}`,
        stdout: JSON.stringify({
          message: `request to ${secret} failed, reason: ${transport}`,
          error: { summary: "", detail: "" },
        }),
      });

      expect(classified).toEqual({
        failure: {
          diagnostic: expect.stringMatching(
            new RegExp(
              `^exit=1 stdout-bytes=\\d+ stdout-sha256=[a-f0-9]{64} condition=registry-network-error transport=${transport} required-field=metadata:missing$`,
            ),
          ),
          reason: "registry-network-error",
          retryable: true,
        },
      });
      expect(JSON.stringify(classified)).not.toContain("audit-user");
      expect(JSON.stringify(classified)).not.toContain("registry-secret");
      expect(JSON.stringify(classified)).not.toContain("stderr-secret");
      expect(JSON.stringify(classified)).not.toContain("registry.example");
    },
  );

  it.each([
    ["missing metadata", {}],
    [
      "invalid severity count",
      { metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: "0", critical: 0 } } },
    ],
  ])("rejects %s", (_label, report) => {
    expect(() =>
      parseAuditReport({ status: 0, stderr: "", stdout: JSON.stringify(report) }),
    ).toThrow(/incomplete-report.*required-field=metadata/);
  });

  it.each([
    ["empty output", "", "empty-output"],
    ["truncated JSON", '{"metadata":{"vulnerabilities":', "invalid-json"],
  ])("classifies %s for the bounded retry policy", (_label, stdout, reason) => {
    expect(classifyNpmAuditResponse({ status: 1, stderr: "", stdout })).toEqual({
      failure: {
        diagnostic: expect.stringContaining(`condition=${reason}`),
        reason,
        retryable: false,
      },
    });
  });

  it("retries an empty registry lookup response with bounded backoff", () => {
    const completeReport = {
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
      },
    };
    const sensitiveStderr =
      "request failed with EAI_AGAIN for https://audit-user:secret-token@registry.example/\n\u001b[31mstderr detail";
    const responses = [
      {
        status: 1,
        stderr: sensitiveStderr,
        stdout: "",
      },
      { status: 0, stderr: "", stdout: JSON.stringify(completeReport) },
    ];
    const delays: number[] = [];
    const warnings: string[] = [];
    let attempt = 0;

    const audit = runNpmAuditWithRetry({
      run: () => responses[attempt++] as (typeof responses)[number],
      wait: (delayMs) => delays.push(delayMs),
      warn: (message) => warnings.push(message),
    });

    expect(attempt).toBe(2);
    expect(delays).toEqual([1_000]);
    expect(warnings).toEqual([
      expect.stringMatching(
        /^npm audit scan failed on attempt 1\/2; retrying in 1000 ms \(reason=registry-network-error; exit=1 stdout-bytes=0 stdout-sha256=[a-f0-9]{64} condition=registry-network-error transport=EAI_AGAIN\)$/,
      ),
    ]);
    const warningOutput = warnings.join("\n");
    expect(warningOutput).not.toContain("audit-user");
    expect(warningOutput).not.toContain("secret-token");
    expect(warningOutput).not.toContain("registry.example");
    expect(warningOutput).not.toContain("\u001b");
    expect(audit.failure).toBeUndefined();
    expect(audit.report).toEqual(completeReport);
    expect(audit.result).toEqual(responses[1]);
  });

  it("does not retry a complete blocking vulnerability report", () => {
    let attempts = 0;
    const report = highFindingReport();

    const audit = runNpmAuditWithRetry({
      run: () => {
        attempts += 1;
        return { status: 1, stderr: "", stdout: JSON.stringify(report) };
      },
      wait: () => {
        throw new Error("complete reports must not back off");
      },
      warn: () => {
        throw new Error("complete reports must not emit retry warnings");
      },
    });

    expect(attempts).toBe(1);
    expect(audit.failure).toBeUndefined();
    expect(audit.report).toEqual(report);
    withInstalledGraph({ parent: "2.0.0", "vulnerable-package": "1.0.0" }, (directory) => {
      expect(
        evaluateAuditPolicy({
          directory,
          exceptionPolicy: EMPTY_POLICY,
          exceptionPolicySha256: "a".repeat(64),
          graph: "test-graph",
          report,
          threshold: "high",
        }).status,
      ).toBe("blocked");
    });
  });

  it("gives each audit process ten minutes to complete", () => {
    expect(NPM_AUDIT_ATTEMPT_TIMEOUT_MS).toBe(600_000);
    expect(npmAuditProcessOptions("/tmp/audit-graph")).toMatchObject({
      cwd: "/tmp/audit-graph",
      timeout: 600_000,
    });
  });

  it("gives every audit workflow enough time for both attempts and evidence upload", () => {
    const retryBudgetMs =
      NPM_AUDIT_ATTEMPT_TIMEOUT_MS * (NPM_AUDIT_RETRY_DELAYS_MS.length + 1) +
      NPM_AUDIT_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0);
    const minimumJobTimeoutMinutes = Math.ceil(retryBudgetMs / 60_000) + 4;
    const callers = reviewedNpmAuditWorkflowDeadlines(path.join(REPO_ROOT, ".github", "workflows"));

    expect(callers).toHaveLength(6);
    expect(Math.min(...callers.map(({ timeoutMinutes }) => timeoutMinutes))).toBeGreaterThanOrEqual(
      minimumJobTimeoutMinutes,
    );
  });

  it("retries a timed-out scanner process within the same budget", () => {
    const delays: number[] = [];
    const timeoutResult = {
      error: Object.assign(new Error("spawnSync npm ETIMEDOUT"), { code: "ETIMEDOUT" }),
      status: null,
      stderr: "",
      stdout: "",
    };
    const completeResult = {
      status: 0,
      stderr: "",
      stdout: JSON.stringify({
        metadata: {
          vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
        },
      }),
    };
    const responses = [timeoutResult, completeResult];
    let attempts = 0;

    const audit = runNpmAuditWithRetry({
      run: () => responses[attempts++]!,
      wait: (delayMs) => delays.push(delayMs),
      warn: () => {},
    });

    expect(attempts).toBe(2);
    expect(delays).toEqual([1_000]);
    expect(audit.failure).toBeUndefined();
  });

  it("does not retry non-timeout scanner spawn errors", () => {
    const waits: number[] = [];
    const warnings: string[] = [];
    const spawnError = Object.assign(new Error("spawnSync npm ENOENT"), { code: "ENOENT" });
    let attempts = 0;

    expect(() =>
      runNpmAuditWithRetry({
        run: () => {
          attempts += 1;
          return {
            error: spawnError,
            status: null,
            stderr: "npm was not found",
            stdout: "",
          };
        },
        wait: (delayMs) => waits.push(delayMs),
        warn: (message) => warnings.push(message),
      }),
    ).toThrow("spawnSync npm ENOENT");

    expect(attempts).toBe(1);
    expect(waits).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("fails closed after the bounded registry-network retry budget is exhausted (#11088)", () => {
    const delays: number[] = [];
    let attempts = 0;

    const audit = runNpmAuditWithRetry({
      run: () => {
        attempts += 1;
        return {
          status: 1,
          stderr: "registry-token=terminal-stderr-secret",
          stdout: JSON.stringify({
            message: "request failed with ECONNRESET and terminal-message-secret",
            error: {
              summary: "registry-token=terminal-summary-secret",
              detail: "authorization: bearer terminal-detail-secret",
            },
          }),
        };
      },
      wait: (delayMs) => delays.push(delayMs),
      warn: () => {},
    });

    expect(attempts).toBe(2);
    expect(delays).toEqual([1_000]);
    expect(audit.report).toBeUndefined();
    expect(audit.failure?.message).toMatch(
      /^npm audit scan failed after 2 attempts \(reason=registry-network-error; exit=1 stdout-bytes=\d+ stdout-sha256=[a-f0-9]{64} condition=registry-network-error transport=ECONNRESET required-field=metadata:missing\)$/,
    );
    expect(audit.failure?.message).not.toContain("terminal-stderr-secret");
    expect(audit.failure?.message).not.toContain("terminal-summary-secret");
    expect(audit.failure?.message).not.toContain("terminal-detail-secret");
    expect(audit.failure?.message).not.toContain("terminal-message-secret");
  });

  it.each([
    ["missing metadata", {}],
    [
      "malformed severity count",
      { metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: [], critical: 0 } } },
    ],
    ["unknown npm error document", { error: { summary: "unsupported response" } }],
  ])("does not retry deterministic %s responses (#11088)", (_label, report) => {
    const delays: number[] = [];
    const warnings: string[] = [];
    let attempts = 0;

    const audit = runNpmAuditWithRetry({
      run: () => {
        attempts += 1;
        return { status: 1, stderr: "", stdout: JSON.stringify(report) };
      },
      wait: (delayMs) => delays.push(delayMs),
      warn: (message) => warnings.push(message),
    });

    expect(attempts).toBe(1);
    expect(delays).toEqual([]);
    expect(warnings).toEqual([]);
    expect(audit.report).toBeUndefined();
    expect(audit.failure?.message).toMatch(/failed closed on attempt 1\/2 without retry/);
  });

  describe("mixed installed tar versions (#15004)", () => {
    function withMixedVersions(run: (directory: string) => void): void {
      withInstalledGraph({ parent: "1.0.0", tar: "7.5.21" }, (directory) => {
        const privateTar = path.join(directory, "node_modules/npm/node_modules/tar");
        fs.mkdirSync(privateTar, { recursive: true });
        fs.writeFileSync(
          path.join(privateTar, "package.json"),
          JSON.stringify({ name: "tar", version: "7.5.22" }),
        );
        run(directory);
      });
    }

    function mixedReport() {
      return {
        auditReportVersion: 2,
        vulnerabilities: {
          parent: { severity: "high", nodes: ["node_modules/parent"], via: ["tar"] },
          tar: {
            severity: "high",
            nodes: ["node_modules/tar", "node_modules/npm/node_modules/tar"],
            via: [
              {
                url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
                range: "<8.0.0",
                severity: "high",
              },
              {
                url: "https://github.com/advisories/GHSA-6wwr-g865-f46r",
                range: ">=7.5.22 <8.0.0",
                severity: "high",
              },
              {
                url: "https://github.com/advisories/GHSA-p96f-8xj2-g85p",
                range: ">=7.0.0 <8.0.0",
                severity: "moderate",
              },
            ],
          },
        },
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 2, critical: 0 } },
      };
    }

    function evaluate(
      directory: string,
      report = mixedReport(),
      policy: AuditExceptionRegistry = { schemaVersion: 1, exceptions: [] },
    ) {
      return evaluateAuditPolicy({
        directory,
        report,
        exceptionPolicy: policy,
        exceptionPolicySha256: "a".repeat(64),
        graph: "test-graph",
        threshold: "high",
      });
    }

    it("matches each advisory to affected versions and retains the full inventory", () => {
      withMixedVersions((directory) => {
        const report = mixedReport();
        const inventory = JSON.stringify(report);
        const result = evaluate(directory, report);
        expect(result.status).toBe("blocked");
        expect(result.unacceptedBlockingAdvisories).toEqual([
          {
            advisory: "GHSA-6wwr-g865-f46r",
            package: "tar",
            installedVersion: "7.5.22",
            severity: "high",
          },
          {
            advisory: "GHSA-aaaa-bbbb-cccc",
            package: "tar",
            installedVersion: "7.5.21",
            severity: "high",
          },
          {
            advisory: "GHSA-aaaa-bbbb-cccc",
            package: "tar",
            installedVersion: "7.5.22",
            severity: "high",
          },
        ]);
        expect(result.reported.moderate).toBe(1);
        expect(extractAdvisoryIds(report)).toContain("GHSA-p96f-8xj2-g85p");
        expect(JSON.stringify(report)).toBe(inventory);
      });
    });

    it.each<[string, string[]]>([
      ["<7.5.22", ["7.5.21"]],
      ["<=7.5.21", ["7.5.21"]],
      [">7.5.21", ["7.5.22"]],
      [">=7.5.22 <8.0.0", ["7.5.22"]],
      ["=7.5.22", ["7.5.22"]],
      ["7.5.21", ["7.5.21"]],
      [">=8.0.0", []],
    ])("matches release comparator range %s", (range, versions) => {
      withMixedVersions((directory) => {
        const report = mixedReport();
        report.vulnerabilities.tar.via[1].range = range;
        expect(
          evaluate(directory, report)
            .unacceptedBlockingAdvisories.filter(
              ({ advisory }) => advisory === "GHSA-6wwr-g865-f46r",
            )
            .map(({ installedVersion }) => installedVersion),
        ).toEqual(versions);
      });
    });

    it.each([
      undefined,
      "",
      " ",
      22,
      "invalid",
      "<7.0.0 || >=7.5.22",
      "<7.0.0 invalid",
      "<9007199254740992.0.0",
      "^7.5.22",
      ">=7.5.22-beta.1",
    ])("fails closed for affected range %s", (range) => {
      withMixedVersions((directory) => {
        const report = mixedReport();
        Object.assign(report.vulnerabilities.tar.via[1], { range });
        expect(() => evaluate(directory, report)).toThrow(/affected range/);
      });
    });

    it.each([undefined, "", "invalid", "7.5.22-beta.1", "9007199254740992.0.0"])(
      "fails closed for installed version %s",
      (version) => {
        withMixedVersions((directory) => {
          fs.writeFileSync(
            path.join(directory, "node_modules/npm/node_modules/tar/package.json"),
            JSON.stringify({ name: "tar", version }),
          );
          expect(() => evaluate(directory)).toThrow(/installed version/);
        });
      },
    );

    it("fails closed when installed package metadata is missing", () => {
      withMixedVersions((directory) => {
        fs.unlinkSync(path.join(directory, "node_modules/npm/node_modules/tar/package.json"));
        expect(() => evaluate(directory)).toThrow(/ENOENT/);
      });
    });

    it("rejects an exception for an unaffected installed version", () => {
      withMixedVersions((directory) => {
        const policy = exceptionPolicy({
          advisory: "GHSA-6wwr-g865-f46r",
          package: "tar",
          installedVersion: "7.5.21",
        });
        expect(() => evaluate(directory, mixedReport(), policy)).toThrow(
          /unused npm audit exceptions/,
        );
      });
    });

    it("accepts an affected version without suppressing other findings", () => {
      withMixedVersions((directory) => {
        const policy = exceptionPolicy({
          advisory: "GHSA-6wwr-g865-f46r",
          package: "tar",
          installedVersion: "7.5.22",
        });
        const result = evaluate(directory, mixedReport(), policy);
        expect(result.status).toBe("blocked");
        expect(result.acceptedAdvisories).toEqual(["GHSA-6wwr-g865-f46r"]);
        expect(
          result.unacceptedBlockingAdvisories.map(({ advisory, installedVersion }) => [
            advisory,
            installedVersion,
          ]),
        ).toEqual([
          ["GHSA-aaaa-bbbb-cccc", "7.5.21"],
          ["GHSA-aaaa-bbbb-cccc", "7.5.22"],
        ]);
      });
    });

    it("fails closed when a blocking consumer has no affected advisory", () => {
      withMixedVersions((directory) => {
        const report = mixedReport();
        report.vulnerabilities.tar.via = [
          { ...report.vulnerabilities.tar.via[0], range: ">=8.0.0" },
        ];
        expect(() => evaluate(directory, report)).toThrow(/no traceable advisory/);
      });
    });
  });

  it("accepts one exact blocking advisory and its propagated meta-vulnerability", () => {
    withInstalledGraph({ parent: "2.0.0", "vulnerable-package": "1.0.0" }, (directory) => {
      const result = evaluateAuditPolicy({
        directory,
        exceptionPolicy: exceptionPolicy(),
        exceptionPolicySha256: "a".repeat(64),
        graph: "test-graph",
        report: highFindingReport(),
        threshold: "high",
      });
      expect(result.status).toBe("accepted-exceptions");
      expect(result.acceptedAdvisories).toEqual(["GHSA-aaaa-bbbb-cccc"]);
      expect(result.unacceptedBlockingAdvisories).toEqual([]);
    });
  });

  it("does not let one exception suppress another blocking advisory", () => {
    withInstalledGraph(
      { parent: "2.0.0", "other-package": "3.0.0", "vulnerable-package": "1.0.0" },
      (directory) => {
        const report = highFindingReport() as Record<string, unknown>;
        const vulnerabilities = report.vulnerabilities as Record<string, unknown>;
        vulnerabilities["other-package"] = {
          name: "other-package",
          severity: "high",
          isDirect: false,
          via: [
            {
              source: 654321,
              name: "other-package",
              dependency: "other-package",
              title: "another advisory",
              url: "https://github.com/advisories/GHSA-dddd-eeee-ffff",
              severity: "high",
              range: "<=3.0.0",
            },
          ],
          effects: [],
          nodes: ["node_modules/other-package"],
        };
        const metadata = report.metadata as {
          vulnerabilities: { high: number };
        };
        metadata.vulnerabilities.high = 3;
        const result = evaluateAuditPolicy({
          directory,
          exceptionPolicy: exceptionPolicy(),
          exceptionPolicySha256: "a".repeat(64),
          graph: "test-graph",
          report,
          threshold: "high",
        });
        expect(result.status).toBe("blocked");
        expect(result.unacceptedBlockingAdvisories).toEqual([
          {
            advisory: "GHSA-dddd-eeee-ffff",
            installedVersion: "3.0.0",
            package: "other-package",
            severity: "high",
          },
        ]);
      },
    );
  });

  it("rejects an exception that does not match a reported finding", () => {
    withInstalledGraph({ parent: "2.0.0", "vulnerable-package": "1.0.0" }, (directory) => {
      expect(() =>
        evaluateAuditPolicy({
          directory,
          exceptionPolicy: exceptionPolicy({ installedVersion: "1.0.1" }),
          exceptionPolicySha256: "a".repeat(64),
          graph: "test-graph",
          report: highFindingReport(),
          threshold: "high",
        }),
      ).toThrow(/unused npm audit exceptions/);
    });
  });

  const migrationGraphs = new Set([
    "openclaw-migration-2026.9.5-runtime",
    "openclaw-migration-2026.9.7-runtime",
  ]);

  it.each([...migrationGraphs])("accepts configured versioned graph %s", (graph) => {
    expect(() => assertExceptionGraphs(exceptionPolicy({ graph }), migrationGraphs)).not.toThrow();
  });

  it("rejects an unconfigured migration version", () => {
    const unknown = exceptionPolicy({ graph: "openclaw-migration-2026.9.8-runtime" });
    expect(() => assertExceptionGraphs(unknown, migrationGraphs)).toThrow(/unknown graphs/);
  });

  it.each([
    "openclaw-2026..5-runtime",
    "openclaw-2026.9.x-runtime",
    "../openclaw",
    "openclaw-2026.9.5/runtime",
  ])("rejects malformed exception graph %s", (graph) => {
    expect(() => exceptionPolicy({ graph })).toThrow(/graph is invalid/);
  });

  it("rejects exception graph IDs outside the configured production inventory", () => {
    expect(() => assertExceptionGraphs(exceptionPolicy(), new Set(["production-graph"]))).toThrow(
      /unknown graphs: test-graph/,
    );
  });

  it.each([
    ["expired", { expires: "2026-07-20" }, /expired/],
    ["invalid date", { expires: "2026-02-31" }, /YYYY-MM-DD/],
    ["overlong", { expires: "2026-09-01" }, /within 30 days/],
    ["unknown field", { extra: true }, /unknown fields/],
    ["missing controls", { compensatingControls: undefined }, /compensatingControls is required/],
    ["foreign issue", { trackingIssue: "https://github.com/example/project/issues/1" }, /NemoClaw/],
  ])("rejects an %s exception", (_label, overrides, message) => {
    expect(() => exceptionPolicy(overrides)).toThrow(message);
  });

  it("rejects a missing exception registry instead of treating it as empty", () => {
    expect(() => readAuditExceptionRegistry(path.join(REPO_ROOT, "ci", "missing.json"))).toThrow(
      /ENOENT/,
    );
  });
});

describe("npm audit raw cache", () => {
  const npmIdentity = {
    npmArchiveSha256: "a".repeat(64),
    npmIntegrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
    npmVersion: "10.9.7",
    registryOrigin: "https://registry.npmjs.org/",
  };

  function fixture() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-audit-cache-"));
    fs.writeFileSync(path.join(directory, "package.json"), '{"name":"fixture"}\n');
    fs.writeFileSync(path.join(directory, "package-lock.json"), '{"lockfileVersion":3}\n');
    return directory;
  }

  function cliArgs(directory: string, ...extra: string[]) {
    return [
      "--directory",
      directory,
      "--exceptions",
      "exceptions.json",
      "--graph",
      "fixture",
      "--threshold",
      "high",
      ...extra,
    ];
  }

  it.each([
    ["flag", ["--cache", "cache.json"], {}],
    ["environment", [], { NEMOCLAW_NPM_AUDIT_CACHE_FILE: "cache.json" }],
  ] as const)(
    "loads the reviewed npm identity for a CLI cache configured by %s (#8253)",
    (_source, cacheArgs, environment) => {
      const directory = fixture();
      const auditConfigFile = path.join(directory, "reviewed-npm-audit.json");
      try {
        fs.writeFileSync(auditConfigFile, `${JSON.stringify(npmIdentity)}\n`);
        expect(
          parseReviewedNpmAuditCliArgs(
            cliArgs(directory, "--audit-config", auditConfigFile, ...cacheArgs),
            environment,
          ),
        ).toMatchObject({ cacheFile: "cache.json", reviewedNpmIdentity: npmIdentity });
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("rejects a CLI cache without the reviewed npm configuration", () => {
    expect(() => parseReviewedNpmAuditCliArgs(cliArgs(".", "--cache", "cache.json"), {})).toThrow(
      "npm audit cache requires --audit-config",
    );
  });

  it("rejects a standalone npm integrity argument", () => {
    expect(() =>
      parseReviewedNpmAuditCliArgs(cliArgs(".", "--npm-integrity", npmIdentity.npmIntegrity), {}),
    ).toThrow("unknown npm audit arguments: --npm-integrity");
  });

  it("rejects a truncated reviewed npm SHA-512 integrity", () => {
    expect(() => parseReviewedNpmIdentity({ ...npmIdentity, npmIntegrity: "sha512-A" })).toThrow(
      "npm audit configuration has an invalid npmIntegrity",
    );
  });

  it("shares strict reviewed npm validation with the image identity consumer", () => {
    const malformed = JSON.stringify({ ...npmIdentity, npmIntegrity: "sha512-A" });
    expect(() => parseReviewedNpmIdentityConfig(malformed)).toThrow(
      "npm audit configuration has an invalid npmIntegrity",
    );
    expect(() => resolveReviewedNpmImageIdentity(malformed)).toThrow(
      "npm audit configuration has an invalid npmIntegrity",
    );
  });

  it("fails closed when a cache caller omits the reviewed npm identity", () => {
    const directory = fixture();
    const exceptionFile = path.join(directory, "exceptions.json");
    try {
      fs.writeFileSync(exceptionFile, '{"schemaVersion":1,"exceptions":[]}\n');
      expect(() =>
        runReviewedNpmAudit({
          cacheFile: path.join(directory, "cache.json"),
          directory,
          exceptionFile,
          graph: "fixture",
          threshold: "high",
        }),
      ).toThrow("npm audit cache requires the reviewed npm identity");
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("replays an exact fresh raw result and reports cache evidence (#11028)", () => {
    const directory = fixture();
    try {
      const input = buildAuditCacheInput(
        directory,
        npmIdentity,
        "https://user:secret@registry.npmjs.org/private/path?token=query#fragment",
      );
      const filename = path.join(directory, "cache.json");
      const stdout = JSON.stringify({
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
      });
      fs.writeFileSync(
        filename,
        JSON.stringify({
          schemaVersion: 2,
          createdAt: "2026-07-21T11:00:00.000Z",
          input,
          result: { stdout, exitCode: 0 },
        }),
      );
      const hit = readAuditCache(filename, input, NOW);
      expect(hit?.result.stdout).toBe(stdout);
      expect(hit?.evidence).toMatchObject({ origin: "cache", ageMs: 3_600_000 });
      expect(input.argv).toEqual(NPM_AUDIT_ARGV);
      expect(input).toMatchObject(npmIdentity);
      expect(input.registryOrigin).toBe("https://registry.npmjs.org/");
      expect(JSON.stringify(input)).not.toContain("secret");
      expect(JSON.stringify(input)).not.toContain("private");
      expect(JSON.stringify(input)).not.toContain("query");
      expect(hit?.evidence.inputSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(hit?.evidence.responseSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["stale", -NPM_AUDIT_CACHE_MAX_AGE_MS],
    ["too far in the future", NPM_AUDIT_CACHE_FUTURE_SKEW_MS + 1],
  ])("rejects a %s record", (_label, createdOffset) => {
    const directory = fixture();
    try {
      const input = buildAuditCacheInput(directory, npmIdentity, "https://registry.npmjs.org/");
      const filename = path.join(directory, "cache.json");
      fs.writeFileSync(
        filename,
        JSON.stringify({
          schemaVersion: 2,
          createdAt: new Date(NOW.valueOf() + createdOffset).toISOString(),
          input,
          result: { stdout: "{}", exitCode: 0 },
        }),
      );
      expect(readAuditCache(filename, input, NOW)).toBeNull();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects malformed, extra-field, and input-mismatched records", () => {
    const directory = fixture();
    try {
      const input = buildAuditCacheInput(directory, npmIdentity, "https://registry.npmjs.org/");
      const filename = path.join(directory, "cache.json");
      fs.writeFileSync(filename, "not json");
      expect(readAuditCache(filename, input, NOW)).toBeNull();
      fs.writeFileSync(
        filename,
        JSON.stringify({
          schemaVersion: 2,
          createdAt: NOW.toISOString(),
          input,
          result: { stdout: "{}", exitCode: 0 },
          poison: process.env,
        }),
      );
      expect(readAuditCache(filename, input, NOW)).toBeNull();
      const changedInputs = [
        { ...input, npmArchiveSha256: "b".repeat(64) },
        { ...input, npmIntegrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}` },
        { ...input, npmVersion: "11.0.0" },
      ];
      fs.writeFileSync(
        filename,
        JSON.stringify({
          schemaVersion: 2,
          createdAt: NOW.toISOString(),
          input,
          result: { stdout: "{}", exitCode: 0 },
        }),
      );
      expect(changedInputs.map((changed) => readAuditCache(filename, changed, NOW))).toEqual([
        null,
        null,
        null,
      ]);
      fs.writeFileSync(path.join(directory, "package.json"), '{"name":"changed"}\n');
      expect(
        buildAuditCacheInput(directory, npmIdentity, "https://registry.npmjs.org/"),
      ).not.toEqual(input);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("npm audit provenance", () => {
  const detectionReport = {
    metadata: {
      vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 },
    },
    vulnerabilities: {
      "fast-uri": {
        via: [
          {
            source: 1104001,
            name: "fast-uri",
            url: "https://github.com/advisories/GHSA-4c8g-83qw-93j6",
          },
          "ajv",
        ],
      },
      ajv: { via: ["fast-uri"] },
      tar: {
        via: [
          { url: "https://github.com/advisories/GHSA-23hp-3jrh-7fpw" },
          { url: "https://github.com/advisories/GHSA-4c8g-83qw-93j6" },
        ],
      },
    },
  };

  it("extracts sorted unique GHSA ids from a report", () => {
    expect(extractAdvisoryIds(detectionReport)).toEqual([
      "GHSA-23hp-3jrh-7fpw",
      "GHSA-4c8g-83qw-93j6",
    ]);
  });

  it.each([
    ["a clean report", { metadata: { vulnerabilities: {} } }],
    ["a report without vulnerabilities", {}],
    ["string-only via chains", { vulnerabilities: { ajv: { via: ["fast-uri"] } } }],
    ["a malformed vulnerabilities value", { vulnerabilities: [1, 2] }],
  ])("extracts no advisory ids from %s", (_label, report) => {
    expect(extractAdvisoryIds(report as Record<string, unknown>)).toEqual([]);
  });

  it.each(["https://registry.npmjs.org/", "https://registry.npmjs.org"])(
    "derives the bulk advisory endpoint npm audit uses from %s",
    (registry) => {
      const endpoints = deriveAuditEndpoints(registry);
      expect(endpoints).toEqual({
        configuredRegistry: "https://registry.npmjs.org/",
        bulkAdvisoryEndpoint: "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk",
        note: expect.stringMatching(/bulk advisory endpoint.*no advisory data/s),
      });
    },
  );

  it("redacts registry URL credentials from retained provenance", () => {
    expect(deriveAuditEndpoints("https://audit-user:audit-token@registry.npmjs.org/")).toEqual({
      configuredRegistry: "https://registry.npmjs.org/",
      bulkAdvisoryEndpoint: "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk",
      note: expect.stringMatching(/bulk advisory endpoint.*no advisory data/s),
    });
  });

  it("places the provenance sidecar next to its raw report", () => {
    expect(provenanceSidecarPath("/tmp/artifacts/reviewed-archive-graph.json")).toBe(
      "/tmp/artifacts/reviewed-archive-graph.provenance.json",
    );
  });

  it("builds a complete provenance record for one audited graph", () => {
    const provenance = buildAuditProvenance({
      finishedAt: "2026-07-21T20:09:41.000Z",
      label: "reviewed archive graph",
      nodeVersion: "v24.22.1",
      npmIntegrity: NPM_INTEGRITY,
      npmVersion: "12.0.2",
      packageSpecs: ["openclaw@2026.6.10", "@openclaw/slack@2026.6.10"],
      rawReportPath: "reviewed-archive-graph.json",
      registry: "https://registry.npmjs.org/",
      report: detectionReport,
      startedAt: "2026-07-21T20:09:12.000Z",
    });
    expect(provenance).toEqual({
      schemaVersion: 2,
      scanner: {
        name: "npm audit",
        npmIntegrity: NPM_INTEGRITY,
        npmVersion: "12.0.2",
        nodeVersion: "v24.22.1",
      },
      registry: deriveAuditEndpoints("https://registry.npmjs.org/"),
      run: { startedAt: "2026-07-21T20:09:12.000Z", finishedAt: "2026-07-21T20:09:41.000Z" },
      graph: {
        label: "reviewed archive graph",
        packageSpecs: ["openclaw@2026.6.10", "@openclaw/slack@2026.6.10"],
      },
      rawReportPath: "reviewed-archive-graph.json",
      advisoryIds: ["GHSA-23hp-3jrh-7fpw", "GHSA-4c8g-83qw-93j6"],
    });
    expect(provenance).not.toHaveProperty("failure");
  });

  it("records a failure marker so a failed audit attempt still leaves provenance", () => {
    const provenance = buildAuditProvenance({
      failure: "npm audit failed without vulnerability findings: ECONNREFUSED",
      finishedAt: "2026-07-21T20:09:41.000Z",
      label: "reviewed archive graph",
      nodeVersion: "v24.22.1",
      npmIntegrity: NPM_INTEGRITY,
      npmVersion: "12.0.2",
      packageSpecs: ["openclaw@2026.6.10"],
      rawReportPath: "reviewed-archive-graph.json",
      registry: "https://registry.npmjs.org/",
      report: {},
      startedAt: "2026-07-21T20:09:12.000Z",
    });
    expect(provenance.failure).toBe(
      "npm audit failed without vulnerability findings: ECONNREFUSED",
    );
    expect(provenance.advisoryIds).toEqual([]);
  });

  it.each(["", "   "])(
    "records an unknown registry explicitly instead of deriving a nonsense endpoint (%j)",
    (registry) => {
      expect(deriveAuditEndpoints(registry)).toEqual({
        configuredRegistry: null,
        bulkAdvisoryEndpoint: null,
        note: expect.stringMatching(/registry could not be safely recorded/),
      });
    },
  );

  it("writes the failure sidecar before rethrowing when npm audit hard-fails", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-audit-provenance-"));
    const originalPath = process.env.PATH;
    try {
      const fakeBin = path.join(tempRoot, "bin");
      const exceptionFile = path.join(tempRoot, "exceptions.json");
      fs.mkdirSync(fakeBin);
      fs.writeFileSync(exceptionFile, `${JSON.stringify({ schemaVersion: 1, exceptions: [] })}\n`);
      // Fake npm: `npm audit` emits npm's parseable transport-error JSON and
      // exits 1; every other subcommand (registry introspection) fails hard.
      fs.writeFileSync(
        path.join(fakeBin, "npm"),
        [
          "#!/bin/sh",
          'test "$1" = "audit" && {',
          '  echo \'{"message":"request to https://audit-user:secret-token@registry.example failed: ECONNRESET","error":{"summary":"registry unreachable"}}\'',
          "  exit 1",
          "}",
          "exit 7",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      process.env.PATH = `${fakeBin}${path.delimiter}${originalPath}`;
      const reportPath = path.join(tempRoot, "graph.json");
      expect(() =>
        runReviewedNpmAudit({
          directory: tempRoot,
          exceptionFile,
          graph: "fixture-graph",
          provenance: {
            label: "fixture graph",
            nodeVersion: "v24.22.1",
            npmIntegrity: NPM_INTEGRITY,
            npmVersion: "12.0.2",
            packageSpecs: ["fixture@1.0.0"],
          },
          reportFile: reportPath,
          threshold: "high",
        }),
      ).toThrow(/failed after 2 attempts.*registry-network-error.*transport=ECONNRESET/);
      const sidecar = JSON.parse(
        fs.readFileSync(path.join(tempRoot, "graph.provenance.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(sidecar.failure).toMatch(
        /^npm audit scan failed after 2 attempts \(reason=registry-network-error; exit=1 stdout-bytes=\d+ stdout-sha256=[a-f0-9]{64} condition=registry-network-error transport=ECONNRESET required-field=metadata:missing\)$/,
      );
      expect(sidecar.failure).toContain("ECONNRESET");
      expect(sidecar.failure).not.toContain("registry unreachable");
      expect(sidecar.advisoryIds).toEqual([]);
      expect(sidecar.rawReportPath).toBe("graph.json");
      expect(sidecar.registry).toEqual(deriveAuditEndpoints("https://registry.yarnpkg.com"));
      const retainedFailure = fs.readFileSync(reportPath, "utf8");
      expect(retainedFailure).toMatch(/"reason": "registry-network-error"/);
      expect(retainedFailure).toContain("transport=ECONNRESET");
      expect(retainedFailure).not.toContain("audit-user");
      expect(retainedFailure).not.toContain("secret-token");
      expect(retainedFailure).not.toContain("registry.example");
      expect(retainedFailure).not.toContain("registry unreachable");
    } finally {
      process.env.PATH = originalPath;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
