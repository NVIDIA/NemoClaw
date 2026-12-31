// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { qualifyBootstrap } from "./managed-bootstrap-archive-proof.mts";
import fs from "node:fs/promises";
import { findPackageJSON, registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { archive, linkDepthEntries } from "./backup-archive-fixture.ts";

const dist = path.join(path.resolve(process.argv[2]!), "node_modules/openclaw/dist");
const version = JSON.parse(await fs.readFile(path.join(dist, "../package.json"), "utf8")).version;
const files = await fs.readdir(dist);
const tarManifest = findPackageJSON("tar", pathToFileURL(path.join(dist, "index.mjs")));
assert(tarManifest, "OpenClaw tar package is missing");

// Expose the private packaged caller in memory. Keep its dependencies, archive
// handling and module URL intact, including in an image with a read-only root.
async function loadCaller(filename: string, symbols: string, recovery = false) {
  const url = pathToFileURL(path.join(dist, filename)).href;
  const hook = registerHooks({
    load(id, context, next) {
      const result = next(id, context);
      if (id === url)
        return {
          ...result,
          source:
            (recovery
              ? String(result.source).split(
                  "//#region src/infra/package-update-activation-sealed.ts",
                )[0] + "\ninit_bundle();"
              : Buffer.from(result.source as string).toString()) +
            "\nexport { " +
            symbols +
            " };\n",
        };
      return result;
    },
  });
  try {
    return await import(url);
  } finally {
    hook.deregister();
  }
}

const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "managed-file-archive-proof-"));
const filename = path.join(scratch, "artifact.tgz");
const bad = gzipSync(archive(linkDepthEntries(65, "gnu")));
async function assertScratchClean() {
  // OpenClaw may retain its per-user temp root. Only invocation-owned
  // staging and extraction directories must disappear.
  const entries = await fs.readdir(scratch, { recursive: true });
  assert.deepEqual(
    entries.filter((name) =>
      /^(nemoclaw-backup-input-|openclaw-claw-artifact-|openclaw-worker-npm-proof-)/.test(
        path.basename(name),
      ),
    ),
    [],
  );
}
const originalTmp = process.env.TMPDIR;
process.env.TMPDIR = scratch;
try {
  const projects = files.filter((name) => /^claws-cli\.project-.*\.mjs$/.test(name));
  assert.equal(projects.length, 1);
  const { extractBuiltClawArtifact } = await loadCaller(projects[0]!, "extractBuiltClawArtifact");
  await fs.writeFile(filename, bad);
  await assert.rejects(extractBuiltClawArtifact(filename), /Links are not allowed/);
  await assertScratchClean();
  await fs.writeFile(
    filename,
    gzipSync(archive([{ name: "package/payload", body: Buffer.from("clean") }])),
  );
  const artifact = await extractBuiltClawArtifact(filename);
  try {
    assert.equal(await fs.readFile(path.join(artifact.packageRoot, "payload"), "utf8"), "clean");
  } finally {
    if (artifact.dispose) await artifact.dispose();
    else await artifact[Symbol.asyncDispose]();
  }
  await assertScratchClean();

  if (version === "2026.9.5") {
    const candidates = [];
    for (const name of files.filter((name) => /^bootstrap-.*\.mjs$/.test(name))) {
      if (
        (await fs.readFile(path.join(dist, name), "utf8")).includes(
          "async function verifyPublishedNpmRelease(",
        )
      )
        candidates.push(name);
    }
    assert.equal(candidates.length, 1);
    const { verifyPublishedNpmRelease, WORKER_DEPLOY_ARTIFACT_PATHS, hashWorkerBundleManifest } =
      await loadCaller(
        candidates[0]!,
        "verifyPublishedNpmRelease, WORKER_DEPLOY_ARTIFACT_PATHS, hashWorkerBundleManifest",
      );
    await qualifyBootstrap(
      version,
      scratch,
      WORKER_DEPLOY_ARTIFACT_PATHS,
      hashWorkerBundleManifest,
      verifyPublishedNpmRelease,
    );
    await assertScratchClean();
  }
  if (version === "2026.9.7") {
    // The sealed executable starts its recovery CLI at module scope. Load
    // only the packaged definitions preceding that entry point.
    const recovery = await loadCaller(
      "package-update-activation-recovery.mjs",
      "verifyPublishedNpmRelease, WORKER_BUNDLE_ARTIFACT_PATHS, hashWorkerBundleManifest",
      true,
    );
    await qualifyBootstrap(
      version,
      scratch,
      recovery.WORKER_BUNDLE_ARTIFACT_PATHS,
      recovery.hashWorkerBundleManifest,
      recovery.verifyPublishedNpmRelease,
    );
  }
  console.log(
    JSON.stringify({
      advisory: "GHSA-xm6h-2993-3ch9",
      version,
      tarManifest,
      tarVersion: JSON.parse(await fs.readFile(tarManifest, "utf8")).version,
      projectArtifact: "pass",
      standaloneBootstrap: version === "2026.9.5" ? "pass" : "absent",
      recoveryBootstrap: version === "2026.9.7" ? "pass" : "absent",
    }),
  );
} finally {
  if (originalTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmp;
  await fs.rm(scratch, { recursive: true, force: true });
}
