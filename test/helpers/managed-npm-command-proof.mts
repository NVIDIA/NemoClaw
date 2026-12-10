// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { seedReviewedNpmCache } from "../../scripts/lib/seed-reviewed-npm-cache.mts";
import {
  packReviewedNpmArchive,
  removeReviewedNpmArchive,
} from "../../scripts/lib/reviewed-npm-archive.mts";
import { rawEntry, record } from "./backup-archive-fixture.ts";

const execute = promisify(execFile);
const integrity = (bytes: Buffer) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

export async function verifyManagedNpmCommands(npmRoot: string, parent: string): Promise<void> {
  assert.equal(
    JSON.parse(await fs.readFile(path.join(npmRoot, "node_modules/tar/package.json"), "utf8"))
      .version,
    "8.1.0",
  );
  const root = path.join(parent, "commands");
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "global.npmrc"), "");
  const { default: cacache } = await import(
    pathToFileURL(path.join(npmRoot, "node_modules/cacache/lib/index.js")).href
  );
  const { put } = cacache as { put: Parameters<typeof seedReviewedNpmCache>[1] };
  const cache = path.join(root, "cache");
  await fs.mkdir(cache);
  const manifest = { name: "archive-proof", version: "1.0.0" };
  const packageBytes = (payload: string, metadata: Buffer[] = []) =>
    gzipSync(
      Buffer.concat([
        rawEntry({
          name: "package/nested/package.json",
          body: Buffer.from('{"name":"wrong-package","version":"99.0.0"}'),
        }),
        rawEntry({ name: "package/package.json", body: Buffer.from(JSON.stringify(manifest)) }),
        ...metadata,
        rawEntry({ name: "package/trailing.txt", body: Buffer.from(payload) }),
        Buffer.alloc(1024),
      ]),
    );
  const clean = packageBytes("complete original\n");
  const changed = packageBytes("complete replacement\n");
  const first = path.join(root, "first.tgz");
  const second = path.join(root, "second.tgz");
  await fs.writeFile(first, clean);
  await fs.writeFile(second, changed);
  const project = path.join(root, "project");
  await fs.mkdir(project);
  const projectManifest = {
    name: "managed-proof",
    version: "1.0.0",
    dependencies: { "archive-proof": "1.0.0" },
  };
  await fs.writeFile(path.join(project, "package.json"), JSON.stringify(projectManifest));
  const lock = {
    name: projectManifest.name,
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {
      "": projectManifest,
      "node_modules/archive-proof": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/archive-proof/-/archive-proof-1.0.0.tgz",
        integrity: integrity(clean),
      },
    },
  };
  const lockPath = path.join(project, "package-lock.json");
  await fs.writeFile(lockPath, JSON.stringify(lock));
  await seedReviewedNpmCache(
    {
      archives: new Map([["archive-proof@1.0.0", first]]),
      cacheDirectory: cache,
      lockfilePath: lockPath,
      registryOrigin: "https://registry.npmjs.org/",
    },
    put,
  );
  const installCache = path.join(root, "writable-cache");
  await fs.cp(cache, installCache, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: parent,
    NPM_CONFIG_CACHE: installCache,
    NPM_CONFIG_OFFLINE: "true",
    NPM_CONFIG_IGNORE_SCRIPTS: "true",
    NPM_CONFIG_USERCONFIG: "/dev/null",
    NPM_CONFIG_GLOBALCONFIG: path.join(root, "global.npmrc"),
    NPM_CONFIG_AUDIT: "false",
    NPM_CONFIG_FUND: "false",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
  };
  const npm = (args: string[], cwd = project, overrides: Record<string, string> = {}) =>
    execute(process.execPath, [path.join(npmRoot, "bin/npm-cli.js"), ...args], {
      cwd,
      env: { ...env, ...overrides },
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
    });
  const retrieval = {
    packageSpec: "archive-proof@1.0.0",
    expectedIntegrity: integrity(clean),
    tarballUrl: lock.packages["node_modules/archive-proof"].resolved,
    label: "reviewed retrieval proof",
    npmExecutable: path.join(npmRoot, "bin/npm-cli.js"),
    env,
    tempDirectory: parent,
  };
  const retrieved = packReviewedNpmArchive(retrieval);
  assert.deepEqual(await fs.readFile(retrieved.archivePath), clean);
  removeReviewedNpmArchive(retrieved);
  const poisonedBytes = packageBytes("must not be parsed", [
    rawEntry({ name: "PaxHeader", type: "x", body: record("size", "Infinity") }),
  ]);
  const poisonedSource = path.join(root, "poisoned.tgz");
  const poisonedLock = path.join(root, "poisoned-lock.json");
  await fs.writeFile(poisonedSource, poisonedBytes);
  await fs.writeFile(
    poisonedLock,
    JSON.stringify({
      ...lock,
      packages: {
        ...lock.packages,
        "node_modules/archive-proof": {
          ...lock.packages["node_modules/archive-proof"],
          integrity: integrity(poisonedBytes),
        },
      },
    }),
  );
  // Replace both metadata and cached bytes after the independent metadata check.
  // The supplier's new checksum agrees with the new bytes, but not the reviewed pin.
  const poison = `
    const { seedReviewedNpmCache } = await import(${JSON.stringify(new URL("../../scripts/lib/seed-reviewed-npm-cache.mts", import.meta.url).href)});
    const { default: cache } = await import(${JSON.stringify(pathToFileURL(path.join(npmRoot, "node_modules/cacache/lib/index.js")).href)});
    await seedReviewedNpmCache({ archives: new Map([["archive-proof@1.0.0", ${JSON.stringify(poisonedSource)}]]), cacheDirectory: ${JSON.stringify(installCache)}, lockfilePath: ${JSON.stringify(poisonedLock)}, registryOrigin: "https://registry.npmjs.org/" }, cache.put);
  `;
  assert.throws(
    () =>
      packReviewedNpmArchive(retrieval, (args, request) => {
        if (args[0] === "pack") {
          const changed = spawnSync(process.execPath, ["--input-type=module", "-e", poison], {
            env,
            encoding: "utf8",
            timeout: 30_000,
          });
          assert.equal(changed.status, 0, changed.stderr);
        }
        const result = spawnSync(
          process.execPath,
          [path.join(npmRoot, "bin/npm-cli.js"), ...args],
          { env: { ...env, ...request.env }, encoding: "utf8", timeout: 30_000 },
        );
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(result.stderr);
        return result.stdout;
      }),
    /Reviewed npm archive integrity mismatch/,
  );
  await seedReviewedNpmCache(
    {
      archives: new Map([["archive-proof@1.0.0", first]]),
      cacheDirectory: installCache,
      lockfilePath: lockPath,
      registryOrigin: "https://registry.npmjs.org/",
    },
    put,
  );
  const retried = packReviewedNpmArchive(retrieval);
  assert.deepEqual(await fs.readFile(retried.archivePath), clean);
  removeReviewedNpmArchive(retried);

  const diff = await npm(["diff", `--diff=${first}`, `--diff=${second}`, "--color=false"]);
  assert.match(diff.stdout, /-complete original/);
  assert.match(diff.stdout, /\+complete replacement/);
  await fs.writeFile(first, poisonedBytes);
  const otherBad = path.join(root, "other-bad.tgz");
  await fs.writeFile(otherBad, poisonedBytes);
  for (const inputs of [
    [first, second],
    [second, first],
    [first, otherBad],
  ])
    await assert.rejects(
      npm(["diff", `--diff=${inputs[0]}`, `--diff=${inputs[1]}`]),
      /archive rejected/i,
    );

  type Reader = (spec: string, options: Record<string, unknown>) => Promise<unknown>;
  const pacote = (
    await import(pathToFileURL(path.join(npmRoot, "node_modules/pacote/lib/index.js")).href)
  ).default as Record<"manifest" | "tarball", Reader>;
  const compare = (
    await import(pathToFileURL(path.join(npmRoot, "node_modules/libnpmdiff/lib/index.js")).href)
  ).default as (specs: string[], options: Record<string, unknown>) => Promise<string>;
  const scenarios = (["manifest", "tarball"] as const).flatMap((method) =>
    [0, 1].flatMap((badSide) =>
      [false, true].map((synchronous) => ({ method, badSide, synchronous })),
    ),
  );
  for (const { method, badSide, synchronous } of scenarios) {
    await fs.writeFile(first, method === "manifest" ? poisonedBytes : clean);
    const original = pacote[method];
    const gate = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const siblingDone = Promise.withResolvers<void>();
    let siblingFinished = false;
    let siblingStarted = false;
    let finished = false;
    pacote[method] = (spec, options) => {
      if (spec === first && synchronous) {
        failed.resolve();
        throw new Error("forced synchronous diff read failure");
      }
      return (async () => {
        if (spec === first) {
          try {
            if (method === "tarball") await fs.unlink(first);
            return await original(spec, options);
          } catch (error) {
            failed.resolve();
            throw error;
          }
        }
        siblingStarted = true;
        started.resolve();
        await gate.promise;
        try {
          return await original(spec, options);
        } finally {
          siblingFinished = true;
          siblingDone.resolve();
        }
      })();
    };
    const inputs = badSide === 0 ? [first, second] : [second, first];
    const outcome = compare(inputs, {
      cache: path.join(root, `diff-${method}-${badSide}-${synchronous}`),
      ignoreScripts: true,
    }).then(
      () => {
        finished = true;
        return undefined;
      },
      (error) => {
        finished = true;
        return error;
      },
    );
    try {
      await Promise.race([
        Promise.all([failed.promise, started.promise]),
        outcome.then(() => {
          throw new Error("diff returned without finishing both reads");
        }),
      ]);
      // Flush the failure's promise reactions while the sibling still owns its read.
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(finished, false, `${method} failure returned before the sibling finished`);
      gate.resolve();
      assert.match(String(await outcome), /archive rejected|ENOENT|synchronous/i);
      assert.equal(siblingFinished, true);
    } finally {
      gate.resolve();
      await outcome;
      if (siblingStarted) await siblingDone.promise;
      pacote[method] = original;
    }
  }
  assert.deepEqual(
    (await fs.readdir(parent)).filter(
      (name) =>
        name.startsWith("nemoclaw-archive-input-") ||
        name.startsWith("nemoclaw-reviewed-npm-pack-"),
    ),
    [],
  );
  console.log(
    JSON.stringify({
      npm: JSON.parse(await fs.readFile(path.join(npmRoot, "package.json"), "utf8")).version,
      tar: JSON.parse(
        await fs.readFile(path.join(npmRoot, "node_modules/tar/package.json"), "utf8"),
      ).version,
      validCacheReuse: "pass",
      cacheSubstitutionBeforeParserDenied: "pass",
      cliDiff: "pass",
      failedDiffSides: 2,
      bothDiffInputsFail: "pass",
      diffSettlementCases: scenarios.length,
      cleanup: "pass",
      cacheRecovery: "pass",
    }),
  );
}
