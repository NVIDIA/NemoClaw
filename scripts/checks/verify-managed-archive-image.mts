#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "../..");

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
  function proof(name: string, input: string) {
    const timeout = Math.min(180_000, deadline - Date.now());
    assert(timeout > 0, "Archive image qualification exceeded its deadline");
    const command = [process.execPath, path.join(root, "test/helpers", name), input];
    // Embedded workers measure each layout inside its own process. For other
    // callers Linux reports the largest peak among the child and its waited-for descendants.
    if (name !== "managed-embedded-archive-proof.mts") {
      command.unshift(
        "/usr/bin/python3",
        "-I",
        "-c",
        `
import json, resource, subprocess, sys
subprocess.run(sys.argv[1:], check=True)
peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
print(json.dumps({"caller": sys.argv[2], "input": sys.argv[3], "peakKiB": peak}), flush=True)
if not 0 < peak <= 384 * 1024:
    sys.exit("Archive caller exceeded 384 MiB peak RSS")
`,
      );
    }
    execFileSync(command[0]!, command.slice(1), { timeout, stdio: "inherit" });
  }
  inspectModules("/usr/local/lib/node_modules");
  inspectModules("/opt/nemoclaw/node_modules");
  const runtimeRoots: string[] = [];
  if (agent === "openclaw") {
    runtimeRoots.push("/usr/local/lib/nemoclaw/openclaw-runtime");
    for (const version of ["2026.9.5", "2026.9.7"])
      runtimeRoots.push("/usr/local/lib/nemoclaw/openclaw-migrations/" + version);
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
  const limitBytes = Number(fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8"));
  const peakBytes = Number(fs.readFileSync("/sys/fs/cgroup/memory.peak", "utf8"));
  const events = fs.readFileSync("/sys/fs/cgroup/memory.events", "utf8");
  assert.equal(limitBytes, 512 * 1024 * 1024);
  assert.match(events, /^oom_kill 0$/m);
  console.log(
    JSON.stringify({
      agent,
      limitBytes,
      peakBytes,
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
  const result = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--pull",
      "never",
      "--memory",
      "512m",
      "--memory-swap",
      "512m",
      "--env",
      "NEMOCLAW_ARCHIVE_MEMORY_PROOF=1",
      "--network",
      "none",
      "--platform",
      platform,
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--mount",
      "type=volume,destination=/tmp",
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
  process.stdout.write(JSON.stringify({ image, platform, agent }) + "\n" + result);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--inside") qualifyInstalledArchives(process.argv[3] ?? "");
  else
    verifyManagedArchiveImage(process.argv[2] ?? "", process.argv[3] ?? "", process.argv[4] ?? "");
}
