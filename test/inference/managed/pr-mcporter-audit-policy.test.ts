// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readWorkflow, required, step } from "../../helpers/managed-image-publication-workflow";

const sourceLock = "candidate lock";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

const artifact = {
  label: "mcporter fixture",
  packageSpec: "mcporter@0.7.3",
  integrity: "sha512-" + Buffer.alloc(64, 1).toString("base64"),
  tarballUrl: "https://registry.npmjs.org/mcporter/-/mcporter-0.7.3.tgz",
};
const primary = { ...artifact, id: "mcporter-runtime", lockSha256: digest("base lock") };
const trusted = {
  severityThreshold: "high",
  exceptionFile: "trusted.json",
  lockedGraphs: [primary],
};

function runPolicyGuard(base: unknown, candidate: unknown, lock = sourceLock) {
  const workflow = readWorkflow("managed-images.yaml");
  const job = required(workflow.jobs?.["pr-build-and-entrypoint"], "missing PR image builder");
  const source = step(job, "Prepare same-run mcporter audit evidence").run ?? "";
  const script = required(source.match(/<<'NODE'\n([\s\S]*?)\nNODE/u)?.[1], "missing policy guard");
  const directory = mkdtempSync(path.join(tmpdir(), "nemoclaw-pr-audit-policy-"));
  const trustedPath = path.join(directory, "trusted.json");
  const candidatePath = path.join(directory, "candidate.json");
  const outputPath = path.join(directory, "output.json");
  const lockPath = path.join(directory, "package-lock.json");
  try {
    writeFileSync(trustedPath, JSON.stringify(base));
    writeFileSync(candidatePath, JSON.stringify(candidate));
    writeFileSync(lockPath, lock);
    const args = ["--input-type=module", "-", trustedPath, candidatePath, outputPath, lockPath];
    const result = spawnSync(process.execPath, args, { input: script, encoding: "utf8" });
    const output = existsSync(outputPath)
      ? JSON.parse(readFileSync(outputPath, "utf8"))
      : undefined;
    return { result, output };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  "retains audit policy with base replacement %s and candidate replacement %s",
  (withBaseReplacement, withCandidateReplacement) => {
    const replacement = { ...artifact, lockSha256: digest(sourceLock) };
    const base = {
      ...trusted,
      lockedGraphs: [{ ...primary, ...(withBaseReplacement ? { replacement } : {}) }],
    };
    const candidateGraph = {
      ...primary,
      lockSha256: digest(sourceLock),
      ...(withCandidateReplacement
        ? { replacement: { ...replacement, lockSha256: digest("future lock") } }
        : {}),
    };
    const candidate = {
      severityThreshold: "critical",
      exceptionFile: "untrusted.json",
      lockedGraphs: [candidateGraph],
    };
    const { result, output } = runPolicyGuard(base, candidate);
    expect(result.status, result.stderr).toBe(0);
    expect(output).toEqual({
      ...trusted,
      lockedGraphs: [{ ...primary, lockSha256: digest(sourceLock) }],
    });
  },
);

it.each([
  ["packageSpec", "mcporter@99.0.0"],
  ["integrity", "sha512-" + Buffer.alloc(64, 2).toString("base64")],
  ["tarballUrl", "https://example.invalid/mcporter-0.7.3.tgz"],
  ["signatureAudit", "skip"],
] as const)("rejects candidate primary %s drift before writing policy", (field, value) => {
  const candidate = {
    ...trusted,
    lockedGraphs: [{ ...primary, lockSha256: digest(sourceLock), [field]: value }],
  };
  const { result, output } = runPolicyGuard(trusted, candidate);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(
    "Candidate mcporter package identity differs from the trusted base",
  );
  expect(output).toBeUndefined();
});

it("selects a reviewed replacement matching the actual source lock", () => {
  const candidate = {
    ...trusted,
    lockedGraphs: [{ ...primary, replacement: { ...artifact, lockSha256: digest(sourceLock) } }],
  };
  const { result, output } = runPolicyGuard(trusted, candidate);
  expect(result.status, result.stderr).toBe(0);
  expect(output).toEqual({
    ...trusted,
    lockedGraphs: [{ ...primary, lockSha256: digest(sourceLock) }],
  });
});

it("rejects a source lock outside both candidate reviewed identities", () => {
  const candidate = {
    ...trusted,
    lockedGraphs: [{ ...primary, replacement: { ...artifact, lockSha256: digest(sourceLock) } }],
  };
  const { result, output } = runPolicyGuard(trusted, candidate, "unreviewed lock");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(
    "Source mcporter lock does not match a reviewed candidate identity",
  );
  expect(output).toBeUndefined();
});

it.each([
  ["packageSpec", "mcporter@99.0.0"],
  ["integrity", "sha512-" + Buffer.alloc(64, 2).toString("base64")],
  ["tarballUrl", "https://example.invalid/mcporter-0.7.3.tgz"],
] as const)("rejects selected replacement %s drift", (field, value) => {
  const candidate = {
    ...trusted,
    lockedGraphs: [
      { ...primary, replacement: { ...artifact, lockSha256: digest(sourceLock), [field]: value } },
    ],
  };
  const { result, output } = runPolicyGuard(trusted, candidate);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(
    "Candidate mcporter package identity differs from the trusted base",
  );
  expect(output).toBeUndefined();
});
