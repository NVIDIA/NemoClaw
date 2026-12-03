// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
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
  const dependency = "archive-proof-dependency";
  const dependencyBytes = gzipSync(
    Buffer.concat([
      rawEntry({
        name: "package/package.json",
        body: Buffer.from(JSON.stringify({ name: dependency, version: "1.0.0" })),
      }),
      rawEntry({ name: "package/trailing.txt", body: Buffer.from("transitive payload\n") }),
      Buffer.alloc(1024),
    ]),
  );
  const sourceBytes = gzipSync(
    Buffer.concat([
      rawEntry({
        name: "package/package.json",
        body: Buffer.from(
          JSON.stringify({
            ...manifest,
            dependencies: { [dependency]: "1.0.0" },
            scripts: {
              preinstall: "node -e \"require('fs').writeFileSync('script-ran', 'unsafe')\"",
            },
          }),
        ),
      }),
      rawEntry({ name: "package/trailing.txt", body: Buffer.from("root payload\n") }),
      Buffer.alloc(1024),
    ]),
  );
  const source = path.join(root, "source.tgz");
  const transitive = path.join(root, "transitive.tgz");
  await fs.writeFile(source, sourceBytes);
  await fs.writeFile(transitive, dependencyBytes);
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
        integrity: integrity(sourceBytes),
        dependencies: { [dependency]: "1.0.0" },
      },
      [`node_modules/${dependency}`]: {
        version: "1.0.0",
        resolved: `https://registry.npmjs.org/${dependency}/-/${dependency}-1.0.0.tgz`,
        integrity: integrity(dependencyBytes),
      },
    },
  };
  const lockPath = path.join(project, "package-lock.json");
  await fs.writeFile(lockPath, JSON.stringify(lock));
  await seedReviewedNpmCache(
    {
      archives: new Map([
        ["archive-proof@1.0.0", source],
        [`${dependency}@1.0.0`, transitive],
      ]),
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
    NEMOCLAW_MANAGED_NPM_ARCHIVES: "1",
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
    expectedIntegrity: integrity(sourceBytes),
    tarballUrl: lock.packages["node_modules/archive-proof"].resolved,
    label: "reviewed retrieval proof",
    npmExecutable: path.join(npmRoot, "bin/npm-cli.js"),
    env,
    tempDirectory: parent,
  };
  const retrieved = packReviewedNpmArchive(retrieval);
  assert.deepEqual(await fs.readFile(retrieved.archivePath), sourceBytes);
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
    await seedReviewedNpmCache({ archives: new Map([["archive-proof@1.0.0", ${JSON.stringify(poisonedSource)}], [${JSON.stringify(`${dependency}@1.0.0`)}, ${JSON.stringify(transitive)}]]), cacheDirectory: ${JSON.stringify(installCache)}, lockfilePath: ${JSON.stringify(poisonedLock)}, registryOrigin: "https://registry.npmjs.org/" }, cache.put);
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
      archives: new Map([
        ["archive-proof@1.0.0", source],
        [`${dependency}@1.0.0`, transitive],
      ]),
      cacheDirectory: installCache,
      lockfilePath: lockPath,
      registryOrigin: "https://registry.npmjs.org/",
    },
    put,
  );
  for (const command of ["install", "ci"]) {
    await npm([command, "--offline", "--ignore-scripts"]);
    assert.equal(
      await fs.readFile(path.join(project, "node_modules/archive-proof/trailing.txt"), "utf8"),
      "root payload\n",
    );
    assert.equal(
      await fs.readFile(path.join(project, `node_modules/${dependency}/trailing.txt`), "utf8"),
      "transitive payload\n",
    );
    assert.equal(
      await fs.stat(path.join(project, "node_modules/archive-proof/script-ran")).catch(() => null),
      null,
    );
  }
  const packed = JSON.parse((await npm(["pack", first, "--json"], root)).stdout);
  const packResult = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
  assert.deepEqual(packResult.files.map((file: { path: string }) => file.path).sort(), [
    "nested/package.json",
    "package.json",
    "trailing.txt",
  ]);
  const diff = await npm(["diff", `--diff=${first}`, `--diff=${second}`, "--color=false"]);
  assert.match(diff.stdout, /trailing\.txt/);
  assert.match(diff.stdout, /-complete original/);
  assert.match(diff.stdout, /\+complete replacement/);
  const invalid = packageBytes("hidden trailing payload\n", [
    rawEntry({ name: "PaxHeader", type: "x", body: record("size", "Infinity") }),
  ]);
  const malformed = [
    invalid,
    packageBytes("hidden trailing payload\n", [
      rawEntry({ name: "PaxHeader", type: "x", body: record("comment", "first\n12 size=0") }),
    ]),
    packageBytes("hidden trailing payload\n", [rawEntry({ name: "package/visible\0hidden" })]),
    packageBytes("hidden trailing payload\n", [
      rawEntry({ name: "package/ordinary", link: "unexpected" }),
    ]),
    packageBytes("hidden trailing payload\n", [
      rawEntry({ name: "PaxHeader", type: "g", body: record("path", "package/forged") }),
    ]),
    packageBytes("hidden trailing payload\n", [
      rawEntry({
        name: "PaxHeader",
        type: "x",
        body: record("linkpath", "a/".repeat(65) + "target"),
      }),
      rawEntry({ name: "package/link", type: "2" }),
    ]),
    packageBytes("hidden trailing payload\n", [
      rawEntry({ name: "PaxHeader", type: "x", body: record("path", "a/".repeat(65) + "payload") }),
    ]),
  ];
  for (const bytes of malformed) {
    await fs.writeFile(first, bytes);
    await assert.rejects(
      npm(["install", first, "--offline", "--ignore-scripts"]),
      /archive rejected/i,
    );
    await assert.rejects(npm(["pack", first, "--json"], root), /archive rejected/i);
    for (const inputs of [
      [first, second],
      [second, first],
    ])
      await assert.rejects(
        npm(["diff", `--diff=${inputs[0]}`, `--diff=${inputs[1]}`]),
        /archive rejected/i,
      );
  }
  // A substituted cache source must fail its reviewed digest before npm parses it.
  await fs.writeFile(source, invalid);
  const seed = () =>
    seedReviewedNpmCache(
      {
        archives: new Map([
          ["archive-proof@1.0.0", source],
          [`${dependency}@1.0.0`, transitive],
        ]),
        cacheDirectory: installCache,
        lockfilePath: lockPath,
        registryOrigin: "https://registry.npmjs.org/",
      },
      put,
    );
  await assert.rejects(seed(), /integrity mismatch/);
  lock.packages["node_modules/archive-proof"].integrity = integrity(invalid);
  await fs.writeFile(lockPath, JSON.stringify(lock));
  await seed();
  await assert.rejects(npm(["ci", "--offline", "--ignore-scripts"]), /archive rejected/i);
  await fs.writeFile(source, sourceBytes);
  lock.packages["node_modules/archive-proof"].integrity = integrity(sourceBytes);
  await fs.writeFile(lockPath, JSON.stringify(lock));
  await seed();
  await npm(["ci", "--offline", "--ignore-scripts"]);
  assert.equal(
    await fs.readFile(path.join(project, "node_modules/archive-proof/trailing.txt"), "utf8"),
    "root payload\n",
  );

  // Stage download reads its manifest before the ordinary package listing.
  // Serve fixture bytes locally so this exercises that earlier parser through the CLI.
  let stagedBytes = invalid;
  const server = createServer((_request, response) => response.end(stagedBytes));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    const stage = [
      "stage",
      "download",
      "12345678-1234-4234-8234-123456789abc",
      "--json",
      "--offline=false",
      `--registry=http://127.0.0.1:${address.port}`,
    ];
    await assert.rejects(npm(stage, root), /archive rejected/i);
    stagedBytes = clean;
    const inspected = await npm(stage, root);
    assert.match(inspected.stdout, /archive-proof/);
    assert(
      await fs.stat(
        path.join(root, "archive-proof-1.0.0-12345678-1234-4234-8234-123456789abc.tgz"),
      ),
    );
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await fs.writeFile(first, clean);
  await npm(["pack", first, "--json"], root);
  const actualNpm = JSON.parse(
    await fs.readFile(path.join(npmRoot, "package.json"), "utf8"),
  ).version;
  console.log(
    JSON.stringify({
      npm: actualNpm,
      tar: JSON.parse(
        await fs.readFile(path.join(npmRoot, "node_modules/tar/package.json"), "utf8"),
      ).version,
      offlineInstall: "pass",
      offlineCi: "pass",
      transitiveDependency: "pass",
      scriptsDisabled: "pass",
      cliPack: "pass",
      cliDiff: "pass",
      stageManifest: "pass",
      malformedCases: malformed.length,
      sourceSubstitutionDenied: "pass",
      cacheSubstitutionBeforeParserDenied: "pass",
      commandRetry: "pass",
    }),
  );
}
