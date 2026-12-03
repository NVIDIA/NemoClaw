// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { createServer } from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import { findPackageJSON } from "node:module";
import { archive, linkDepthEntries, rawEntry, record } from "./backup-archive-fixture.ts";

const npmRoot = path.resolve(process.argv[2]!);
const load = async (filename: string) =>
  (await import(pathToFileURL(path.join(npmRoot, filename)).href)).default;
const pacote = await load("node_modules/pacote/lib/index.js");
const cacache = await load("node_modules/cacache/lib/index.js");
const { getContents } = await load("lib/utils/tar.js");
const diffPackages = await load("node_modules/libnpmdiff/lib/index.js");
const makeDiffTarball = await load("node_modules/libnpmdiff/lib/tarball.js");
const readTarballs = await load("node_modules/libnpmdiff/lib/untar.js");
const installHeaders = await load("node_modules/node-gyp/lib/install.js");
// Count calls on the actual tar copy resolved by each npm consumer. A valid
// extraction below is the positive control for observing reserve().
let reservations = 0;
const tarCopies = new Map<string, string>();
for (const caller of [
  "node_modules/pacote/lib/fetcher.js",
  "lib/utils/tar.js",
  "node_modules/libnpmdiff/lib/untar.js",
  "node_modules/node-gyp/lib/install.js",
]) {
  const manifest = findPackageJSON("tar", pathToFileURL(path.join(npmRoot, caller)));
  assert(manifest, "Missing tar for " + caller);
  if (tarCopies.has(manifest)) continue;
  const pkg = JSON.parse(await fs.readFile(manifest, "utf8"));
  tarCopies.set(manifest, pkg.version);
  // npm loads the require export. Its ESM counterpart has its own prototype.
  const entry = path.join(path.dirname(manifest), pkg.exports["."].require.default);
  const { Unpack } = (await import(pathToFileURL(entry).href)).default;
  const { reservations: instance } = new Unpack();
  const prototype = Object.getPrototypeOf(instance);
  const reserve = prototype.reserve;
  prototype.reserve = function (...args: unknown[]) {
    reservations++;
    return reserve.apply(this, args);
  };
}
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "nemoclaw-npm-proof-"));
const originalTmpdir = process.env.TMPDIR;
process.env.TMPDIR = scratch;
const tarball = (body: string) =>
  gzipSync(
    Buffer.concat([
      rawEntry({
        name: "package/package.json",
        body: Buffer.from('{"name":"archive-proof","version":"1.0.0"}'),
      }),
      rawEntry({ name: "package/payload", body: Buffer.from(body) }),
      Buffer.alloc(1024),
    ]),
  );
const valid = tarball("accepted payload");
const next = tarball("changed payload");
const invalid = gzipSync(
  Buffer.concat([
    rawEntry({ name: "PaxHeader", type: "x", body: record("size", "Infinity") }),
    rawEntry({ name: "package/payload" }),
    Buffer.alloc(1024),
  ]),
);
const deep = gzipSync(archive(linkDepthEntries(65, "gnu", "2", "package/ln")));
const archivePath = path.join(scratch, "package.tgz");
const destination = path.join(scratch, "node_modules", "archive-proof");
const sentinel = path.join(destination, "sentinel");
let remoteBody = valid;
let remoteChecksum = "0".repeat(64);
let checksumRequests = 0;
let packageRequests = 0;
const server = createServer((request, response) => {
  if (request.url?.endsWith("SHASUMS256.txt")) {
    checksumRequests++;
    response.end(`${remoteChecksum}  node-v24.22.1-headers.tar.gz\n`);
  } else {
    if (request.url === "/package.tgz") packageRequests++;
    response.end(remoteBody);
  }
});
try {
  await fs.mkdir(destination, { recursive: true });
  await fs.writeFile(sentinel, "preserved");
  const cache = path.join(scratch, "cache");
  const opaque = Buffer.from("short opaque transport fixture");
  await fs.writeFile(archivePath, opaque);
  assert((await pacote.tarball(archivePath, { cache })).equals(opaque));
  await fs.writeFile(archivePath, valid);
  await assert.rejects(
    pacote.extract(archivePath, destination, {
      cache,
      integrity: "sha512-" + Buffer.alloc(64).toString("base64"),
    }),
    /integrity/i,
  );
  assert.equal(await fs.readFile(sentinel, "utf8"), "preserved");
  await fs.writeFile(archivePath, invalid);
  const copied = await pacote.tarball(archivePath, { cache });
  assert(copied.equals(invalid), "pacote must return identical bytes before a caller opens them");
  await assert.rejects(
    pacote.tarball(archivePath, {
      cache,
      integrity: "sha512-" + Buffer.alloc(64).toString("base64"),
    }),
    /integrity/i,
  );
  await assert.rejects(pacote.extract(archivePath, destination, { cache }), /archive rejected/i);
  assert.equal(await fs.readFile(sentinel, "utf8"), "preserved");
  await assert.rejects(
    getContents({ name: "archive-proof", version: "1.0.0" }, invalid),
    /archive rejected/i,
  );
  await assert.rejects(readTarballs([{ item: copied, prefix: "a/" }]), /archive rejected/i);
  await fs.writeFile(archivePath, deep);
  await assert.rejects(
    pacote.extract(archivePath, destination, { cache }),
    /Archive path exceeds its depth limit/,
  );
  assert.deepEqual(await fs.readdir(destination), ["sentinel"]);
  assert.equal(await fs.readFile(sentinel, "utf8"), "preserved");
  assert.equal(reservations, 0);
  await fs.writeFile(archivePath, valid);
  const createReadStream = fsSync.createReadStream;
  const failedReaders: fsSync.ReadStream[] = [];
  fsSync.createReadStream = ((...args: Parameters<typeof createReadStream>) => {
    const reader = createReadStream(...args);
    if (String(args[0]).endsWith("/archive.tar")) {
      failedReaders.push(reader);
      reader.pipe = (consumer) => {
        queueMicrotask(() => consumer.emit("error", new Error("forced extraction failure")));
        return consumer;
      };
    }
    return reader;
  }) as typeof createReadStream;
  try {
    await assert.rejects(
      pacote.extract(archivePath, destination, { cache }),
      /forced extraction failure/,
    );
    assert.equal(await fs.readFile(sentinel, "utf8"), "preserved");
    assert(failedReaders.length > 0, "the failing extraction must open a staged reader");
    assert(
      failedReaders.every((reader) => reader.destroyed),
      "failed extraction must destroy every staged reader",
    );
    await Promise.all(
      failedReaders.filter((reader) => !reader.closed).map((reader) => once(reader, "close")),
    );
  } finally {
    fsSync.createReadStream = createReadStream;
  }
  const nestedDependency = path.join(destination, "node_modules", "independent", "payload");
  await fs.mkdir(path.dirname(nestedDependency), { recursive: true });
  await fs.writeFile(nestedDependency, "nested payload");
  const beforeCleanExtraction = reservations;
  await pacote.extract(archivePath, destination, { cache });
  assert.equal(await fs.readFile(path.join(destination, "payload"), "utf8"), "accepted payload");
  assert(
    reservations > beforeCleanExtraction,
    "Clean package did not reach the observed tar reservation",
  );
  // Stock pacote clears existing package contents on a successful replacement.
  await assert.rejects(fs.stat(sentinel), { code: "ENOENT" });
  assert.equal(await fs.readFile(nestedDependency, "utf8"), "nested payload");
  const generated = await makeDiffTarball({ _resolved: destination }, { where: scratch });
  const unpacked = await readTarballs([{ item: generated, prefix: "a/" }]);
  assert.equal(unpacked.refs.get("a/payload").content, "accepted payload");
  // Both parallel fetches must finish before libnpmdiff releases the shared budget.
  for (const fetch of ["manifest", "tarball"] as const) {
    const { manifest, tarball } = pacote;
    const delayed = Promise.withResolvers<void>();
    const error = new Error("first fetch failed");
    let returned = false;
    try {
      pacote.manifest = async (spec: string) => ({ version: "1.0.0", _resolved: spec });
      pacote[fetch] = (spec: string) =>
        spec.endsWith("/first") ? Promise.reject(error) : delayed.promise;
      const result = assert.rejects(
        diffPackages(["https://example.invalid/first", "https://example.invalid/second"]).finally(
          () => {
            returned = true;
          },
        ),
        (cause) => cause === error,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      const returnedEarly = returned;
      delayed.resolve();
      await result;
      assert.equal(returnedEarly, false, `diff returned before the other ${fetch} settled`);
    } finally {
      delayed.resolve();
      Object.assign(pacote, { manifest, tarball });
    }
  }
  const repeated = gzipSync(
    Buffer.concat([
      rawEntry({
        name: "package/package.json",
        body: Buffer.from('{"name":"archive-proof","version":"1.0.0"}'),
      }),
      rawEntry({ name: "package/payload", body: Buffer.from("first") }),
      rawEntry({ name: "package//payload", body: Buffer.from("second") }),
      rawEntry({ name: "package/filtered", type: "2", link: "filtered/descendant" }),
      Buffer.alloc(1024),
    ]),
  );
  await fs.writeFile(archivePath, repeated);
  await pacote.extract(archivePath, destination, { cache });
  assert.equal(await fs.readFile(path.join(destination, "payload"), "utf8"), "second");
  assert.equal(await fs.lstat(path.join(destination, "filtered")).catch(() => null), null);
  // Delay the first entry while the installed tar parser receives multiple input turns.
  const tarPath = path.join(npmRoot, "node_modules/tar");
  const tar = await load(
    "node_modules/tar/" +
      JSON.parse(await fs.readFile(path.join(tarPath, "package.json"), "utf8")).main,
  );
  const { collectManagedArchive, readManagedTar } = await import(
    pathToFileURL(path.join(npmRoot, "lib/nemoclaw-archive.mjs")).href
  );
  const { constrainedMemory } = process;
  const { rss } = process.memoryUsage;
  const allocate = Buffer.allocUnsafeSlow;
  let resultAllocated = false;
  try {
    process.constrainedMemory = () => 512 * 1024 ** 2;
    process.memoryUsage.rss = () => 100 * 1024 ** 2;
    Buffer.allocUnsafeSlow = (size) => {
      if (size === valid.length) resultAllocated = true;
      return allocate(size);
    };
    const input = Readable.from(
      (async function* () {
        yield valid;
        // The caller used the remaining headroom while the archive was spooled to disk.
        process.memoryUsage.rss = () => 384 * 1024 ** 2 - valid.length + 1;
      })(),
    );
    await assert.rejects(collectManagedArchive(input), /memory budget/);
    assert.equal(resultAllocated, false);
  } finally {
    Buffer.allocUnsafeSlow = allocate;
    process.memoryUsage.rss = rss;
    process.constrainedMemory = constrainedMemory;
  }
  const slab = Buffer.alloc(4096);
  for (let i = 0; i < slab.length; i++) slab[i] = (i * 17 + (i >> 3)) & 255;
  const body = Buffer.concat(Array<Buffer>(512).fill(slab));
  for (const [bytes, emptyFiles] of [
    [body, 0],
    [Buffer.from("x"), 2048],
  ] as const) {
    const records = [rawEntry({ name: "package/first", body: bytes })];
    for (let i = 0; i < emptyFiles; i++) records.push(rawEntry({ name: "package/empty-" + i }));
    records.push(Buffer.alloc(1024));
    const payload = gzipSync(Buffer.concat(records));
    let seen = 0,
      delivered = 0,
      held = -1,
      pending = -1;
    const hash = createHash("sha256");
    const parser = tar.t({
      noResume: true,
      filter() {
        seen++;
        return true;
      },
      onReadEntry(entry: NodeJS.ReadableStream & { bufferLength: number }) {
        delivered++;
        const resume = () => {
          entry.on("data", (chunk) => hash.update(chunk));
          entry.resume();
        };
        if (delivered === 1)
          setTimeout(() => {
            held = entry.bufferLength;
            pending = seen - delivered;
            resume();
          }, 75);
        else resume();
      },
    });
    await readManagedTar(payload, parser);
    assert(held >= 0 && held <= 16 * 1024, "Paused archive payload exceeded one expanded block");
    assert(pending >= 0 && pending <= 32, "Paused archive queued more than one block of headers");
    assert.equal(delivered, emptyFiles + 1);
    assert.equal(hash.digest("hex"), createHash("sha256").update(bytes).digest("hex"));
  }
  const beforeListing = reservations;
  const contents = await getContents({ name: "archive-proof", version: "1.0.0" }, valid);
  assert.equal(contents.entryCount, 2);
  assert.equal(
    contents.unpackedSize,
    Buffer.byteLength('{"name":"archive-proof","version":"1.0.0"}') +
      Buffer.byteLength("accepted payload"),
  );
  const diff = await readTarballs([
    { item: valid, prefix: "a/" },
    { item: next, prefix: "b/" },
  ]);
  assert.equal(diff.refs.get("a/payload").content, "accepted payload");
  assert.equal(diff.refs.get("b/payload").content, "changed payload");

  assert.equal(reservations, beforeListing, "Package listing or diff reserved extraction paths");

  const headers = gzipSync(
    Buffer.concat([
      rawEntry({
        name: "node-v24.22.1/include/node/proof.h",
        body: Buffer.from("#define PROOF 1\n"),
      }),
      Buffer.alloc(1024),
    ]),
  );
  const headerPath = path.join(scratch, "headers.tgz");
  const devDir = path.join(scratch, "headers-cache");
  const gyp = (opts: Record<string, unknown>) => ({
    opts,
    devDir,
    package: { installVersion: 11 },
    commands: {
      remove: async () => {
        await fs.rm(path.join(devDir, "24.22.1"), { recursive: true, force: true });
      },
    },
  });
  await fs.mkdir(path.join(devDir, "24.22.1"), { recursive: true });
  const cachedSentinel = path.join(devDir, "24.22.1/sentinel");
  await fs.writeFile(cachedSentinel, "preserved");
  await fs.writeFile(headerPath, invalid);
  await assert.rejects(
    installHeaders(gyp({ tarball: headerPath }), ["24.22.1"]),
    /archive rejected/i,
  );
  assert.equal(await fs.readFile(cachedSentinel, "utf8"), "preserved");
  const beforeHeaders = reservations;
  await fs.writeFile(headerPath, deep);
  await assert.rejects(
    installHeaders(gyp({ tarball: headerPath }), ["24.22.1"]),
    /Links are not allowed/,
  );
  assert.equal(reservations, beforeHeaders);
  assert.deepEqual(await fs.readdir(path.dirname(cachedSentinel)), ["sentinel"]);
  await fs.writeFile(headerPath, headers);
  await installHeaders(gyp({ tarball: headerPath }), ["24.22.1"]);
  assert.equal(
    await fs.readFile(path.join(devDir, "24.22.1/include/node/proof.h"), "utf8"),
    "#define PROOF 1\n",
  );
  if (process.platform === "linux" && process.getuid?.() !== 0) {
    const denied = path.join(scratch, "denied-cache");
    await fs.mkdir(denied, { mode: 0o500 });
    const fallback = gyp({ tarball: headerPath });
    fallback.devDir = path.join(denied, "headers");
    let retried = false;
    Object.assign(fallback.commands, {
      install: async (args: string[]) => {
        assert(args.includes("--node_gyp_internal_noretry"));
        assert.equal(fallback.devDir, path.join(os.tmpdir(), ".node-gyp"));
        retried = true;
      },
    });
    try {
      await installHeaders(fallback, ["24.22.1"]);
      assert(retried);
    } finally {
      await fs.chmod(denied, 0o700);
    }
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const opts = { disturl: `http://127.0.0.1:${address.port}`, noproxy: "127.0.0.1" };
  const stageId = "12345678-1234-4321-8123-123456789abc";
  const stageFile = path.join(scratch, `archive-proof-1.0.0-${stageId}.tgz`);
  const download = () =>
    promisify(execFile)(
      process.execPath,
      [path.join(npmRoot, "bin/npm-cli.js"), "stage", "download", stageId],
      {
        cwd: scratch,
        env: {
          HOME: scratch,
          TMPDIR: scratch,
          PATH: process.env.PATH,
          npm_config_cache: cache,
          npm_config_registry: opts.disturl,
          npm_config_fetch_retries: "0",
          npm_config_update_notifier: "false",
        },
      },
    );
  await download();
  assert.deepEqual(await fs.readFile(stageFile), valid);
  remoteBody = invalid;
  await assert.rejects(download(), /archive rejected/i);
  assert.deepEqual(await fs.readFile(stageFile), valid);
  const url = opts.disturl + "/package.tgz";
  const corrupt = Buffer.from(valid);
  corrupt[corrupt.length - 8]! ^= 1;
  const cacheDestination = path.join(scratch, "cache-recovery");
  await fs.mkdir(cacheDestination);
  await fs.writeFile(path.join(cacheDestination, "sentinel"), "preserved");
  remoteBody = corrupt;
  const corruptIntegrity = String(await cacache.put(cache, "corrupt-gzip", corrupt));
  await assert.rejects(
    pacote.extract(url, cacheDestination, {
      cache,
      resolved: url,
      integrity: corruptIntegrity,
      ...opts,
    }),
    { code: "Z_DATA_ERROR" },
  );
  assert(
    packageRequests > 0 && packageRequests <= 2,
    "gzip failure must refetch with bounded native retries",
  );
  await assert.rejects(cacache.get.byDigest(cache, corruptIntegrity), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(cacheDestination, "sentinel"), "utf8"), "preserved");
  packageRequests = 0;
  const policyIntegrity = String(await cacache.put(cache, "policy-rejection", invalid));
  await assert.rejects(
    pacote.extract(url, cacheDestination, {
      cache,
      resolved: url,
      integrity: policyIntegrity,
      ...opts,
    }),
    /archive rejected/i,
  );
  assert.equal(packageRequests, 0, "archive policy denial must not refetch");
  assert.deepEqual(await cacache.get.byDigest(cache, policyIntegrity), invalid);
  remoteBody = valid;
  await pacote.extract(url, cacheDestination, {
    cache,
    resolved: url,
    integrity: "sha512-" + createHash("sha512").update(valid).digest("base64"),
    ...opts,
  });
  assert.equal(
    await fs.readFile(path.join(cacheDestination, "payload"), "utf8"),
    "accepted payload",
  );
  remoteBody = invalid;
  await assert.rejects(installHeaders(gyp(opts), ["24.22.1"]), /checksum mismatch/);
  assert.equal(await fs.readFile(cachedSentinel, "utf8"), "preserved");
  remoteChecksum = createHash("sha256").update(invalid).digest("hex");
  await assert.rejects(installHeaders(gyp(opts), ["24.22.1"]), /archive rejected/i);
  remoteBody = deep;
  remoteChecksum = createHash("sha256").update(deep).digest("hex");
  const beforeDownload = reservations;
  const cachedNames = (await fs.readdir(devDir, { recursive: true })).sort();
  await assert.rejects(installHeaders(gyp(opts), ["24.22.1"]), /Links are not allowed/);
  assert.equal(reservations, beforeDownload);
  assert.deepEqual((await fs.readdir(devDir, { recursive: true })).sort(), cachedNames);
  assert.equal(
    await fs.readFile(path.join(devDir, "24.22.1/include/node/proof.h"), "utf8"),
    "#define PROOF 1\n",
  );
  assert.equal(await fs.readFile(cachedSentinel, "utf8"), "preserved");
  const remoteHeader = path.join(devDir, "24.22.1/include/node/remote-only.h");
  assert.equal((await fs.readdir(path.dirname(remoteHeader))).includes("remote-only.h"), false);
  remoteBody = gzipSync(
    Buffer.concat([
      rawEntry({
        name: "node-v24.22.1/include/node/remote-only.h",
        body: Buffer.from("#define REMOTE 1\n"),
      }),
      Buffer.alloc(1024),
    ]),
  );
  remoteChecksum = createHash("sha256").update(remoteBody).digest("hex");
  const requestsBefore = checksumRequests;
  await Promise.all([
    installHeaders(gyp(opts), ["24.22.1"]),
    installHeaders(gyp(opts), ["24.22.1"]),
  ]);
  assert.equal(
    await fs.readFile(path.join(devDir, "24.22.1/include/node/proof.h"), "utf8"),
    "#define PROOF 1\n",
  );
  assert.equal(await fs.readFile(remoteHeader, "utf8"), "#define REMOTE 1\n");
  assert.equal(checksumRequests - requestsBefore, 2, "one checksum request per concurrent install");
  assert.equal(
    (await fs.readdir(scratch)).some(
      (name) =>
        name.startsWith("nemoclaw-archive-input-") ||
        name.startsWith("nemoclaw-backup-input-") ||
        name.startsWith("node-gyp-tmp-"),
    ),
    false,
  );
  console.log(
    JSON.stringify({
      npm: JSON.parse(await fs.readFile(path.join(npmRoot, "package.json"), "utf8")).version,
      advisory: "GHSA-xm6h-2993-3ch9",
      tarCopies: Object.fromEntries(tarCopies),
      extraction: "pass",
      listing: "pass",
      diff: "pass",
      stageDownload: "pass",
      headers: "pass",
      cleanup: "pass",
      retry: "pass",
      concurrency: "pass",
    }),
  );
} finally {
  server.closeAllConnections();
  if (server.listening)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  if (originalTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmpdir;
  await fs.rm(scratch, { recursive: true, force: true });
}
