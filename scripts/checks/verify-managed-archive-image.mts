#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "../..");

// Keep a failed child's captured report so the CI log names the failing proof input.
function rethrowWithOutput(error: unknown): never {
  const { stdout, stderr } = (error ?? {}) as { stdout?: unknown; stderr?: unknown };
  if (typeof stdout === "string") process.stdout.write(stdout);
  if (typeof stderr === "string") process.stderr.write(stderr);
  throw error;
}

const OPENCLAW_RUNTIME_ROOT = "/usr/local/lib/nemoclaw/openclaw-runtime";
const OPENCLAW_MIGRATION_ROOT = "/usr/local/lib/nemoclaw/openclaw-migrations/";

export type TarZstdCoverageRequirement = { graph: string; roots: readonly string[] };

// Map each audit graph with a GHSA-72fp-85cc-g945 not-affected entry to the image roots whose tar
// copies are its evidence. The CI-only archive graph's tar is private to npm, so any npm root counts.
export function tarZstdCoverageRequirements(
  notAffectedGraphs: readonly string[],
  npmRoots: readonly string[],
): TarZstdCoverageRequirement[] {
  const graphRoots: Record<string, readonly string[]> = {
    "openclaw-runtime": [OPENCLAW_RUNTIME_ROOT],
    "openclaw-migration-2026.9.5-runtime": [OPENCLAW_MIGRATION_ROOT + "2026.9.5"],
    "openclaw-migration-2026.9.7-runtime": [OPENCLAW_MIGRATION_ROOT + "2026.9.7"],
    "reviewed-archive-graph": npmRoots,
  };
  return notAffectedGraphs.map((graph) => {
    const roots = graphRoots[graph];
    assert(roots, "No managed image root is mapped for GHSA-72fp-85cc-g945 graph " + graph);
    return { graph, roots };
  });
}

// While GHSA-72fp-85cc-g945 is classified as not affected, the image must have native Zstandard
// support and every covered graph must have a tested tar copy, so a changed layout cannot pass by
// testing nothing.
export function assertTarZstdProofCoverage(
  record: unknown,
  requirements: readonly TarZstdCoverageRequirement[],
) {
  const { passed, tested, nativeZstdDecompress } = (record ?? {}) as {
    passed?: unknown;
    tested?: unknown;
    nativeZstdDecompress?: unknown;
  };
  assert.equal(passed, true, "GHSA-72fp-85cc-g945 tar proof did not pass");
  if (requirements.length === 0) return;
  assert.equal(
    nativeZstdDecompress,
    true,
    "GHSA-72fp-85cc-g945 is classified as not affected, but the image lacks zlib.ZstdDecompress",
  );
  const paths = Array.isArray(tested)
    ? tested
        .map((copy) => (copy as { path?: unknown }).path)
        .filter((p): p is string => typeof p === "string")
    : [];
  for (const { graph, roots } of requirements) {
    assert(
      paths.some((copy) => roots.some((owner) => copy.startsWith(owner + "/"))),
      `GHSA-72fp-85cc-g945 tar proof tested no in-range copy for ${graph} under ${roots.join(", ")}`,
    );
  }
}

function qualifyInstalledArchives(agent: string) {
  process.env.TMPDIR = "/tmp";
  const deadline = Date.now() + 10 * 60_000;
  const npmRoots = new Set<string>();
  const seen = new Set<string>();
  function inspectModules(directory: string) {
    if (!fs.existsSync(directory)) return;
    const real = fs.realpathSync(directory);
    if (seen.has(real)) return;
    seen.add(real);
    for (const entry of fs.readdirSync(real, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const location = path.join(real, entry.name);
      if (entry.name.startsWith("@")) {
        inspectModules(location);
        continue;
      }
      if (!fs.statSync(location).isDirectory()) continue;
      const manifest = path.join(location, "package.json");
      if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, "utf8")).name === "npm")
        npmRoots.add(fs.realpathSync(location));
      inspectModules(path.join(location, "node_modules"));
    }
  }
  function proof(name: string, ...inputs: string[]) {
    const timeout = Math.min(180_000, deadline - Date.now());
    assert(timeout > 0, "Archive image qualification exceeded its deadline");
    let output: string;
    try {
      output = execFileSync(process.execPath, [path.join(root, "test/helpers", name), ...inputs], {
        timeout,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      rethrowWithOutput(error);
    }
    process.stdout.write(output);
    return output;
  }
  inspectModules("/usr/local/lib/node_modules");
  inspectModules("/opt/nemoclaw/node_modules");
  const runtimeRoots: string[] = [];
  if (agent === "openclaw") {
    runtimeRoots.push(OPENCLAW_RUNTIME_ROOT);
    for (const version of ["2026.9.5", "2026.9.7"])
      runtimeRoots.push(OPENCLAW_MIGRATION_ROOT + version);
    for (const runtime of runtimeRoots) {
      assert(
        fs.existsSync(path.join(runtime, "node_modules/openclaw/package.json")),
        "Missing managed OpenClaw runtime: " + runtime,
      );
      inspectModules(path.join(runtime, "node_modules"));
    }
    const projects = "/sandbox/.openclaw/npm/projects";
    if (fs.existsSync(projects))
      for (const name of fs.readdirSync(projects))
        inspectModules(path.join(projects, name, "node_modules"));
  }
  assert(
    npmRoots.has(fs.realpathSync("/usr/local/lib/node_modules/npm")),
    "Base npm was not inventoried",
  );
  for (const npm of npmRoots) proof("managed-npm-archive-proof.mts", npm);
  for (const runtime of runtimeRoots) {
    proof("managed-worker-archive-proof.mts", path.join(runtime, "node_modules/openclaw/dist"));
    proof("managed-file-archive-proof.mts", runtime);
    proof("../support/openclaw-backup-archive-proof.mts", runtime);
    proof("managed-embedded-archive-proof.mts", runtime);
  }
  // The GHSA-72fp-85cc-g945 not-affected audit entries rely on this image's native Zstandard support.
  const zstdOutput = proof(
    "managed-zstd-archive-proof.mts",
    ...npmRoots,
    "/opt/nemoclaw/node_modules",
    ...runtimeRoots,
  );
  const exceptions = JSON.parse(
    fs.readFileSync(path.join(root, "ci/npm-audit-exceptions.json"), "utf8"),
  ) as { exceptions: { graph: string; advisory: string; decision: string }[] };
  // The audited graphs ship in the OpenClaw image; other agents only need a passing proof.
  const notAffectedGraphs =
    agent === "openclaw"
      ? exceptions.exceptions
          .filter(
            ({ advisory, decision }) =>
              advisory === "GHSA-72fp-85cc-g945" && decision === "not-affected",
          )
          .map(({ graph }) => graph)
      : [];
  assertTarZstdProofCoverage(
    JSON.parse(zstdOutput.trim().split("\n").at(-1) ?? ""),
    tarZstdCoverageRequirements(notAffectedGraphs, [...npmRoots]),
  );
  console.log(
    JSON.stringify({
      agent,
      npmRoots: [...npmRoots],
      openclawRuntimes: runtimeRoots,
      result: "pass",
    }),
  );
}

export function verifyManagedArchiveImage(image: string, platform: string, agent: string) {
  assert(
    /^sha256:[a-f0-9]{64}$/.test(image),
    "Archive qualification requires a local immutable image ID",
  );
  assert(/^linux\/(amd64|arm64)$/.test(platform), "Unsupported archive qualification platform");
  assert(
    ["openclaw", "hermes", "pi", "langchain-deepagents-code"].includes(agent),
    "Unsupported managed agent",
  );
  assert(!root.includes(","), "Docker bind source contains a comma");
  const inspected = JSON.parse(
    execFileSync("docker", ["image", "inspect", image], { encoding: "utf8", timeout: 30_000 }),
  );
  assert.equal(inspected.length, 1);
  assert.equal(inspected[0].Id, image, "Local image identity changed");
  assert.equal(
    `${inspected[0].Os}/${inspected[0].Architecture}`,
    platform,
    "Local image platform differs",
  );
  let result: string;
  try {
    result = execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--pull",
        "never",
        "--network",
        "none",
        "--platform",
        platform,
        "--memory",
        "2g",
        "--memory-swap",
        "2g",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=1073741824,mode=1777",
        "--mount",
        `type=bind,source=${root},target=/nemoclaw-archive-proof,readonly`,
        "--entrypoint",
        "/usr/local/bin/node",
        image,
        "/nemoclaw-archive-proof/scripts/checks/verify-managed-archive-image.mts",
        "--inside",
        agent,
      ],
      { timeout: 11 * 60_000, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
    );
  } catch (error) {
    process.stdout.write(JSON.stringify({ image, platform, agent }) + "\n");
    rethrowWithOutput(error);
  }
  process.stdout.write(JSON.stringify({ image, platform, agent }) + "\n" + result);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--inside") qualifyInstalledArchives(process.argv[3] ?? "");
  else
    verifyManagedArchiveImage(process.argv[2] ?? "", process.argv[3] ?? "", process.argv[4] ?? "");
}
